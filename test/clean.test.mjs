// `clean` deletes the remote (and local) branch of a finished run whose own MR was merged, and nothing else. Origin is a real
// bare repo on disk; the forge (glab) is a fake runner; every git argv is recorded.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const BRANCH = 'feat/x-1234'

const sh = async (dir, ...args) => (await git(real, dir, args)).stdout.trim()

/**
 * A repo with a bare origin, the run branch pushed (one commit) and a finished run on it with an MR of its own. `f.mr` is what
 * the forge answers (GitLab json), `f.calls` every git argv, `f.pushFail` / `f.lsFail` make that git call fail, `f.afterLs` runs
 * after origin was read. `branch`: another name for the run branch ('main' is origin's own); `head: false`: origin/HEAD unset.
 */
async function fixture({ branch = BRANCH, head = true } = {}) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-cl-'))
  await git(real, repo, ['init', '-q', '-b', 'main'])
  await git(real, repo, ['config', 'user.email', 't@t'])
  await git(real, repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'app.js'), 'export const a = 1\n')
  await git(real, repo, ['add', '-A'])
  await git(real, repo, ['commit', '-q', '-m', 'init'])
  const bare = mkdtempSync(join(tmpdir(), 'ardhan-origin-'))
  await git(real, bare, ['init', '-q', '--bare', '-b', 'main'])
  await git(real, repo, ['remote', 'add', 'origin', bare])
  await git(real, repo, ['push', '-q', 'origin', 'main'])
  if (head) await git(real, repo, ['remote', 'set-head', 'origin', 'main'])
  if (branch !== 'main') {
    await git(real, repo, ['checkout', '-q', '-b', branch])
    writeFileSync(join(repo, 'app.js'), 'export const a = 2\n')
    await git(real, repo, ['commit', '-qam', 'change'])
    await git(real, repo, ['push', '-q', 'origin', branch])
    await git(real, repo, ['checkout', '-q', 'main'])
  }
  const sha = await sh(repo, 'rev-parse', branch)
  const f = { calls: [], cwds: [], reads: 0, sha, pushFail: null, lsFail: false, afterLs: null, onRead: null, fail: false,
    mr: { iid: 7, title: 't', state: 'merged', web_url: MR_URL, source_branch: branch, target_branch: 'main', sha } }
  f.run = async (argv, opts) => {
    if (argv[0] === 'glab') {
      f.reads++
      await f.onRead?.()
      if (f.fail) return { code: 1, stdout: '', stderr: 'glab: 502 bad gateway' }
      return { code: 0, stderr: '', stdout: JSON.stringify(f.mr) }
    }
    f.calls.push(argv.join(' '))
    f.cwds.push(opts?.cwd)
    if (f.pushFail && argv.includes('push')) return { code: 1, stdout: '', stderr: f.pushFail }
    if (f.lsFail && argv.includes('ls-remote')) return { code: 128, stdout: '', stderr: 'fatal: unable to access origin' }
    const r = await real(argv, opts)
    if (argv.includes('ls-remote')) await f.afterLs?.()
    return r
  }
  const store = new Store()
  const engine = new Engine({ run: f.run, store, subagents: {}, roles: () => resolveRoles(catalog), remoteUrl: 'https://gitlab.example.com/g/p.git', notify: () => {} })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }))
  store.update(r.id, (x) => {
    x.stage = 'done'
    x.worktree = { path: join(repo, '..', 'gone-worktree'), branch, removed: true }
    x.mr = { url: MR_URL, forge: 'gitlab', createdAt: Date.now() }
  })
  const pushes = () => f.calls.filter((c) => / push /.test(c))
  const origin = (b = branch) => sh(repo, 'ls-remote', 'origin', `refs/heads/${b}`)
  const local = async (b = branch) => (await git(real, repo, ['rev-parse', '-q', '--verify', `refs/heads/${b}`])).code === 0
  return { repo, bare, store, engine, f, id: r.id, get: () => store.get(r.id), update: (fn) => store.update(r.id, fn), pushes, origin, local, branch }
}

test('a merged MR of the run: the remote branch goes with a leased delete from the repo, the run records it, the local branch goes', async () => {
  const t = await fixture()
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.deepEqual(lines, [`deleted remote branch ${BRANCH} (MR !7 merged)`])
  assert.deepEqual(t.pushes(), [`git -c core.pager=cat -c color.ui=false -c core.longpaths=true push origin --delete --force-with-lease=refs/heads/${BRANCH}:${t.f.sha} ${BRANCH}`])
  assert.equal(t.f.cwds[t.f.calls.findIndex((c) => / push /.test(c))], t.repo)
  assert.equal(await t.origin(), '')
  const rec = t.get().remoteBranchDeleted
  assert.deepEqual([rec.branch, rec.sha, typeof rec.at], [BRANCH, t.f.sha, 'number'])
  assert.equal(await t.local(), false)
  assert.equal(await t.local('main'), true)
})

test('a run with remoteBranchDeleted is skipped on the next clean: no forge read, no git call', async () => {
  const t = await fixture()
  await t.engine.cleanFinished({ repo: t.repo })
  const [reads, calls] = [t.f.reads, t.f.calls.length]
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [])
  assert.deepEqual([t.f.reads, t.f.calls.length], [reads, calls])
})

test('the task branches of the run go with it; a branch of another name stays', async () => {
  const t = await fixture()
  await git(real, t.repo, ['branch', `${BRANCH}-t1`])
  await git(real, t.repo, ['branch', 'keep-me'])
  t.update((x) => { x.tasks = [{ id: 'T1', worktree: { branch: `${BRANCH}-t1`, removed: true } }] })
  await t.engine.cleanFinished({ repo: t.repo })
  assert.deepEqual([await t.local(`${BRANCH}-t1`), await t.local('keep-me')], [false, true])
})

test('a local branch that a worktree holds stays; the remote one goes', async () => {
  const t = await fixture()
  await git(real, t.repo, ['worktree', 'add', '-q', join(mkdtempSync(join(tmpdir(), 'ardhan-holder-')), 'wt'), BRANCH])
  await git(real, t.repo, ['branch', `${BRANCH}-t1`])
  t.update((x) => { x.tasks = [{ id: 'T1', worktree: { branch: `${BRANCH}-t1`, removed: true } }] })
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [`deleted remote branch ${BRANCH} (MR !7 merged)`])
  assert.equal(await t.origin(), '')
  assert.deepEqual([await t.local(), await t.local(`${BRANCH}-t1`)], [true, false])
})

test('a READY run whose MR was merged counts as done: clean settles it, then deletes its branch', async () => {
  const t = await fixture()
  t.update((x) => { x.stage = 'ready' })
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [`deleted remote branch ${BRANCH} (MR !7 merged)`])
  assert.equal(t.get().stage, 'done')
})

test('a branch already gone from origin is recorded as deleted without a push; the local branch goes', async () => {
  const t = await fixture()
  await git(real, t.repo, ['push', '-q', 'origin', '--delete', BRANCH])
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [`remote branch ${BRANCH} was already gone (MR !7 merged)`])
  assert.deepEqual(t.pushes(), [])
  assert.equal(t.get().remoteBranchDeleted.branch, BRANCH)
  assert.equal(await t.local(), false)
})

test('a failed push is a "kept remote branch" line, nothing is recorded, the local branch stays, the next clean retries', async () => {
  const t = await fixture()
  t.f.pushFail = 'remote: HTTP 403 forbidden'
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [`kept remote branch ${BRANCH}: remote: HTTP 403 forbidden`])
  assert.equal(t.get().remoteBranchDeleted, undefined)
  assert.deepEqual([await t.local(), (await t.origin()).length > 0], [true, true])
  t.f.pushFail = null
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [`deleted remote branch ${BRANCH} (MR !7 merged)`])
})

test('origin cannot be read: a "kept remote branch" line, no push', async () => {
  const t = await fixture()
  t.f.lsFail = true
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.match(lines[0], /^kept remote branch feat\/x-1234: cannot read origin: fatal: unable to access origin$/)
  assert.deepEqual(t.pushes().length, 0)
  assert.equal(t.get().remoteBranchDeleted, undefined)
})

test('somebody pushes between the read of origin and the delete: the lease refuses, the branch stays, a line says so', async () => {
  const t = await fixture()
  t.f.afterLs = async () => {
    await git(real, t.repo, ['checkout', '-q', BRANCH])
    writeFileSync(join(t.repo, 'app.js'), 'export const a = 3\n')
    await git(real, t.repo, ['commit', '-qam', 'late'])
    await git(real, t.repo, ['push', '-q', 'origin', BRANCH])
    await git(real, t.repo, ['checkout', '-q', 'main'])
    t.f.afterLs = null
  }
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.match(lines[0], /^kept remote branch feat\/x-1234: /)
  assert.ok((await t.origin()).length > 0)
  assert.equal(t.get().remoteBranchDeleted, undefined)
  assert.equal(await t.local(), true)
})

const REFUSALS = {
  'the MR was adopted (spec Branch: / !N)': { run: (x) => { x.mr.adopted = { iid: 7 } } },
  'the run continues an earlier one': { run: (x) => { x.continues = 'A-earlier' } },
  'the MR is open': { mr: { state: 'opened' } },
  'the MR is closed without a merge': { mr: { state: 'closed' } },
  'the MR comes from a fork': { mr: { source_project_id: 1, target_project_id: 2 } },
  'the MR comes from another source branch': { mr: { source_branch: 'someone/else' } },
  'the branch is the MR target': { mr: { target_branch: BRANCH } },
  'the forge read failed': { forge: (f) => { f.fail = true } },
  'a live executor holds the run': { run: (x) => { x.executor = { pid: process.pid } } },
  'the run is a review': { run: (x) => { x.kind = 'review' } },
  'the run has no MR': { run: (x) => { delete x.mr } },
  'the MR url has no number': { run: (x) => { x.mr.url = 'https://gitlab.example.com/g/p' } },
  'the MR has no head sha': { mr: { sha: null } },
  'the branch name is not a plain ref (leading dash)': { run: (x) => { x.worktree.branch = '--delete' } },
  'the run is waiting (ready) and its MR is open': { run: (x) => { x.stage = 'ready' }, mr: { state: 'opened' } },
  'origin has a commit the MR head lacks (pushed after the merge)': { after: async (t) => {
    await git(real, t.repo, ['checkout', '-q', BRANCH])
    writeFileSync(join(t.repo, 'app.js'), 'export const a = 3\n')
    await git(real, t.repo, ['commit', '-qam', 'late'])
    await git(real, t.repo, ['push', '-q', 'origin', BRANCH])
    await git(real, t.repo, ['checkout', '-q', 'main'])
  } },
}

for (const [name, c] of Object.entries(REFUSALS)) {
  test(`refused, the remote and local branch stay, no push, no line: ${name}`, async () => {
    const t = await fixture()
    if (c.run) t.update(c.run)
    Object.assign(t.f.mr, c.mr)
    c.forge?.(t.f)
    await c.after?.(t)
    const tip = await t.origin()
    assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [])
    assert.deepEqual(t.pushes(), [])
    assert.equal(await t.origin(), tip)
    assert.equal(await t.local(), true)
    assert.equal(t.get().remoteBranchDeleted, undefined)
  })
}

test('refused: a run the engine is executing in this process', async () => {
  const t = await fixture()
  t.engine.active.set(t.id, new AbortController())
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [])
  assert.deepEqual(t.pushes(), [])
})

test('refused: the origin default branch (read from origin/HEAD), and main or master when origin/HEAD is unset', async () => {
  const a = await fixture({ branch: 'main' }) // origin/HEAD → main
  a.f.mr.target_branch = 'dev'
  assert.deepEqual(await a.engine.cleanFinished({ repo: a.repo }), [])
  assert.deepEqual(a.pushes(), [])
  assert.notEqual(await a.origin('main'), '')
  for (const branch of ['main', 'master']) {
    const b = await fixture({ branch, head: false })
    b.f.mr.target_branch = 'dev'
    assert.deepEqual(await b.engine.cleanFinished({ repo: b.repo }), [], branch)
    assert.deepEqual(b.pushes(), [], branch)
  }
})

test('origin/HEAD names another default branch: the run branch of another name is still deleted, the default is kept', async () => {
  const t = await fixture()
  await git(real, t.repo, ['push', '-q', 'origin', 'main:trunk'])
  await git(real, t.repo, ['remote', 'set-head', 'origin', 'trunk'])
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [`deleted remote branch ${BRANCH} (MR !7 merged)`])
  assert.notEqual(await t.origin('trunk'), '')
})

test('cleanFinished without repo reads every repository; with repo only that one', async () => {
  const t = await fixture()
  assert.deepEqual(await t.engine.cleanFinished({ repo: '/some/other/repo' }), [])
  assert.equal(t.f.reads, 0)
  assert.deepEqual(await t.engine.cleanFinished(), [`deleted remote branch ${BRANCH} (MR !7 merged)`])
})

test('the CLI usage line, the tool description, the /ardhan help and the README row no longer say branches stay without the merged exception', async () => {
  for (const f of ['bin/ardhan.mjs', 'src/index.js', 'README.md', 'docs/reference.md']) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /[(]branches stay[)]/, f)
    assert.match(text, /deleted on origin and locally/, f)
    assert.match(text, /other branches stay|every other branch stays/, f)
  }
})

test('a local branch or task branch with a commit the MR head lacks stays (never published); the remote one goes', async () => {
  const t = await fixture()
  await git(real, t.repo, ['checkout', '-q', BRANCH])
  writeFileSync(join(t.repo, 'app.js'), 'export const a = 9\n')
  await git(real, t.repo, ['commit', '-qam', 'never pushed'])
  await git(real, t.repo, ['checkout', '-q', '-b', `${BRANCH}-t1`])
  writeFileSync(join(t.repo, 'app.js'), 'export const a = 10\n')
  await git(real, t.repo, ['commit', '-qam', 'task work'])
  await git(real, t.repo, ['checkout', '-q', 'main'])
  await git(real, t.repo, ['branch', `${BRANCH}-t2`]) // nothing unpublished: goes
  t.update((x) => { x.tasks = [{ id: 'T1', worktree: { branch: `${BRANCH}-t1`, removed: true } }, { id: 'T2', worktree: { branch: `${BRANCH}-t2`, removed: true } }] })
  assert.deepEqual(await t.engine.cleanFinished({ repo: t.repo }), [
    `deleted remote branch ${BRANCH} (MR !7 merged)`,
    `kept local branch ${BRANCH}: has commits not in the MR`,
    `kept local branch ${BRANCH}-t1: has commits not in the MR`,
  ])
  assert.equal(await t.origin(), '')
  assert.deepEqual([await t.local(), await t.local(`${BRANCH}-t1`), await t.local(`${BRANCH}-t2`)], [true, true, false])
})

// ---------------------------------------------------------------- a shipped run keeps its main worktree until its MR is merged or closed
/** The fixture's run with a real worktree on its branch, and (`ship`) a record of the ship. */
async function shipped(t, { ship = true, stage = 'done', mr = true } = {}) {
  const path = join(t.repo, '..', `ardhan-wt-${BRANCH.replace('/', '-')}-${Math.random().toString(36).slice(2, 6)}`)
  await git(real, t.repo, ['worktree', 'add', '-q', path, BRANCH])
  t.update((x) => {
    x.stage = stage
    x.worktree = { path, branch: BRANCH, baseCommit: t.f.sha }
    if (ship) x.ship = { approvedHead: t.f.sha, quote: 'ship it', prUrl: MR_URL, at: Date.now() }
    if (!mr) delete x.mr
  })
  return path
}

test('a done, shipped run whose MR reads opened keeps its main worktree, with a "kept … MR still open" line', async () => {
  const t = await fixture()
  const path = await shipped(t)
  t.f.mr.state = 'opened'
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.equal(lines.filter((l) => /^kept .*: MR still open/.test(l) && l.includes(path)).length, 1, lines.join('\n'))
  assert.ok(existsSync(path))
  assert.equal(t.get().worktree.removed, undefined)
  assert.equal(t.get().mrClosed, undefined)
  assert.deepEqual(t.pushes(), []) // an open MR's branch is not deleted either
})

test('a done, shipped run whose MR cannot be read keeps its worktree too', async () => {
  const t = await fixture()
  const path = await shipped(t)
  t.f.fail = true
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.match(lines.join('\n'), /kept .*: MR still open or not readable/)
  assert.ok(existsSync(path))
  assert.equal(t.get().mrClosed, undefined)
})

test('a done, shipped run whose MR reads merged or closed records mrClosed and its worktree goes', async () => {
  for (const state of ['merged', 'closed']) {
    const t = await fixture()
    const path = await shipped(t)
    t.f.mr.state = state
    const lines = await t.engine.cleanFinished({ repo: t.repo })
    assert.ok(lines.includes(`removed ${path}`), `${state}: ${lines.join('\n')}`)
    assert.ok(!existsSync(path), state)
    assert.equal(t.get().mrClosed.state, state)
    assert.equal(typeof t.get().mrClosed.at, 'number')
    assert.equal(t.get().worktree.removed, true)
  }
})

test('cancelled and blocked runs, and done runs with no MR or no ship record, are removed as before, without a forge read', async () => {
  for (const [name, opts] of Object.entries({ cancelled: { stage: 'cancelled' }, blocked: { stage: 'blocked' }, 'done, no MR': { mr: false }, 'done, never shipped (settled)': { ship: false } })) {
    const t = await fixture()
    const path = await shipped(t, opts)
    t.f.mr.state = 'opened'
    const reads = t.f.reads
    const lines = await t.engine.cleanFinished({ repo: t.repo })
    assert.ok(lines.includes(`removed ${path}`), `${name}: ${lines.join('\n')}`)
    assert.ok(!existsSync(path), name)
    if (opts.mr === false) assert.equal(t.f.reads, reads, name) // nothing to read without an MR
  }
})

test('a run that was kept while its MR was open is removed by a later clean once the MR is merged', async () => {
  const t = await fixture()
  const path = await shipped(t)
  t.f.mr.state = 'opened'
  await t.engine.cleanFinished({ repo: t.repo })
  assert.ok(existsSync(path))
  t.f.mr.state = 'merged'
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.ok(lines.includes(`removed ${path}`), lines.join('\n'))
  assert.ok(!existsSync(path))
})

test('a closed MR that was opened again keeps its worktree: a stale mrClosed is not trusted, and is dropped', async () => {
  const t = await fixture()
  const path = await shipped(t)
  t.update((x) => { x.mrClosed = { state: 'closed', at: 1 } }) // cleaned once, then reopened, previewed and shipped again
  t.f.mr.state = 'opened'
  const reads = t.f.reads
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.ok(t.f.reads > reads, 'the forge was read again')
  assert.match(lines.join('\n'), /kept .*: MR still open/)
  assert.ok(existsSync(path))
  assert.equal(t.get().mrClosed, undefined)
})

test('a run that resumed while its MR was being read keeps its worktree: the lock and the current stage decide, not the snapshot', async () => {
  const t = await fixture()
  const path = await shipped(t)
  t.f.mr.state = 'merged'
  t.f.onRead = () => { t.update((x) => { x.stage = 'implementing' }) } // another process resumed the run mid-read
  const lines = await t.engine.cleanFinished({ repo: t.repo })
  assert.match(lines.join('\n'), /kept .*: the run changed while it was checked/)
  assert.ok(existsSync(path))
  assert.equal(t.get().worktree.removed, undefined)
})
