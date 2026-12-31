// Checkpoint pushes and the draft MR (Engine.publish), and ship as "mark the MR ready".
// Origin is a real bare repo on disk; the forge (glab / gh) is a fake runner. Nothing touches the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { tasksOf } from '../src/team.js'
import { proofDir } from '../src/proof-report.js'
import { descriptionLine, reviewerLine } from '../src/forge.js'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const REMOTE_URL = 'https://gitlab.example.com/g/p.git' // what forgeOf reads; the real origin is a local bare repo
const clear = { structured: { ready: true, summary: 'looks right', criteria: [], findings: [] } }

async function makeRepo({ origin = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-pub-'))
  await git(real, dir, ['init', '-q', '-b', 'main'])
  await git(real, dir, ['config', 'user.email', 't@t'])
  await git(real, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 3, lessons: false }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(real, dir, ['add', '-A'])
  await git(real, dir, ['commit', '-q', '-m', 'init'])
  let bare = null
  if (origin) {
    bare = mkdtempSync(join(tmpdir(), 'ardhan-origin-'))
    await git(real, bare, ['init', '-q', '--bare', '-b', 'main'])
    await git(real, dir, ['remote', 'add', 'origin', bare])
    await git(real, dir, ['push', '-q', 'origin', 'main'])
  }
  return { dir, bare }
}

/** A runner that answers glab and gh itself (`handler(argv)` → { code, stdout, stderr }) and runs everything else for real. */
function forgeRunner(handler = () => ({ code: 0, stdout: `${MR_URL}\n`, stderr: '' })) {
  const f = { calls: [], handler }
  f.run = (argv, opts) => {
    if (argv[0] !== 'glab' && argv[0] !== 'gh') return real(argv, opts)
    f.calls.push(argv)
    return Promise.resolve({ stderr: '', stdout: '', ...f.handler(argv) })
  }
  f.of = (verb) => f.calls.filter((a) => a.slice(0, 3).includes(verb))
  return f
}

/**
 * A forge that knows its user (`api user`) and the merged MRs / PRs (`merged`, in the host's JSON), and answers everything else
 * like `base`. `user: null`: the user read fails. Set `fake.base` to change what the rest answers.
 */
function knownForge({ forge = 'gitlab', user = 'ann', merged = [], base = () => ({ code: 0, stdout: `${MR_URL}\n` }) } = {}) {
  const fake = forgeRunner((argv) => {
    if (argv[1] === 'api' && argv[2] === 'user') return user ? { code: 0, stdout: JSON.stringify(forge === 'github' ? { login: user } : { username: user }) } : { code: 1, stderr: '401 Unauthorized' }
    if (argv[1] === 'api' || (argv[1] === 'pr' && argv[2] === 'list')) return { code: 0, stdout: JSON.stringify(merged) }
    return fake.base(argv)
  })
  fake.base = base
  fake.reads = () => fake.calls.filter((a) => a[1] === 'api' || (a[1] === 'pr' && a[2] === 'list'))
  return fake
}

function fakeSubagents(script) {
  return {
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      const answer = await script(role, spec.request)
      return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

const write = (dir, file, text) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text) }
const commit = async (dir, msg) => { await git(real, dir, ['add', '-A']); await git(real, dir, ['commit', '-q', '-m', msg]) }
const rev = async (dir, ref) => (await git(real, dir, ['rev-parse', ref])).stdout.trim()
const heads = async (bare) => (await git(real, bare, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.trim().split('\n').filter((x) => x && x !== 'main')

/** The forge calls that change something: ship reads the MR (its assignees) between the reviewer and ready. */
const writes = (fake) => fake.calls.filter((a) => !a.includes('view'))

/** An engine on a fresh repo; `fake` is the forge, `opts` extra engine deps. */
async function setup({ origin = true, fake = forgeRunner(), script = async () => ({}), run: over, ...rest } = {}) {
  const { dir, bare } = await makeRepo({ origin })
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const notified = []
  const engine = new Engine({ run: fake.run, store, subagents: fakeSubagents(script), roles: () => resolveRoles(catalog), remoteUrl: REMOTE_URL, notify: (r, t) => notified.push(t), ...rest })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo: dir, goal: 'set a to 2' }), ...over })
  return { dir, bare, store, engine, fake, notified, id: r.id, get: () => store.get(r.id) }
}

const edit = async (role, req) => {
  if (role === 'implementer') { write(req.cwd, 'app.js', 'export const a = 2\n'); return {} }
  return clear
}

/** The other developer: a clone of the run branch, one commit on it, pushed. */
async function otherDev(t, file) {
  const branch = t.get().worktree.branch
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', '-b', branch, t.bare, '.'])
  await git(real, other, ['config', 'user.email', 'o@o'])
  await git(real, other, ['config', 'user.name', 'other'])
  write(other, file, 'export const o = 1\n')
  await commit(other, `feat: ${file}`)
  await git(real, other, ['push', '-q', 'origin', branch])
  return rev(other, 'HEAD')
}

test('a run publishes at its checkpoints: draft MR once, then its description updated; READY keeps the draft body until ship', async () => {
  const t = await setup({ script: edit })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.worktree.branch, 'feat/set-a-to-2')
  // the branch is on origin, at the run's head; it is the only branch pushed
  assert.deepEqual(await heads(t.bare), [out.worktree.branch])
  assert.equal(await rev(t.bare, out.worktree.branch), out.ready.head)
  // no start commit: every commit on the branch is the run's work
  const subjects = (await git(real, out.worktree.path, ['log', '--format=%s', `${out.worktree.baseCommit}..HEAD`])).stdout.trim().split('\n')
  assert.ok(!subjects.some((s) => s.startsWith('chore: start')), subjects.join('|'))
  // the draft was created once, at the first commit; later checkpoints only update the description
  const creates = t.fake.of('create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].slice(0, 4), ['glab', 'mr', 'create', '--draft'])
  assert.equal(creates[0][creates[0].indexOf('--source-branch') + 1], out.worktree.branch)
  assert.equal(creates[0][creates[0].indexOf('--target-branch') + 1], 'main')
  const draft = creates[0][creates[0].indexOf('--description') + 1]
  assert.deepEqual(draft.match(/^## .*$/gm), ['## Summary']) // no spec, no criteria, no tasks: the goal alone
  assert.ok(!/## Status|Owner: Ardhan run/.test(draft), draft)
  assert.equal(out.mr.url, MR_URL)
  assert.equal(out.mr.forge, 'gitlab')
  // READY writes no full body and no proof: every description Ardhan wrote before ship is the short draft
  const updates = t.fake.of('update')
  for (const u of updates) assert.deepEqual(u.slice(0, 4), ['glab', 'mr', 'update', out.worktree.branch])
  for (const body of [draft, ...updates.map((u) => u[u.indexOf('--description') + 1]).filter(Boolean)]) assert.ok(!/## (What changed|Tests|Real test proof|Reviewer guide)/.test(body), body)
  assert.equal(out.verified.head, out.ready.head)
  assert.equal(t.fake.calls.filter((a) => a.includes('--ready')).length, 0) // never ready before the user's yes
})

test('a team run pushes after each task merge; task branches never leave the machine', async () => {
  const SPEC = '# Two files\n## Goal\nAdd two files.\n## Acceptance criteria\n- [ ] AC1: src/b.js exists\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: src/b.js exists\n### T2: Add c\n- Files: src/c.js\n- Depends: T1\n- Done when: src/c.js exists\n'
  const script = async (role, req) => {
    if (role === 'implementer') { const id = /Your task: (T\d)/.exec(req.prompt[0].text)[1]; write(req.cwd, id === 'T1' ? 'src/b.js' : 'src/c.js', `export const x = '${id}'\n`); return {} }
    return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: [] } }
  }
  const t = await setup({ script, run: { spec: { title: 'Two files', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC), tasks: tasksOf(SPEC) } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.tasks.map((x) => x.worktree.branch), [`${out.worktree.branch}-t1`, `${out.worktree.branch}-t2`])
  assert.deepEqual(await heads(t.bare), [out.worktree.branch])
  const bodies = [...t.fake.of('create'), ...t.fake.of('update')].map((a) => a[a.indexOf('--description') + 1])
  assert.ok(bodies.some((b) => /\[x\] T1/.test(b) && /\[ \] T2/.test(b)), 'a body after T1 merged and before T2')
  assert.ok(bodies.some((b) => /\[x\] T2/.test(b)))
  // a task merge is a checkpoint: the body after T1 merged ticks T1 and names the files it changed
  const afterT1 = bodies.find((b) => /\[x\] T1/.test(b) && /\[ \] T2/.test(b))
  assert.match(afterT1, /- \[x\] T1 Add b · `src\/b\.js`\n- \[ \] T2 Add c$/)
  assert.ok(!bodies.some((b) => /Last verified commit|## Status/.test(b)))
})

test('a task merge never makes the unchecked merge commit the last verified commit: tasks pass alone, the merged tree fails', async () => {
  const SPEC = '# Two files\n## Goal\nAdd two files.\n## Acceptance criteria\n- [ ] AC1: both exist\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: src/b.js exists\n### T2: Add c\n- Files: src/c.js\n- Done when: src/c.js exists\n'
  const script = async (role, req) => {
    if (role === 'implementer') { const id = /Your task: (T\d)/.exec(req.prompt[0].text)?.[1]; if (id) write(req.cwd, id === 'T1' ? 'src/b.js' : 'src/c.js', `export const x = '${id}'\n`); return {} }
    return clear
  }
  const t = await setup({ script, run: { spec: { title: 'Two files', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC), tasks: tasksOf(SPEC) } })
  // each task alone passes; the two together do not
  write(t.dir, 'check.mjs', "import { existsSync } from 'node:fs'\nprocess.exit(existsSync('src/b.js') && existsSync('src/c.js') ? 1 : 0)\n")
  await commit(t.dir, 'check both')
  await git(real, t.dir, ['push', '-q', 'origin', 'main'])
  const out = await t.engine.execute(t.id, {})
  assert.notEqual(out.stage, 'ready')
  assert.equal(out.tasks.filter((x) => x.state === 'merged').length, 2)
  const taskHeads = await Promise.all(out.tasks.map((x) => rev(out.repo, x.worktree.branch)))
  assert.ok(taskHeads.includes(out.verified.head), 'the last verified commit is a commit whose checks passed')
  assert.ok(!out.tasks.some((x) => x.mergedHead === out.verified.head), 'never a merge commit')
  assert.notEqual(out.verified.head, await rev(out.worktree.path, 'HEAD'), 'not the failing merged tree')
})

test('commits by another developer on the run branch are taken over (fast-forward) and kept', async () => {
  const t = await setup()
  const wt = await t.engine.worktree(t.id)
  write(wt.path, 'one.js', 'export const one = 1\n'); await commit(wt.path, 'feat: one')
  assert.deepEqual(await t.engine.publish(t.id, 'test'), { ok: true })
  assert.equal(t.fake.of('create').length, 1)
  const theirs = await otherDev(t, 'theirs.js')
  assert.deepEqual(await t.engine.publish(t.id, 'test'), { ok: true, moved: true }) // HEAD moved: the caller re-verifies
  assert.equal(await rev(wt.path, 'HEAD'), theirs) // the worktree went forward to their commit
  assert.equal(await rev(t.bare, wt.branch), theirs)
  assert.equal(t.fake.of('create').length, 1) // still one draft
  assert.equal(t.fake.of('update').length, 1)
  assert.match((await git(real, wt.path, ['log', '--format=%s'])).stdout, /feat: theirs\.js/)
  // the first push set the upstream; a later one is a plain push
  assert.equal((await git(real, wt.path, ['config', `branch.${wt.branch}.remote`])).stdout.trim(), 'origin')
})

test('diverged branches pause the run (remote_diverged), notify, and push nothing', async () => {
  const t = await setup()
  const wt = await t.engine.worktree(t.id)
  write(wt.path, 'one.js', 'export const one = 1\n'); await commit(wt.path, 'feat: one')
  await t.engine.publish(t.id, 'test')
  const theirs = await otherDev(t, 'theirs.js')
  write(wt.path, 'mine.js', 'export const m = 1\n'); await commit(wt.path, 'feat: mine')
  const mine = await rev(wt.path, 'HEAD')
  const calls = t.fake.calls.length
  assert.deepEqual(await t.engine.publish(t.id, 'test'), { paused: true })
  const run = t.get()
  assert.equal(run.stage, 'paused')
  assert.equal(run.paused.reason, 'remote_diverged')
  assert.equal(await rev(t.bare, wt.branch), theirs) // no push, and never --force
  assert.equal(await rev(wt.path, 'HEAD'), mine) // the local commit is untouched
  assert.equal(t.fake.calls.length, calls)
  assert.match(t.notified.at(-1), /^⏸ <b>Paused<\/b>/)
  assert.deepEqual(await t.engine.publish(t.id, 'again'), { skipped: true }) // until someone resumes the run
})

test('no origin, or an origin on another host: nothing is pushed, and "local only" is logged once', async () => {
  const none = await setup({ origin: false })
  await none.engine.worktree(none.id)
  assert.deepEqual(await none.engine.publish(none.id, 'a'), { skipped: true })
  assert.deepEqual(await none.engine.publish(none.id, 'b'), { skipped: true })
  assert.equal(none.get().notes.filter((n) => /local only/.test(n.text)).length, 1)
  assert.equal(none.fake.calls.length, 0)
  const other = await setup({ remoteUrl: undefined }) // origin is a plain path: not GitLab, not GitHub
  await other.engine.worktree(other.id)
  assert.deepEqual(await other.engine.publish(other.id, 'a'), { skipped: true })
  assert.deepEqual(await heads(other.bare), [])
  assert.equal(other.fake.calls.length, 0)
})

test('an origin on another host with the project setting forge: gitlab is pushed and gets a draft MR', async () => {
  const t = await setup({ remoteUrl: undefined }) // origin is a plain path, like a self-hosted git.example.com
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(join(process.env.ARDHAN_HOME, 'projects', `${basename(t.dir)}.json`), JSON.stringify({ forge: 'gitlab' }))
  const wt = await t.engine.worktree(t.id)
  write(wt.path, 'one.js', 'export const one = 1\n'); await commit(wt.path, 'feat: one') // the draft opens at the first commit
  const out = await t.engine.publish(t.id, 'start')
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(await heads(t.bare), [t.get().worktree.branch])
  assert.ok(t.fake.calls.some((c) => c[0] === 'glab'), JSON.stringify(t.fake.calls))
  assert.equal(t.get().notes.filter((n) => /local only/.test(n.text)).length, 0)
})

test('a forge failure does not change the outcome and is retried at the next checkpoint; so is a failed push', async () => {
  const fake = forgeRunner(() => ({ code: 1, stderr: 'glab: 502 bad gateway' }))
  const t = await setup({ script: edit, fake })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.mr, undefined)
  assert.match(out.notes.map((n) => n.text).join('\n'), /publish \(\w+\) failed: .*502 bad gateway/)
  assert.equal(await rev(t.bare, out.worktree.branch), out.ready.head) // the push itself worked
  fake.handler = () => ({ code: 0, stdout: `${MR_URL}\n` })
  assert.deepEqual(await t.engine.publish(t.id, 'retry'), { ok: true })
  assert.equal(t.get().mr.url, MR_URL)
  // a push that fails: logged, never thrown
  const p = await setup()
  const wt = await p.engine.worktree(p.id)
  await git(real, p.dir, ['config', 'remote.origin.pushurl', join(tmpdir(), 'ardhan-no-such-origin')])
  assert.deepEqual(await p.engine.publish(p.id, 'x'), { ok: false })
  assert.match(p.get().notes.at(-1).text, /publish \(x\) failed: git push failed/)
  assert.equal(p.get().mr, undefined)
  assert.equal(wt.branch, p.get().worktree.branch)
})

test('no create call while the branch has no commit, on GitLab and on GitHub; the first commit opens one draft with --assignee <login> and no --reviewer', async () => {
  for (const forge of ['gitlab', 'github']) {
    const url = forge === 'github' ? 'https://github.com/o/r/pull/7' : MR_URL
    const fake = knownForge({ forge, user: 'ann', base: () => ({ code: 0, stdout: `${url}\n` }) })
    let atImplement = null
    const t = await setup({ fake, ...(forge === 'github' && { remoteUrl: 'https://github.com/o/r.git' }), script: async (role, req) => {
      if (role === 'implementer' && atImplement === null) atImplement = { heads: await heads(t.bare), creates: fake.of('create').length }
      return edit(role, req)
    } })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.deepEqual(atImplement, { heads: [out.worktree.branch], creates: 0 }, forge) // pushed bare, no MR yet
    const creates = fake.of('create')
    assert.equal(creates.length, 1, forge)
    assert.ok(creates[0].includes('--draft'), forge)
    assert.deepEqual([arg(creates[0], '--assignee'), arg(creates[0], '--reviewer')], [['ann'], []], forge)
    assert.equal(out.mr.url, url)
    assert.equal(out.notes.filter((n) => /draft MR opens at the first commit/.test(n.text)).length, 1, forge)
  }
})

test('a failed user read opens the draft without an assignee and logs one note, however many checkpoints retry', async () => {
  let creates = 0
  const fake = knownForge({ user: null, base: (argv) => (argv.includes('create') && ++creates === 1 ? { code: 1, stderr: 'down' } : { code: 0, stdout: `${MR_URL}\n` }) })
  const t = await setup({ script: edit, fake })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.mr.url, MR_URL)
  assert.equal(fake.of('create').length, 2) // the first failed, the next checkpoint retried
  assert.ok(fake.of('create').every((c) => !c.includes('--assignee')))
  assert.equal(out.notes.filter((n) => /without an assignee/.test(n.text)).length, 1)
})

test('a repo without origin pushes nothing and calls no forge', async () => {
  const t = await setup({ origin: false, script: edit })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.fake.calls.length, 0)
})

test('ship keeps the main worktree and its Orca tabs; it removes the task worktrees and closes their tabs first', async () => {
  const SPEC = '# Two files\n## Goal\nAdd two files.\n## Acceptance criteria\n- [ ] AC1: src/b.js exists\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: src/b.js exists\n### T2: Add c\n- Files: src/c.js\n- Depends: T1\n- Done when: src/c.js exists\n'
  const script = async (role, req) => {
    if (role === 'implementer') { const id = /Your task: (T\d)/.exec(req.prompt[0].text)[1]; write(req.cwd, id === 'T1' ? 'src/b.js' : 'src/c.js', `export const x = '${id}'\n`); return {} }
    return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: [] } }
  }
  const calls = []
  let t
  const orca = Object.assign(async () => {}, {
    close: async (r) => { calls.push(['close', r.id]) },
    closeTasks: async (r) => { calls.push(['closeTasks', r.id, r.tasks.map((x) => existsSync(x.worktree.path))]) },
  })
  t = await setup({ script, orca, run: { spec: { title: 'Two files', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC), tasks: tasksOf(SPEC) } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const before = (await git(real, t.dir, ['worktree', 'list'])).stdout
  assert.match(before, /-t1/)
  const pre = await t.engine.shipPreview(t.id)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(done.stage, 'done')
  assert.deepEqual(calls, [['closeTasks', t.id, [true, true]]]) // the tabs close while the task worktrees still exist; the run's own are not closed
  const run = t.get()
  assert.ok(existsSync(run.worktree.path))
  assert.equal(run.worktree.removed, undefined)
  for (const x of run.tasks) { assert.equal(x.worktree.removed, true); assert.ok(!existsSync(x.worktree.path)) }
  const after = (await git(real, t.dir, ['worktree', 'list'])).stdout
  assert.ok(after.includes(run.worktree.path) && !run.tasks.some((x) => after.includes(x.worktree.path)), after)
})

test('ship still removes the task worktrees when Orca fails to close their tabs; a run without tasks calls no Orca', async () => {
  const SPEC = '# One\n## Goal\nAdd b.\n## Acceptance criteria\n- [ ] AC1: src/b.js exists\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: src/b.js exists\n'
  const script = async (role, req) => {
    if (role === 'implementer') write(req.cwd, 'src/b.js', 'export const x = 1\n')
    return role === 'implementer' ? {} : { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: [] } }
  }
  const orca = Object.assign(async () => {}, { closeTasks: async () => { throw new Error('orca exploded') } })
  const t = await setup({ script, orca, run: { spec: { title: 'One', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC), tasks: tasksOf(SPEC) } })
  await t.engine.execute(t.id, {})
  const pre = await t.engine.shipPreview(t.id)
  assert.equal((await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' })).stage, 'done')
  assert.equal(t.get().tasks[0].worktree.removed, true)
  const asked = []
  const plain = await setup({ script: edit, orca: Object.assign(async () => {}, { closeTasks: async (r) => { asked.push(r.id) } }) })
  await plain.engine.execute(plain.id, {})
  const plainPre = await plain.engine.shipPreview(plain.id)
  await plain.engine.ship(plain.id, { head: plainPre.head, preview: plainPre.id, quote: 'y' }, { reviewer: 'rev' })
  assert.deepEqual(asked, [])
})

test('ship marks the draft MR ready with the final body; a run without a draft gets a draft that is ready only after the reviewer is added', async () => {
  const t = await setup({ script: edit })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready')
  const pre = await t.engine.shipPreview(t.id)
  assert.equal(pre.mrUrl, MR_URL)
  assert.match(pre.body, /## Summary[\s\S]*## What changed/)
  assert.doesNotMatch(pre.commits, /chore: start/)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(done.stage, 'done')
  assert.equal(done.ship.prUrl, MR_URL)
  const last = writes(t.fake).slice(-3)
  assert.deepEqual(last[0].slice(0, 4), ['glab', 'mr', 'update', out.worktree.branch])
  assert.equal(last[0][last[0].indexOf('--description') + 1], pre.body)
  assert.deepEqual(last[1], ['glab', 'mr', 'update', out.worktree.branch, '--reviewer', '+rev'])
  assert.deepEqual(last[2], ['glab', 'mr', 'update', out.worktree.branch, '--ready'])
  assert.equal(t.fake.of('create').length, 1) // no second MR

  // the forge was down for every checkpoint: ship creates the MR as a draft with the previewed body, adds the reviewer, then marks it ready
  let up = false
  const fake = forgeRunner((argv) => (argv.includes('create') && !up ? { code: 1, stderr: 'down' } : { code: 0, stdout: `${MR_URL}\n` }))
  const u = await setup({ script: edit, fake })
  await u.engine.execute(u.id, {})
  up = true
  const preview = await u.engine.shipPreview(u.id)
  assert.equal(preview.mrUrl, null)
  const shipped = await u.engine.ship(u.id, { head: preview.head, preview: preview.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(shipped.ship.prUrl, MR_URL)
  const [made, add, ready] = fake.calls.slice(-3)
  assert.deepEqual(made.slice(0, 4), ['glab', 'mr', 'create', '--draft'])
  assert.equal(arg(made, '--description')[0], preview.body)
  assert.deepEqual(arg(made, '--reviewer'), [])
  assert.deepEqual(add, ['glab', 'mr', 'update', shipped.worktree.branch, '--reviewer', '+rev'])
  assert.deepEqual(ready, ['glab', 'mr', 'update', shipped.worktree.branch, '--ready'])
  assert.equal(shipped.mr.url, MR_URL)
})

test('ship never leaves a ready MR without its reviewer: a create that refuses a field is a draft, and a failed reviewer add leaves it a draft', async () => {
  let up = false
  const fake = knownForge({ base: (argv) => {
    if (argv.includes('create') && !up) return { code: 1, stderr: 'down' }
    if (argv.includes('create') && argv.includes('--label')) return { code: 1, stderr: 'invalid label' }
    if (argv.includes('+rev')) return { code: 1, stderr: 'user not found: rev' }
    return { code: 0, stdout: `${MR_URL}\n` }
  } })
  const t = await setup({ script: edit, fake, run: { ticket: TICKET } })
  setMr(t, { labels: ['fe'], reviewer: 'rev' })
  await t.engine.execute(t.id, {})
  up = true
  const pre = await t.engine.shipPreview(t.id)
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }), /adding the reviewer failed: user not found/)
  assert.ok(fake.of('create').slice(-2).every((c) => c.includes('--draft')), 'every create is a draft')
  assert.equal(fake.calls.filter((a) => a.includes('--ready')).length, 0, 'never ready without the reviewer')
  assert.ok(fake.of('create').at(-1).includes('--assignee'), 'the retry without the label keeps the assignee')
})

test('a checkpoint that takes over commits by others invalidates the verification: checks and review run again before READY', async () => {
  let t
  let reviews = 0
  const seen = []
  t = await setup({
    script: async (role, req) => {
      if (role === 'implementer') { write(req.cwd, 'app.js', 'export const a = 2\n'); return {} }
      if (role === 'reviewer') {
        reviews++
        seen.push(existsSync(join(req.cwd, 'theirs.js')))
        if (reviews === 1) await otherDev(t, 'theirs.js') // another developer pushes while the review runs
      }
      return clear
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(reviews, 2)
  assert.deepEqual(seen, [false, true]) // the second review saw their commit
  assert.equal(out.ready.head, await rev(out.worktree.path, 'HEAD'))
  assert.equal(out.ready.head, await rev(t.bare, out.worktree.branch))
  assert.equal(out.verified.head, out.ready.head)
  assert.match((await git(real, out.worktree.path, ['log', '--format=%s'])).stdout, /feat: theirs\.js/)
  const pre = await t.engine.shipPreview(t.id) // the head check passes: READY is not stale
  assert.equal(pre.head, out.ready.head)
})

test('ship on a run with no saved MR that already exists on the host updates its body and marks it ready', async () => {
  // the draft exists on the host, but the record of it was lost: every checkpoint's create failed, ship's create finds it
  let up = false
  const fake = forgeRunner((argv) => (argv.includes('create')
    ? { code: 1, stderr: up ? `a merge request for this branch already exists:\n${MR_URL}` : 'down' }
    : { code: 0, stdout: `${MR_URL}\n` }))
  const t = await setup({ script: edit, fake })
  await t.engine.execute(t.id, {})
  assert.equal(t.get().mr, undefined)
  up = true
  const pre = await t.engine.shipPreview(t.id)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(done.stage, 'done')
  assert.equal(done.mr.url, MR_URL)
  const last = writes(fake).slice(-3)
  assert.equal(last[0][last[0].indexOf('--description') + 1], pre.body)
  assert.deepEqual(last[1], ['glab', 'mr', 'update', done.worktree.branch, '--reviewer', '+rev']) // the create that found it set no reviewer
  assert.deepEqual(last[2], ['glab', 'mr', 'update', done.worktree.branch, '--ready'])
})

/** A host that keeps the MR description: `mr view` answers with it as JSON, `mr update --description` changes it. */
function hostWithBody(initial = '') {
  const host = { body: initial }
  host.fake = forgeRunner((argv) => {
    if (argv.includes('view')) return { code: 0, stdout: JSON.stringify({ web_url: MR_URL, description: host.body }) }
    const i = argv.indexOf('--description')
    if (argv.includes('update') && i > 0) host.body = argv[i + 1]
    return { code: 0, stdout: `${MR_URL}\n` }
  })
  return host
}

test('ship keeps an MR description edited by hand after Ardhan wrote it, and still marks the MR ready', async () => {
  const host = hostWithBody()
  const t = await setup({ script: edit, fake: host.fake })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready')
  assert.ok(t.get().mr.bodyHash)
  host.body = '## Test report\n\n![screenshot](/uploads/abc/shot.png)' // someone adds screenshots on the host
  const pre = await t.engine.shipPreview(t.id)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(done.stage, 'done')
  assert.equal(host.body, '## Test report\n\n![screenshot](/uploads/abc/shot.png)')
  assert.deepEqual(host.fake.calls.at(-1), ['glab', 'mr', 'update', out.worktree.branch, '--ready'])
  assert.equal(done.notes.filter((n) => /edited outside Ardhan/.test(n.text)).length, 1)
})

test('Ardhan\'s own last description is still replaced at the next checkpoint and at ship', async () => {
  const host = hostWithBody()
  const t = await setup({ script: edit, fake: host.fake })
  await t.engine.execute(t.id, {})
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(host.body, pre.body)
  assert.equal(t.get().notes.filter((n) => /edited outside Ardhan/.test(n.text)).length, 0)
})

test('an MR opened by hand: glab answers "already exists: !20", ship finds it by branch, keeps its text and marks it ready', async () => {
  const host = { body: 'written by hand, with screenshots' }
  const fake = forgeRunner((argv) => {
    if (argv.includes('create')) return { code: 1, stderr: '409 {message: [Another open merge request already exists for this source branch: !20]}' }
    if (argv.includes('view')) return { code: 0, stdout: JSON.stringify({ web_url: MR_URL, description: host.body }) }
    return { code: 0, stdout: '' }
  })
  const t = await setup({ script: edit, fake })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.mr.url, MR_URL) // the first checkpoint found it
  assert.equal(out.mr.foreign, true)
  const pre = await t.engine.shipPreview(t.id)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(done.ship.prUrl, MR_URL)
  assert.equal(fake.calls.filter((a) => a.includes('--description') && a.includes('update')).length, 0)
  assert.deepEqual(fake.calls.at(-1), ['glab', 'mr', 'update', out.worktree.branch, '--ready'])
})

test('ship refuses a changed head and a failed ready, and stays shippable', async () => {
  const fake = forgeRunner()
  const t = await setup({ script: edit, fake })
  await t.engine.execute(t.id, {})
  const pre = await t.engine.shipPreview(t.id)
  const orig = fake.handler
  fake.handler = (argv) => (argv.includes('--ready') ? { code: 1, stderr: 'nope' } : orig(argv))
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' }), /marking the MR ready failed: nope/)
  assert.equal(t.get().stage, 'ship')
  fake.handler = orig
  await assert.rejects(t.engine.ship(t.id, { head: 'f'.repeat(40), preview: pre.id, quote: 'y' }, { reviewer: 'rev' }), /changed after the preview/)
  assert.equal((await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' })).stage, 'done')
})

test('ship that takes over commits by others stops with the resume advice, run id filled in', async () => {
  const t = await READY()
  const pre = await t.engine.shipPreview(t.id)
  await otherDev(t, 'theirs.js') // another developer pushes after the preview: the push takes over their commit
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' }),
    (e) => e.message.includes(`commits by others were added to the branch; run ardhan resume ${t.id} --note "verify the new commits", then /ardhan ship again`) && !/\/ardhan check/.test(e.message))
})

// ---------------------------------------------------------------- ship: reviewer, full body with the real-test proof
const PROOF_LOCAL = '## Real test proof\n\n![shot](\nvideo/a.gif\n)\n'
const PROOF_URL = '## Real test proof\n\n![shot](\nhttps://cdn.example/a.gif\n)\n'
const putProof = (t, text) => { mkdirSync(proofDir(t.id), { recursive: true }); writeFileSync(join(proofDir(t.id), 'mr-section.md'), text) }
const homeFile = (t) => join(process.env.ARDHAN_HOME, 'projects', `${basename(t.dir)}.json`)
const reviewed = (...names) => names.map((n) => ({ reviewers: (Array.isArray(n) ? n : [n]).map((u) => (typeof u === 'string' ? { username: u } : u)) }))
const READY = async (opts = {}) => {
  const t = await setup({ script: edit, ...opts })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  return t
}

test('shipPreview: the reviewer is mr.reviewer when set, and the forge is not asked who reviewed lately', async () => {
  const fake = knownForge({ merged: reviewed('alice') })
  const t = await READY({ fake })
  setMr(t, { reviewer: 'cfg' })
  const reads = fake.reads().length
  const pre = await t.engine.shipPreview(t.id)
  assert.deepEqual([pre.reviewer, pre.reviewerFrom], ['cfg', 'config'])
  assert.equal(fake.reads().length, reads)
  assert.deepEqual([t.get().shipPreview.reviewer, t.get().shipPreview.reviewerFrom], ['cfg', 'config'])
})

test('shipPreview: without mr.reviewer it is the most frequent of the last 30 merged MRs, leaving out the user and bots', async () => {
  const merged = reviewed(['bob', 'ann', 'dependabot'], ['bob', 'carol', { username: 'ci', bot: true }], ['carol', 'bob', 'renovate[bot]'], ['carol', 'ann'], ['ann', 'ann'], ['carol'])
  const fake = knownForge({ user: 'ann', merged })
  const t = await READY({ fake })
  const pre = await t.engine.shipPreview(t.id)
  assert.deepEqual([pre.reviewer, pre.reviewerFrom], ['carol', 'recent']) // carol 4, bob 3, ann (the user) 3 left out
  assert.ok(fake.calls.some((a) => a.join(' ') === 'glab api projects/:id/merge_requests?state=merged&order_by=updated_at&per_page=30'))
  // GitHub: the same count from gh pr list
  const hub = knownForge({ forge: 'github', user: 'ann', base: () => ({ code: 0, stdout: 'https://github.com/o/r/pull/7\n' }),
    merged: [{ latestReviews: [{ author: { login: 'zoe' } }, { author: { login: 'ann' } }], reviewRequests: [] }, { latestReviews: [{ author: { login: 'zoe' } }, { author: { login: 'github-actions[bot]' } }], reviewRequests: [{ login: 'max' }] }] })
  const h = await READY({ fake: hub, remoteUrl: 'https://github.com/o/r.git' })
  const preH = await h.engine.shipPreview(h.id)
  assert.deepEqual([preH.reviewer, preH.reviewerFrom], ['zoe', 'recent'])
})

test('shipPreview: no reviewer found (nothing merged, only the user and bots, or the read failed) is a preview with no reviewer, not an error', async () => {
  for (const [name, fake] of Object.entries({
    'nothing merged': knownForge({ merged: [] }),
    'only the user and bots': knownForge({ merged: reviewed(['ann', 'dependabot'], [{ username: 'x', bot: true }]) }),
    'the read failed': forgeRunner(),
  })) {
    const t = await READY({ fake })
    const pre = await t.engine.shipPreview(t.id)
    assert.equal(pre.reviewer, undefined, name)
    assert.equal(pre.reviewerFrom, undefined, name)
    assert.equal(t.get().stage, 'ship', name)
    // a read that worked and found no one says "none found"; a read that failed says it failed
    if (name === 'the read failed') {
      assert.ok(pre.reviewerError, name)
      assert.match(reviewerLine(pre), /^Reviewer: reviewer lookup failed: .+; ship needs --reviewer <login>$/)
    } else {
      assert.equal(pre.reviewerError, undefined, name)
      assert.equal(reviewerLine(pre), 'Reviewer: none found, ship needs --reviewer <login>', name)
    }
  }
})

test('shipPreview: the body is the full body; its proof section is the mr-section.md text, or "Real test: not run" without a report', async () => {
  const t = await READY({ fake: knownForge() })
  const bare = await t.engine.shipPreview(t.id)
  assert.equal(bare.proof, undefined)
  assert.match(bare.body, /## Real test proof\n\nReal test: not run/)
  putProof(t, PROOF_URL)
  const pre = await t.engine.shipPreview(t.id)
  assert.equal(pre.proof, PROOF_URL)
  assert.ok(pre.body.includes(PROOF_URL.trim()))
  assert.deepEqual(pre.body.match(/^## .*$/gm), ['## Summary', '## What changed', '## Reviewer guide', '## Tests', '## Security checks', '## Real test proof'])
  assert.equal(t.get().shipPreview.proof, PROOF_URL)
})

test('ship: writes the full body, adds the reviewer, marks ready, moves the ticket, saves mr.reviewer in the home file; the repo file stays as it was', async () => {
  const fake = knownForge({ merged: reviewed('alice', 'alice') })
  const t = await READY({ fake, run: { ticket: TICKET } })
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(homeFile(t), JSON.stringify({ maxRounds: 4, mr: { title: '{sentence}' } }))
  const repoFile = readFileSync(join(t.dir, '.ardhan', 'project.json'), 'utf8')
  putProof(t, PROOF_URL)
  const pre = await t.engine.shipPreview(t.id)
  assert.equal(pre.reviewer, 'alice')
  const n = fake.calls.length
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'zed' }) // the flag overrides the preview's choice
  assert.equal(done.stage, 'done')
  const sent = fake.calls.slice(n).filter((a) => a[1] !== 'api' && a[2] !== 'view') // the reads are not writes
  const branch = done.worktree.branch
  assert.deepEqual(sent.slice(0, 3).map((a) => a.filter((x) => x !== pre.body)), [
    ['glab', 'mr', 'update', branch, '--description'],
    ['glab', 'mr', 'update', branch, '--reviewer', '+zed'],
    ['glab', 'mr', 'update', branch, '--ready'],
  ])
  assert.equal(sent[0][sent[0].indexOf('--description') + 1], pre.body)
  assert.ok(!fake.calls.some((a) => a.includes('merge')), 'never merges')
  assert.ok(t.get().notes.some((x) => /ticket .*move to review/.test(x.text)))
  assert.deepEqual(JSON.parse(readFileSync(homeFile(t), 'utf8')), { maxRounds: 4, mr: { title: '{sentence}', reviewer: 'zed' } })
  assert.equal(readFileSync(join(t.dir, '.ardhan', 'project.json'), 'utf8'), repoFile)
})

test('ship with the preview\'s reviewer needs no flag; GitHub adds it with --add-reviewer', async () => {
  const fake = knownForge({ forge: 'github', base: () => ({ code: 0, stdout: 'https://github.com/o/r/pull/7\n' }), merged: [{ latestReviews: [{ author: { login: 'zoe' } }], reviewRequests: [] }] })
  const t = await READY({ fake, remoteUrl: 'https://github.com/o/r.git' })
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' })
  const branch = t.get().worktree.branch
  assert.deepEqual(writes(fake).slice(-2), [['gh', 'pr', 'edit', branch, '--add-reviewer', 'zoe'], ['gh', 'pr', 'ready', branch]])
  assert.equal(JSON.parse(readFileSync(homeFile(t), 'utf8')).mr.reviewer, 'zoe')
})

test('ship refuses with no reviewer and no --reviewer: no forge write, still shippable; --reviewer then ships', async () => {
  const fake = knownForge({ merged: [] })
  const t = await READY({ fake })
  const pre = await t.engine.shipPreview(t.id)
  const n = fake.calls.length
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }), /no reviewer.*--reviewer <login>/)
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: '' }), /no reviewer/)
  assert.equal(fake.calls.length, n)
  assert.equal(t.get().stage, 'ship')
  assert.ok(!existsSync(homeFile(t)))
  assert.equal((await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'alice' })).stage, 'done')
  assert.deepEqual(fake.of('update').map((a) => a[4]).filter((x) => x === '--reviewer'), ['--reviewer'])
})

test('ship --no-reviewer: no reviewer is added, the MR is marked ready, the choice is saved as mr.reviewer none, and the preview id binds it', async () => {
  const fake = knownForge({ merged: reviewed('alice') })
  const t = await READY({ fake })
  const plain = await t.engine.shipPreview(t.id)
  const pre = await t.engine.shipPreview(t.id, { noReviewer: true })
  assert.deepEqual([pre.reviewer, pre.noReviewer, pre.reviewerFrom], [undefined, true, 'asked'])
  assert.equal(reviewerLine(pre), 'Reviewer: none (--no-reviewer)')
  assert.notEqual(pre.id, plain.id, 'the choice is part of the preview id')
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' })
  assert.equal(done.stage, 'done')
  assert.equal(done.ship.reviewer, undefined)
  assert.equal(fake.calls.filter((a) => a.includes('--reviewer') || a.includes('--add-reviewer')).length, 0, 'no reviewer call')
  assert.equal(fake.calls.filter((a) => a.includes('--ready')).length, 1)
  assert.equal(JSON.parse(readFileSync(homeFile(t), 'utf8')).mr.reviewer, 'none')
})

test('ship --no-reviewer at ship time works after a preview that found none; mr.reviewer none is the default later, an explicit --reviewer still wins', async () => {
  const fake = knownForge({ merged: [] })
  const a = await READY({ fake })
  const pre = await a.engine.shipPreview(a.id)
  assert.equal(pre.reviewer, undefined)
  assert.equal((await a.engine.ship(a.id, { head: pre.head, preview: pre.id, quote: 'y' }, { noReviewer: true })).stage, 'done')
  assert.equal(JSON.parse(readFileSync(homeFile(a), 'utf8')).mr.reviewer, 'none')
  // the next ship of the repo: no flag, no forge read, no reviewer, the home file is not rewritten
  const raw = readFileSync(homeFile(a), 'utf8')
  const f2 = knownForge({ merged: reviewed('alice') })
  const b = await READY({ fake: f2 })
  const asked = () => f2.reads().filter((x) => x.some((w) => /state=merged/.test(w))).length // READY's own preview may have asked once
  const askedAtReady = asked()
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(homeFile(b), raw)
  const preB = await b.engine.shipPreview(b.id)
  assert.deepEqual([preB.reviewer, preB.noReviewer, preB.reviewerFrom], [undefined, true, 'config'])
  assert.equal(reviewerLine(preB), 'Reviewer: none (--no-reviewer)')
  assert.equal(asked(), askedAtReady, 'the preview does not ask the forge who reviewed lately')
  assert.equal((await b.engine.ship(b.id, { head: preB.head, preview: preB.id, quote: 'y' })).stage, 'done')
  assert.equal(f2.calls.filter((x) => x.includes('--reviewer')).length, 0)
  assert.equal(readFileSync(homeFile(b), 'utf8'), raw)
  // --reviewer wins over the saved none, and is saved
  const c = await READY({ fake: knownForge() })
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(homeFile(c), raw)
  const preC = await c.engine.shipPreview(c.id, { reviewer: 'zed' })
  assert.deepEqual([preC.reviewer, preC.noReviewer, preC.reviewerFrom], ['zed', undefined, 'asked'])
  await c.engine.ship(c.id, { head: preC.head, preview: preC.id, quote: 'y' })
  assert.equal(JSON.parse(readFileSync(homeFile(c), 'utf8')).mr.reviewer, 'zed')
})

test('--reviewer and --no-reviewer together is an error in the preview and in ship; a missing reviewer names both options', async () => {
  const fake = knownForge({ merged: [] })
  const t = await READY({ fake })
  await assert.rejects(t.engine.shipPreview(t.id, { reviewer: 'zed', noReviewer: true }), /--reviewer and --no-reviewer cannot be used together/)
  const pre = await t.engine.shipPreview(t.id)
  const n = fake.calls.length
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'zed', noReviewer: true }), /--reviewer and --no-reviewer cannot be used together/)
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }), /no reviewer.*--reviewer <login> or --no-reviewer/)
  assert.equal(fake.calls.length, n, 'nothing written')
  assert.equal(t.get().stage, 'ship')
})

test('ship refuses a reviewer that is not a login (a flag, a space): nothing is written', async () => {
  const fake = knownForge()
  const t = await READY({ fake })
  const pre = await t.engine.shipPreview(t.id)
  const n = fake.calls.length
  for (const bad of ['--add-reviewer', 'a b', '+x', 'x;y']) await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: bad }), /not a valid login/, bad)
  assert.equal(fake.calls.length, n)
})

test('ship refuses while the previewed proof section holds a local path, names it, writes nothing; the next preview with URLs ships', async () => {
  const fake = knownForge({ merged: reviewed('alice') })
  const t = await READY({ fake })
  putProof(t, PROOF_LOCAL)
  const pre = await t.engine.shipPreview(t.id)
  const n = fake.calls.length
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' }), /local path.*video\/a\.gif/s)
  assert.equal(fake.calls.length, n)
  assert.equal(t.get().stage, 'ship')
  putProof(t, PROOF_URL)
  // the file changed but the preview did not: the user said yes to the old text, so ship still refuses until the preview is shown again
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' }), /video\/a\.gif/)
  const again = await t.engine.shipPreview(t.id)
  assert.equal((await t.engine.ship(t.id, { head: again.head, preview: again.id, quote: 'y' }, { reviewer: 'rev' })).stage, 'done')
})

test('ship: a reviewer the host refuses fails the ship before the MR is marked ready and saves nothing; it stays shippable', async () => {
  const fake = knownForge()
  const t = await READY({ fake })
  const pre = await t.engine.shipPreview(t.id)
  const orig = fake.base
  fake.base = (argv) => (argv.includes('+nobody') ? { code: 1, stderr: 'user not found' } : orig(argv))
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'nobody' }), /adding the reviewer failed: user not found/)
  assert.ok(!fake.calls.some((a) => a.includes('--ready')))
  assert.ok(!existsSync(homeFile(t)))
  assert.equal(t.get().stage, 'ship')
  assert.equal((await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'alice' })).stage, 'done')
})

test('ship: a home settings file that cannot be read is left alone and noted; the MR is still shipped', async () => {
  const t = await READY({ fake: knownForge() })
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(homeFile(t), '{nope')
  const pre = await t.engine.shipPreview(t.id)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'alice' })
  assert.equal(done.stage, 'done')
  assert.equal(readFileSync(homeFile(t), 'utf8'), '{nope')
  assert.equal(t.get().notes.filter((x) => /could not save mr\.reviewer/.test(x.text)).length, 1)
})

test('shipPreview: when the user\'s own login cannot be read, no reviewer is picked from the history (it could be the user); --reviewer names one', async () => {
  const fake = knownForge({ user: null, merged: reviewed('ann', 'ann', 'bob') })
  const t = await READY({ fake })
  const pre = await t.engine.shipPreview(t.id)
  assert.equal(pre.reviewer, undefined)
  assert.equal(pre.reviewerError, '401 Unauthorized')
  assert.equal(reviewerLine(pre), 'Reviewer: reviewer lookup failed: 401 Unauthorized; ship needs --reviewer <login>')
  assert.equal(pre.reviewerNote, undefined)
  assert.ok(!fake.calls.some((a) => a.join(' ').includes('state=merged')), 'the history is not even used')
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }), /no reviewer/)
  const named = await t.engine.shipPreview(t.id, { reviewer: 'carol' })
  assert.deepEqual([named.reviewer, named.reviewerFrom], ['carol', 'asked'])
  await assert.rejects(t.engine.shipPreview(t.id, { reviewer: '--x' }), /not a valid login/)
})

test('shipPreview: a failed list of recent reviewers is a reviewerError too: first line only, at most 120 characters', async () => {
  const lookup = (stderr) => forgeRunner((argv) => (argv[2] === 'user' ? { code: 0, stdout: JSON.stringify({ username: 'ann' }) } : argv[1] === 'api' ? { code: 1, stderr } : { code: 0, stdout: `${MR_URL}\n` }))
  const one = await READY({ fake: lookup('500 Server Error\nsecond line\nthird') })
  assert.equal((await one.engine.shipPreview(one.id)).reviewerError, '500 Server Error')
  const long = await READY({ fake: lookup('x'.repeat(300)) })
  assert.equal((await long.engine.shipPreview(long.id)).reviewerError, 'x'.repeat(120))
  const tall = await READY({ fake: lookup(`\n  500 Server Error\n${'y'.repeat(400)}`) }) // a long answer: the head names the cause, not its tail
  assert.equal((await tall.engine.shipPreview(tall.id)).reviewerError, '500 Server Error')
})

test('ship saves mr.reviewer only for --reviewer and a recent reviewer: mr.reviewer from the settings leaves the home file untouched (bytes) or absent', async () => {
  const shipWith = async (t, opts) => {
    const pre = await t.engine.shipPreview(t.id)
    await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, opts)
    return pre
  }
  // config in the home file: not rewritten, even with a different key order or spacing
  const home = await READY({ fake: knownForge({ merged: reviewed('alice') }) })
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  const raw = '{ "mr": {"reviewer":   "cfg"},\n  "maxRounds": 4 }\n'
  writeFileSync(homeFile(home), raw)
  assert.equal((await shipWith(home, undefined)).reviewerFrom, 'config')
  assert.equal(home.get().stage, 'done')
  assert.equal(readFileSync(homeFile(home), 'utf8'), raw)
  // config in the repo's own file: no home file appears
  const repo = await READY({ fake: knownForge({ merged: reviewed('alice') }) })
  writeFileSync(join(repo.dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 3, lessons: false, mr: { reviewer: 'cfg' } }))
  assert.equal((await shipWith(repo, undefined)).reviewerFrom, 'config')
  assert.equal(repo.get().stage, 'done')
  assert.ok(!existsSync(homeFile(repo)))
  // --reviewer: saved
  const asked = await READY({ fake: knownForge({ merged: reviewed('alice') }) })
  setMr(asked, { reviewer: 'cfg' })
  await shipWith(asked, { reviewer: 'zed' })
  assert.equal(JSON.parse(readFileSync(homeFile(asked), 'utf8')).mr.reviewer, 'zed')
  // the most frequent recent reviewer: saved
  const recent = await READY({ fake: knownForge({ merged: reviewed('alice', 'alice') }) })
  assert.equal((await shipWith(recent, undefined)).reviewerFrom, 'recent')
  assert.equal(JSON.parse(readFileSync(homeFile(recent), 'utf8')).mr.reviewer, 'alice')
  // --reviewer that is the preview's config login: the user asked for it, so it is saved
  const same = await READY({ fake: knownForge() })
  setMr(same, { reviewer: 'cfg' })
  await shipWith(same, { reviewer: 'cfg' })
  assert.equal(JSON.parse(readFileSync(homeFile(same), 'utf8')).mr.reviewer, 'cfg')
})

test('ship records shipBody once the full body is on the MR, before the reviewer and ready: a failed ready still gives a relink and currentBody the full body', async () => {
  let n = 0
  let readyFails = true
  const fake = knownForge({ base: (argv) => (argv.includes('--ready') && readyFails ? { code: 1, stderr: 'nope' } : { code: 0, stdout: argv.includes('create') ? `https://gitlab.example.com/g/p/-/merge_requests/${++n}\n` : '' }) })
  const a = await READY({ fake })
  putProof(a, PROOF_URL.replace('## Real test proof', '## Real test proof\n\nReal test: it passed'))
  const pre = await a.engine.shipPreview(a.id, { reviewer: 'rev' })
  assert.equal(a.get().shipBody, undefined, 'nothing before ship')
  await assert.rejects(a.engine.ship(a.id, { head: pre.head, preview: pre.id, quote: 'y' }), /marking the MR ready failed: nope/)
  const sb = a.get().shipBody
  assert.equal(sb.proof, pre.proof)
  assert.equal(sb.stat, pre.stat)
  assert.equal(typeof sb.at, 'number')
  assert.equal(a.get().ship, null)
  assert.equal(a.get().stage, 'ship')
  assert.ok(a.engine.currentBody(a.get()).includes('Real test: it passed'), 'currentBody: the full body with the recorded proof')
  // a linked run's MR opens: its relink writes the body of a's MR
  const b = a.store.save({ ...newRun(a.store, { sessionId: 's', repo: a.dir, goal: 'set a to 2' }), linked: [a.id] })
  const before = fake.calls.length
  await a.engine.execute(b.id, {})
  const rewrite = fake.calls.slice(before).filter((c) => c.includes('update') && c.includes(a.get().worktree.branch) && c.includes('--description')).at(-1)
  const body = arg(rewrite, '--description')[0]
  assert.ok(body.includes('Real test proof') && body.includes('Real test: it passed') && body.includes('## What changed'), 'the full body, not the draft')
  // shipped for real: ship wins over shipBody
  readyFails = false
  await a.engine.ship(a.id, { head: pre.head, preview: pre.id, quote: 'y' })
  assert.equal(a.get().ship.proof, pre.proof)
})

test('ship records shipBody for a draft it creates itself; a ship that stops before any write records none', async () => {
  let up = false
  const fake = knownForge({ base: (argv) => (argv.includes('create') && !up ? { code: 1, stderr: 'down' } : argv.includes('--ready') ? { code: 1, stderr: 'nope' } : { code: 0, stdout: `${MR_URL}\n` }) })
  const t = await READY({ fake })
  up = true
  const pre = await t.engine.shipPreview(t.id)
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'a b' }), /not a valid login/)
  assert.equal(t.get().shipBody, undefined, 'refused before any write')
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'rev' }), /marking the MR ready failed/)
  assert.deepEqual(Object.keys(t.get().shipBody).sort(), ['at', 'files', 'proof', 'stat'])
  assert.ok(fake.of('create').length >= 1 && t.get().mr.url === MR_URL)
})

const proofOf = (label) => PROOF_URL.replace('## Real test proof', `## Real test proof\n\nReal test: ${label}`)
const lastBodyTo = (fake, branch) => arg(fake.of('update').filter((c) => c.includes(branch) && c.includes('--description')).at(-1) ?? [], '--description')[0]

test('re-ship that fails at ready after the body write: a relink and currentBody give the new proof, not the earlier shipped one; a good ship then wins', async () => {
  let readyFails = false
  const open = { iid: 7, state: 'opened', title: 't', description: '', web_url: MR_URL } // the answer to the MR read: it is open
  const fake = knownForge({ merged: open, base: (argv) => (argv.includes('--ready') && readyFails ? { code: 1, stderr: 'nope' } : { code: 0, stdout: `${MR_URL}\n` }) })
  const a = await READY({ fake })
  putProof(a, proofOf('proof A'))
  const one = await a.engine.shipPreview(a.id, { reviewer: 'rev' })
  await a.engine.ship(a.id, { head: one.head, preview: one.id, quote: 'y' })
  assert.equal(a.get().stage, 'done')
  putProof(a, proofOf('proof B'))
  const two = await a.engine.shipPreview(a.id, { reviewer: 'rev' }) // the MR is still open: shipped again
  readyFails = true
  await assert.rejects(a.engine.ship(a.id, { head: two.head, preview: two.id, quote: 'y' }), /marking the MR ready failed: nope/)
  assert.ok(a.get().ship.proof.includes('proof A'), 'the completed ship record is kept')
  assert.ok(a.engine.currentBody(a.get()).includes('proof B') && !a.engine.currentBody(a.get()).includes('proof A'))
  const b = a.store.save({ ...newRun(a.store, { sessionId: 's', repo: a.dir, goal: 'set a to 2' }), linked: [a.id] })
  await a.engine.relink(b)
  const body = lastBodyTo(fake, a.get().worktree.branch)
  assert.ok(body.includes('proof B') && !body.includes('proof A'), 'the relink writes the latest body, not the first ship\'s')
  readyFails = false
  await a.engine.ship(a.id, { head: two.head, preview: two.id, quote: 'y' })
  assert.ok(a.get().ship.proof.includes('proof B') && a.get().shipBody === undefined, 'a finished ship replaces the record and clears shipBody')
  assert.ok(a.engine.currentBody(a.get()).includes('proof B'))
})

test('ship creating its own MR: a reciprocal relink that runs while the first ship waits on the linked MR already sees the full body', async () => {
  let up = false
  let n = 0
  let a
  let b
  let reciprocal
  const fake = forgeRunner((argv) => {
    if (argv.includes('create') && !up) return { code: 1, stderr: 'down' }
    // a's relink is writing b's MR: now b's own relink writes a's MR, which has a url since the create
    if (b && argv.includes('update') && argv.includes(a.store.get(b.id).worktree?.branch ?? '\0') && !reciprocal) reciprocal = a.engine.relink(a.store.get(b.id))
    return { code: 0, stdout: argv.includes('create') ? `https://gitlab.example.com/g/p/-/merge_requests/${++n}\n` : '' }
  })
  a = await setup({ script: edit, fake })
  b = a.store.save({ ...newRun(a.store, { sessionId: 's', repo: a.dir, goal: 'set a to 2' }), linked: [a.id] })
  a.store.update(a.id, (x) => { x.linked = [b.id] })
  await a.engine.execute(a.id, {})
  await a.engine.execute(b.id, {})
  a.store.update(b.id, (x) => { x.mr = { url: 'https://gitlab.example.com/g/p/-/merge_requests/9', forge: 'gitlab', createdAt: 1 } })
  assert.equal(a.get().mr, undefined)
  up = true
  putProof(a, proofOf('proof T2'))
  const pre = await a.engine.shipPreview(a.id, { reviewer: 'rev' })
  await a.engine.ship(a.id, { head: pre.head, preview: pre.id, quote: 'y' })
  await reciprocal
  assert.ok(reciprocal, 'the reciprocal relink ran while the ship was in progress')
  const sent = fake.of('update').filter((c) => c.includes(a.get().worktree.branch) && c.includes('--description')).map((c) => arg(c, '--description')[0])
  assert.ok(sent.length >= 1 && sent.every((x) => x.includes('proof T2') && x.includes('## What changed')), `every write to a's MR is the full body: ${sent.map((x) => x.slice(0, 40))}`)
})

test('ship that keeps a human-edited description records no shipBody, so a failed ready leaves nothing that claims the proof was written', async () => {
  let ready = false
  const fake = knownForge({ base: (argv) => (argv.includes('view') ? { code: 0, stdout: JSON.stringify({ web_url: MR_URL, description: 'Written by a human' }) } : argv.includes('--ready') && !ready ? { code: 1, stderr: 'nope' } : { code: 0, stdout: `${MR_URL}\n` }) })
  const a = await READY({ fake })
  putProof(a, proofOf('unposted proof'))
  const pre = await a.engine.shipPreview(a.id, { reviewer: 'rev' })
  assert.equal(pre.descriptionKept, true)
  const writes = fake.calls.length
  await assert.rejects(a.engine.ship(a.id, { head: pre.head, preview: pre.id, quote: 'y' }), /marking the MR ready failed: nope/)
  assert.ok(!fake.calls.slice(writes).some((c) => c.includes('update') && c.includes('--description')), 'the human text was not written over')
  assert.equal(a.get().shipBody, undefined)
  assert.ok(!a.engine.currentBody(a.get()).includes('unposted proof'), 'currentBody is still the draft')
})

test('ship: the reviewer\'s provenance is part of the preview id; a newer preview of the same login from another source refuses the older yes', async () => {
  const t = await READY({ fake: knownForge() })
  setMr(t, { reviewer: 'alice' })
  const raw = readFileSync(homeFile(t), 'utf8')
  const viaConfig = await t.engine.shipPreview(t.id)
  const viaFlag = await t.engine.shipPreview(t.id, { reviewer: 'alice' }) // another session, the same login
  assert.deepEqual([viaConfig.reviewerFrom, viaFlag.reviewerFrom], ['config', 'asked'])
  assert.notEqual(viaConfig.id, viaFlag.id)
  await assert.rejects(t.engine.ship(t.id, { head: viaConfig.head, preview: viaConfig.id, quote: 'y' }), /another preview/)
  assert.equal(readFileSync(homeFile(t), 'utf8'), raw, 'the refused yes saved nothing')
  assert.equal(t.get().stage, 'ship')
})

test('ship: a yes is bound to its preview id; a newer preview at the same head (other reviewer or proof) refuses the older yes, and no id refuses too', async () => {
  const fake = knownForge()
  const t = await READY({ fake })
  putProof(t, PROOF_URL)
  const one = await t.engine.shipPreview(t.id, { reviewer: 'alice' })
  const two = await t.engine.shipPreview(t.id, { reviewer: 'bob' }) // another session, the same head
  assert.equal(one.head, two.head)
  assert.notEqual(one.id, two.id)
  const n = fake.calls.length
  await assert.rejects(t.engine.ship(t.id, { head: one.head, preview: one.id, quote: 'y' }), /another preview than the one stored now/)
  await assert.rejects(t.engine.ship(t.id, { head: two.head, quote: 'y' }), /another preview/)
  assert.equal(fake.calls.length, n, 'no forge write for a stale yes')
  const done = await t.engine.ship(t.id, { head: two.head, preview: two.id, quote: 'y' })
  assert.equal(done.ship.reviewer, 'bob')
})

test('the proof stays off the MR until ship: READY writes the draft only, and a later relink reuses the shipped proof, not a newer file', async () => {
  const fake = knownForge({ merged: reviewed('alice') })
  const t = await setup({ script: async (role, req) => { if (role === 'implementer') putProof(t, PROOF_LOCAL); return edit(role, req) }, fake })
  assert.equal((await t.engine.execute(t.id, {})).stage, 'ready')
  assert.ok(!fake.calls.some((a) => a.join(' ').includes('video/a.gif') || a.join(' ').includes('Real test proof')), 'a local path never reaches the forge before ship')
  putProof(t, PROOF_URL)
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' })
  putProof(t, PROOF_LOCAL) // the file changes after ship
  const body = t.engine.currentBody(t.get())
  assert.ok(body.includes('https://cdn.example/a.gif') && !body.includes('video/a.gif'), 'the shipped proof snapshot')
})

test('shipPreview refuses a description over the host limit and says to shorten the proof; nothing is cut, written or stored', async () => {
  const fake = knownForge()
  const t = await READY({ fake })
  const prepared = t.get().shipPreview // READY's own preview, made before the proof grew
  assert.ok(prepared)
  putProof(t, `## Real test proof\n\n<details><summary>big.json</summary><pre>${'x'.repeat(61_000)}</pre></details>\n`)
  const n = fake.calls.length
  await assert.rejects(t.engine.shipPreview(t.id), /over the 60000.*Shorten the real-test proof.*Nothing was cut or written/s)
  assert.equal(t.get().stage, 'ready')
  assert.deepEqual(t.get().shipPreview, prepared) // nothing was stored: the earlier preview stands as it was
  assert.equal(fake.calls.slice(n).filter((a) => a.includes('update')).length, 0)
})

test('a kept (hand-edited) description: the preview shows the text the MR has, says the proof is not added, and ship refuses when it changed since', async () => {
  const host = hostWithBody()
  const t = await READY({ fake: host.fake })
  putProof(t, PROOF_URL)
  host.body = '## Test report\n\n![screenshot](/uploads/abc/shot.png)'
  const pre = await t.engine.shipPreview(t.id, { reviewer: 'rev' })
  assert.equal(pre.descriptionKept, true)
  assert.equal(pre.body, host.body)
  assert.ok(!pre.body.includes(PROOF_URL.trim()))
  assert.match(descriptionLine(pre), /kept.*NOT added/)
  assert.equal(descriptionLine({}), '')
  host.body = '## Another edit' // someone edits it again after the preview
  await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }), /no longer the one the preview showed/)
  assert.ok(!host.fake.calls.some((a) => a.includes('--ready')))
})

test('ship refuses from a terminal inside a task worktree, before any push or forge write: it would close its own tab', async () => {
  const SPEC = '# Two files\n## Goal\nAdd two files.\n## Acceptance criteria\n- [ ] AC1: src/b.js exists\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: src/b.js exists\n### T2: Add c\n- Files: src/c.js\n- Depends: T1\n- Done when: src/c.js exists\n'
  const script = async (role, req) => {
    if (role === 'implementer') { const id = /Your task: (T\d)/.exec(req.prompt[0].text)[1]; write(req.cwd, id === 'T1' ? 'src/b.js' : 'src/c.js', `export const x = '${id}'\n`); return {} }
    return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: [] } }
  }
  const fake = knownForge()
  const t = await setup({ script, fake, run: { spec: { title: 'Two files', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC), tasks: tasksOf(SPEC) } })
  assert.equal((await t.engine.execute(t.id, {})).stage, 'ready')
  const pre = await t.engine.shipPreview(t.id, { reviewer: 'rev' })
  const n = fake.calls.length
  const home = process.cwd()
  process.chdir(t.get().tasks[0].worktree.path)
  try {
    await assert.rejects(t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }), /inside the worktree of T1.*run it from the run's own worktree/)
  } finally { process.chdir(home) }
  assert.equal(fake.calls.length, n)
  assert.equal(t.get().tasks[0].worktree.removed, undefined)
  process.chdir(t.get().worktree.path) // the run's own worktree is fine
  try { assert.equal((await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' })).stage, 'done') } finally { process.chdir(home) }
})

test('ship of a done run whose MR is still open previews and ships again (the main worktree is kept for it)', async () => {
  const fake = forgeRunner((argv) => (argv[1] === 'api' ? { code: 0, stdout: JSON.stringify({ iid: 7, state: 'opened', web_url: MR_URL }) } : { code: 0, stdout: `${MR_URL}\n` }))
  const t = await READY({ fake })
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'y' }, { reviewer: 'alice' })
  assert.ok(existsSync(t.get().worktree.path))
  const again = await t.engine.shipPreview(t.id) // the MR reads open
  assert.equal(again.head, pre.head)
})

test('a new run branch is feat/<title slug> with no random tail', async () => {
  const t = await setup()
  const wt = await t.engine.worktree(t.id)
  assert.equal(wt.branch, 'feat/set-a-to-2')
  assert.equal(basename(wt.path), 'set-a-to-2')
})

test('a branch name taken on origin by someone else gets -2, and the taken branch is left alone', async () => {
  const t = await setup()
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', t.bare, '.'])
  await git(real, other, ['checkout', '-q', '-b', 'feat/set-a-to-2'])
  write(other, 'x.js', 'export const x = 1\n')
  await git(real, other, ['add', '-A'])
  await git(real, other, ['-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-q', '-m', 'theirs'])
  await git(real, other, ['push', '-q', 'origin', 'HEAD'])
  const theirs = await rev(other, 'HEAD')
  const wt = await t.engine.worktree(t.id)
  assert.equal(wt.branch, 'feat/set-a-to-2-2')
  assert.equal(basename(wt.path), 'set-a-to-2-2')
  assert.equal((await git(real, t.bare, ['rev-parse', 'refs/heads/feat/set-a-to-2'])).stdout.trim(), theirs)
})

test('a branch name taken locally (an earlier run of the same title) gets the next free number', async () => {
  const t = await setup()
  await git(real, t.dir, ['branch', 'feat/set-a-to-2'])
  await git(real, t.dir, ['branch', 'feat/set-a-to-2-2'])
  assert.equal((await t.engine.worktree(t.id)).branch, 'feat/set-a-to-2-3')
})

test('an origin that cannot be read stops the branch pick: no worktree, no guessed name', async () => {
  const t = await setup()
  await git(real, t.dir, ['remote', 'set-url', 'origin', join(tmpdir(), 'ardhan-no-such-origin')])
  await assert.rejects(t.engine.worktree(t.id), /cannot read origin to pick a free branch name for feat\/set-a-to-2/)
  assert.equal(t.get().worktree ?? null, null)
})

test('a team run that diverged stops merging: running tasks stay ready, no new merge touches the worktree', async () => {
  const SPEC = '# Two files\n## Goal\nAdd two files.\n## Acceptance criteria\n- [ ] AC1: src/b.js exists\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: src/b.js exists\n### T2: Add c\n- Files: src/c.js\n- Done when: src/c.js exists\n'
  let t
  const script = async (role, req) => {
    if (role !== 'implementer') return { structured: { ready: true, summary: 'ok', criteria: [], findings: [] } }
    const id = /Your task: (T\d)/.exec(req.prompt[0].text)[1]
    if (id === 'T1') { await otherDev(t, 'theirs.js') } // origin gets a commit the run branch lacks: T1's checkpoint diverges
    else for (let i = 0; i < 200 && t.get().paused?.reason !== 'remote_diverged'; i++) await new Promise((r) => setTimeout(r, 50)) // T2 is done only after the pause
    write(req.cwd, id === 'T1' ? 'src/b.js' : 'src/c.js', `export const x = '${id}'\n`)
    return {}
  }
  t = await setup({ script, run: { spec: { title: 'Two files', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC), tasks: tasksOf(SPEC) } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'paused')
  assert.equal(out.paused.reason, 'remote_diverged')
  assert.deepEqual(out.tasks.map((x) => x.state), ['merged', 'ready']) // T2 waits for its merge, not blocked
  assert.equal(existsSync(join(out.worktree.path, 'src', 'c.js')), false) // the user's worktree was left alone
  assert.equal(await git(real, out.worktree.path, ['status', '--porcelain']).then((r) => r.stdout.trim()), '')
})

// ---------------------------------------------------------------- project base branch
/** The project's `base` setting, kept outside the repo (<ardhanHome()>/projects/<folder>.json). */
function setBase(t, base) {
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(join(process.env.ARDHAN_HOME, 'projects', `${basename(t.dir)}.json`), JSON.stringify({ base }))
}

/** A `develop` branch on origin made by someone else: this checkout has never seen it. Returns its head. */
async function originDevelop(t) {
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', t.bare, '.'])
  await git(real, other, ['config', 'user.email', 'o@o'])
  await git(real, other, ['config', 'user.name', 'other'])
  await git(real, other, ['checkout', '-q', '-b', 'develop'])
  write(other, 'dev.js', 'export const dev = 1\n')
  await commit(other, 'feat: dev')
  await git(real, other, ['push', '-q', 'origin', 'develop'])
  return rev(other, 'HEAD')
}

test('a project with base starts runs at origin/<base> and its MRs target it, draft and ship', async () => {
  let up = false
  const fake = forgeRunner((argv) => (argv.includes('create') && !up ? { code: 1, stderr: 'down' } : { code: 0, stdout: `${MR_URL}\n` }))
  const t = await setup({ script: edit, fake })
  setBase(t, 'develop')
  const dev = await originDevelop(t)
  assert.notEqual(dev, await rev(t.dir, 'main'))
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'develop')
  assert.equal(out.worktree.baseCommit, dev) // fetched from origin, no local develop exists
  assert.ok(existsSync(join(out.worktree.path, 'dev.js')))
  const drafts = fake.calls.filter((a) => a.includes('create') && a.includes('--draft'))
  assert.ok(drafts.length >= 1)
  for (const d of drafts) assert.equal(d[d.indexOf('--target-branch') + 1], 'develop')
  // the draft was down: ship opens the MR, also into develop
  up = true
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  const made = fake.calls.filter((a) => a.includes('create')).at(-1)
  assert.equal(made[made.indexOf('--target-branch') + 1], 'develop')
})

test('base: a stale origin/<base> is refreshed by the fetch; a branch only on this machine is the fallback', async () => {
  const t = await setup({ script: edit })
  setBase(t, 'develop')
  const first = await originDevelop(t)
  await git(real, t.dir, ['fetch', '-q', 'origin', 'develop']) // origin/develop is now known here, then moves on
  assert.equal(await rev(t.dir, 'origin/develop'), first)
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', '-b', 'develop', t.bare, '.'])
  await git(real, other, ['config', 'user.email', 'o@o'])
  await git(real, other, ['config', 'user.name', 'other'])
  write(other, 'later.js', 'export const later = 1\n'); await commit(other, 'feat: later')
  await git(real, other, ['push', '-q', 'origin', 'develop'])
  assert.equal((await t.engine.worktree(t.id)).baseCommit, await rev(other, 'HEAD'))

  // no `develop` on origin: the local branch is used
  const u = await setup({ script: edit })
  setBase(u, 'develop')
  await git(real, u.dir, ['branch', 'develop'])
  write(u.dir, 'local.js', 'export const l = 1\n'); await commit(u.dir, 'feat: local on main') // main moves on, develop stays
  assert.equal((await u.engine.worktree(u.id)).baseCommit, await rev(u.dir, 'develop'))
  assert.equal(u.get().base, 'develop')
})

test('base: a missing branch and a bad name stop the run at the worktree, nothing is created', async () => {
  const t = await setup()
  setBase(t, 'develop')
  await assert.rejects(t.engine.worktree(t.id), /base branch develop not found/)
  assert.equal(t.get().worktree, null)
  setBase(t, '--upload-pack=x')
  await assert.rejects(t.engine.worktree(t.id), /bad base branch/)
})

test('without base the run starts at HEAD and targets origin/HEAD, with no run.base', async () => {
  const t = await setup({ script: edit })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.base, undefined)
  assert.equal(out.worktree.baseCommit, await rev(t.dir, 'main'))
})

// ---------------------------------------------------------------- team conventions: MR fields and linked runs

const TICKET = { kind: 'gitlab', ref: '#12', url: 'https://gitlab.example.com/g/p/-/issues/12', number: 12, title: 'Login page', labels: ['fe', 'bug'], milestone: 'E10: Accounts' }
const setMr = (t, mr, tracker) => {
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
  writeFileSync(join(process.env.ARDHAN_HOME, 'projects', `${basename(t.dir)}.json`), JSON.stringify({ mr, tracker }))
}
const MR = { title: '{area} · {tag} · {sentence} (#{iid})', labels: ['be', 'fe'], reviewer: 'rev', assignee: 'dev' }
const arg = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []))

test('the draft carries the project title, labels and the ticket milestone, and the forge user as assignee; mr.reviewer, mr.assignee and tracker.assignee are not used', async () => {
  const fake = knownForge()
  const t = await setup({ script: edit, fake, run: { ticket: TICKET } })
  setMr(t, MR, { assignee: 'tracker-dev' })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const draft = fake.of('create')[0]
  assert.deepEqual(arg(draft, '--label'), ['fe']) // the ticket's own, among mr.labels
  assert.deepEqual([arg(draft, '--reviewer'), arg(draft, '--assignee'), arg(draft, '--milestone')], [[], ['ann'], ['E10: Accounts']])
  assert.match(arg(draft, '--title')[0], /^FE · E10 · set a to 2 \(#12\)$/)
  assert.match(arg(draft, '--description')[0], /\nCloses g\/p#12/)
})

test('a run whose draft never opened: ship creates the draft with the title, labels, milestone and the forge user as assignee, then adds the chosen reviewer and marks it ready', async () => {
  let up = false
  const fake = knownForge({ base: (argv) => (argv.includes('create') && !up ? { code: 1, stderr: 'down' } : { code: 0, stdout: `${MR_URL}\n` }) })
  const t = await setup({ script: edit, fake, run: { ticket: TICKET } })
  setMr(t, MR, { assignee: 'tracker-dev' })
  await t.engine.execute(t.id, {})
  up = true
  const pre = await t.engine.shipPreview(t.id)
  assert.match(pre.title, /^FE · E10 · /)
  assert.deepEqual([pre.reviewer, pre.reviewerFrom], ['rev', 'config'])
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' })
  const made = fake.of('create').at(-1)
  assert.ok(made.includes('--draft'))
  assert.deepEqual([arg(made, '--label'), arg(made, '--reviewer'), arg(made, '--assignee'), arg(made, '--milestone'), arg(made, '--title')], [['fe'], [], ['ann'], ['E10: Accounts'], [pre.title]])
  assert.deepEqual(fake.calls.slice(-2), [['glab', 'mr', 'update', t.get().worktree.branch, '--reviewer', '+rev'], ['glab', 'mr', 'update', t.get().worktree.branch, '--ready']])
})

test('no ticket labels match: the first of mr.labels; no mr block and no known user: no fields at all', async () => {
  const t = await setup({ script: edit, fake: knownForge(), run: { ticket: { ...TICKET, labels: ['other'], milestone: null } } })
  setMr(t, { labels: ['be', 'fe'] }, { assignee: 'tracker-dev' })
  await t.engine.execute(t.id, {})
  const draft = t.fake.of('create')[0]
  assert.deepEqual([arg(draft, '--label'), arg(draft, '--assignee'), arg(draft, '--reviewer'), arg(draft, '--milestone')], [['be'], ['ann'], [], []])
  const plain = await setup({ script: edit })
  await plain.engine.execute(plain.id, {})
  const argv = plain.fake.of('create')[0]
  assert.ok(!argv.some((a) => ['--label', '--reviewer', '--assignee', '--milestone'].includes(a)))
})

test('a host that refuses a field: the MR is still opened without the optional fields, and the log names them', async () => {
  const fake = knownForge({ base: (argv) => (argv.includes('create') && argv.includes('--assignee') ? { code: 1, stderr: 'user not found: ann' } : { code: 0, stdout: `${MR_URL}\n` }) })
  const t = await setup({ script: edit, fake, run: { ticket: TICKET } })
  setMr(t, MR)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.mr.url, MR_URL)
  const creates = fake.of('create')
  assert.equal(creates.length, 2)
  // only the field the host refused is given up: the labels and the milestone stay
  assert.ok(!creates[1].includes('--assignee') && creates[1].includes('--label') && creates[1].includes('--milestone'))
  assert.match(out.notes.map((n) => n.text).join('\n'), /MR opened without assignee: the host refused/)
})

test('linked runs: each MR body names the other\'s MR once it has one, and the first MR is brought up to date', async () => {
  let n = 0
  const fake = forgeRunner((argv) => ({ code: 0, stdout: argv.includes('create') ? `https://gitlab.example.com/g/p/-/merge_requests/${++n}\n` : '' }))
  const a = await setup({ script: edit, fake })
  const b = a.store.save({ ...newRun(a.store, { sessionId: 's', repo: a.dir, goal: 'set a to 2' }), linked: [a.id] })
  a.store.update(a.id, (x) => { x.linked = [b.id] })
  await a.engine.execute(a.id, {})
  const first = 'https://gitlab.example.com/g/p/-/merge_requests/1'
  const second = 'https://gitlab.example.com/g/p/-/merge_requests/2'
  const bodyOf = (argv) => arg(argv, '--description')[0]
  assert.ok(!/Related:/.test(bodyOf(fake.of('create')[0])), 'no related MR yet')
  await a.engine.execute(b.id, {})
  const bCreate = fake.of('create')[1]
  assert.ok(bodyOf(bCreate).includes(`Related: ${first}`))
  const last = fake.of('update').filter((u) => u.includes(a.get().worktree.branch)).at(-1)
  assert.ok(bodyOf(last).includes(`Related: ${second}`), 'the first run\'s MR body got the link')
  assert.ok(!bodyOf(last).includes('## Status'))
  assert.ok(!bodyOf(last).includes('## Tests') && !bodyOf(last).includes('## Real test proof'), 'a READY run keeps the draft until ship')
})

test('linked runs: a linked MR that opens after the preview refuses the older ship; a fresh preview shows the link and ships it', async () => {
  let n = 0
  let up = false
  const fake = forgeRunner((argv) => (argv.includes('create') && !up ? { code: 1, stderr: 'down' } : { code: 0, stdout: argv.includes('create') ? `https://gitlab.example.com/g/p/-/merge_requests/${++n}\n` : '' }))
  const a = await setup({ script: edit, fake })
  const b = a.store.save({ ...newRun(a.store, { sessionId: 's', repo: a.dir, goal: 'set a to 2' }), linked: [a.id] })
  a.store.update(a.id, (x) => { x.linked = [b.id] })
  await a.engine.execute(a.id, {})
  await a.engine.execute(b.id, {})
  up = true
  assert.equal(n, 0) // the drafts failed: no MR yet
  const bodyOf = (argv) => arg(argv, '--description')[0]
  const preA = await a.engine.shipPreview(a.id)
  const preB = await a.engine.shipPreview(b.id) // both previews before either MR exists
  assert.ok(!/Related:/.test(preA.body) && !/Related:/.test(preB.body))
  await a.engine.ship(a.id, { head: preA.head, preview: preA.id, quote: 'ship it' }, { reviewer: 'rev' })
  const one = 'https://gitlab.example.com/g/p/-/merge_requests/1'
  const two = 'https://gitlab.example.com/g/p/-/merge_requests/2'
  assert.ok(!/Related:/.test(bodyOf(fake.of('create').at(-1))))
  const callsBefore = fake.calls.length
  // a's MR opened after b's preview: b's text would differ from what the user saw, so nothing is written
  await assert.rejects(a.engine.ship(b.id, { head: preB.head, preview: preB.id, quote: 'ship it' }, { reviewer: 'rev' }), /no longer the one the preview showed.*linked MR opened/)
  assert.equal(fake.calls.length, callsBefore, 'no forge call, no push')
  const preB2 = await a.engine.shipPreview(b.id)
  assert.ok(preB2.body.includes(`Related: ${one}`))
  assert.notEqual(preB2.id, preB.id)
  await a.engine.ship(b.id, { head: preB2.head, preview: preB2.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(bodyOf(fake.of('create').at(-1)), preB2.body, 'the body written is the body previewed')
  const lastA = fake.of('update').filter((u) => u.includes(a.get().worktree.branch)).at(-1)
  assert.ok(bodyOf(lastA).includes(`Related: ${two}`))
  assert.ok(!bodyOf(lastA).includes('## Status'))
})

test('the push preview and the final MR body count from the merge base with origin/<target>, not from where the run started', async () => {
  // while the implementer works, main gets a commit and is merged into the run branch
  const script = async (role, req) => {
    if (role !== 'implementer') return clear
    const t = await tp
    write(t.dir, 'main-only.js', 'export const m = 1\n')
    await commit(t.dir, 'feat: main moved on')
    await git(real, t.dir, ['push', '-q', 'origin', 'main'])
    write(req.cwd, 'app.js', 'export const a = 2\n')
    await git(real, req.cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '-m', 'Merge main', 'main'])
    return {}
  }
  const tp = setup({ script })
  const t = await tp
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const pre = await t.engine.shipPreview(t.id)
  assert.match(pre.stat, /app\.js/)
  assert.doesNotMatch(pre.stat, /main-only/)
  assert.doesNotMatch(pre.commits, /main moved on/)
  assert.match(pre.body, /1 file,/) // the body summarises per folder: app.js only
  // no checkpoint wrote the full body: that is ship's
  assert.ok(!t.fake.of('update').some((a) => /## What changed/.test(a[a.indexOf('--description') + 1] ?? '')))
  // the review and baseline still start at worktree.baseCommit
  assert.match((await git(real, out.worktree.path, ['diff', '--stat', out.worktree.baseCommit, 'HEAD'])).stdout, /main-only/)

  // origin unreachable: the cached origin/main, and with that gone too, worktree.baseCommit
  const run = t.get()
  await git(real, t.dir, ['remote', 'set-url', 'origin', join(tmpdir(), 'ardhan-no-such-origin')])
  assert.equal(await t.engine.diffBase(run), await rev(t.dir, 'origin/main'))
  await git(real, t.dir, ['update-ref', '-d', 'refs/remotes/origin/main'])
  assert.equal(await t.engine.diffBase(run), run.worktree.baseCommit)
})

test('design images a goal names reach the planner, implementer and reviewer briefs as absolute view-only paths; no images, no change', async () => {
  const GOAL = 'set a to 2, see design/home.png and the folder mocks/ and nothing.png, ./gone.jpg'
  const seen = {}
  const script = async (role, req) => {
    seen[role] = req.prompt[0].text
    if (role === 'planner') return { text: '# Set a\n## Goal\nset a\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n## Approach\n- edit\n' }
    return edit(role, req)
  }
  const t = await setup({ script, run: { goal: GOAL } })
  write(t.dir, 'design/home.png', 'x'); write(t.dir, 'mocks/a.PNG', 'x'); write(t.dir, 'mocks/b.jpeg', 'x'); write(t.dir, 'mocks/notes.txt', 'x'); write(t.dir, 'mocks/deep/c.png', 'x')
  const abs = ['design/home.png', 'mocks/a.PNG', 'mocks/b.jpeg'].map((p) => join(t.dir, p))
  await t.engine.plan(t.id, null, undefined)
  assert.equal((await t.engine.execute(t.id, {})).stage, 'ready')
  for (const role of ['planner', 'implementer', 'reviewer']) {
    assert.match(seen[role], /image-viewing tool/, role)
    for (const p of abs) assert.ok(seen[role].includes(`- ${p}`), `${role} ${p}`)
    assert.deepEqual(seen[role].split('\n').filter((l) => l.startsWith('- /')), abs.map((p) => `- ${p}`), role) // exactly the three, nothing else
    assert.match(seen[role], /View them only/, role)
  }
  assert.match(seen.planner, /Risks bullet "Design images not viewed: <paths>"/)
  assert.doesNotMatch(seen.implementer, /Design images not viewed/)

  // no image named: no block in any brief
  const u = await setup({ script: async (role, req) => { seen[`u-${role}`] = req.prompt[0].text; return edit(role, req) }, run: { goal: 'set a to 2 in src/' } })
  await u.engine.execute(u.id, {})
  for (const role of ['implementer', 'reviewer']) assert.doesNotMatch(seen[`u-${role}`], /design images|image-viewing/i, role)
})

test('designImages: at most 20, top level only, existing files only', async () => {
  const t = await setup({ run: { goal: 'use shots/ and ~/no-such-dir/x.png' } })
  for (let i = 0; i < 25; i++) write(t.dir, `shots/s${String(i).padStart(2, '0')}.png`, 'x')
  const got = t.engine.designImages(t.get())
  assert.equal(got.length, 20)
  assert.deepEqual(got, [...got].sort())
  assert.ok(got.every((p) => p.startsWith(join(t.dir, 'shots/'))))
})

test('designImages: a bare folder name and a quoted file name with spaces are found', async () => {
  const t = await setup({ run: { goal: `use the design folder and "mocks/home screen.png" or 'mocks/b c.jpg'. also the missing folder` } })
  write(t.dir, 'design/a.png', 'x'); write(t.dir, 'design/notes.txt', 'x'); write(t.dir, 'mocks/home screen.png', 'x'); write(t.dir, 'mocks/b c.jpg', 'x')
  assert.deepEqual(t.engine.designImages(t.get()).sort(), ['design/a.png', 'mocks/b c.jpg', 'mocks/home screen.png'].map((p) => join(t.dir, p)))
})

// ---------------------------------------------------------------- ship assigns the user to an MR that has no assignee

/** A host that keeps the MR body and answers `mr view` / `pr view` with `assignees` (logins); `viewFails`, `addFails` break one call. */
function assigneeHost({ forge = 'gitlab', assignees = [], viewFails = false, addFails = false } = {}) {
  const host = { body: '', assignees }
  const url = forge === 'github' ? 'https://github.com/o/r/pull/7' : MR_URL
  host.fake = knownForge({ forge, base: (argv) => {
    if (argv.includes('view')) {
      if (viewFails) return { code: 1, stderr: 'boom' }
      return { code: 0, stdout: JSON.stringify(forge === 'github' ? { url, body: host.body, assignees: host.assignees.map((login) => ({ login })) } : { web_url: url, description: host.body, assignees: host.assignees.map((username) => ({ username })) }) }
    }
    const i = argv.indexOf('--description')
    if (i > 0 || argv.includes('--body')) host.body = argv[i > 0 ? i + 1 : argv.indexOf('--body') + 1]
    if (addFails && (argv.includes('--assignee') || argv.includes('--add-assignee')) && argv.some((a) => /^(update|edit)$/.test(a))) return { code: 1, stderr: 'no such user' }
    return { code: 0, stdout: `${url}\n` }
  } })
  host.opts = forge === 'github' ? { remoteUrl: 'https://github.com/o/r.git' } : {}
  host.adds = () => host.fake.calls.filter((a) => /^(update|edit)$/.test(a[2]) && (a.includes('--assignee') || a.includes('--add-assignee')))
  return host
}

async function shipWith(host, over = {}) {
  const t = await setup({ script: edit, fake: host.fake, ...host.opts, ...over })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  return { t, out }
}
const shipIt = async (t) => { const pre = await t.engine.shipPreview(t.id); return t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' }) }

test('ship adds the user to an existing MR that has no assignee, before it is marked ready (GitLab)', async () => {
  const host = assigneeHost()
  const { t, out } = await shipWith(host)
  const done = await shipIt(t)
  assert.equal(done.stage, 'done')
  assert.deepEqual(host.adds(), [['glab', 'mr', 'update', out.worktree.branch, '--assignee', '+ann']])
  const calls = host.fake.calls
  assert.ok(calls.indexOf(host.adds()[0]) < calls.findIndex((a) => a.includes('--ready')), 'assigned before ready')
  assert.ok(calls.indexOf(host.adds()[0]) > calls.findIndex((a) => a.includes('+rev')), 'assigned after the reviewer')
})

test('ship adds the user to an existing PR that has no assignee (GitHub)', async () => {
  const host = assigneeHost({ forge: 'github' })
  const { t, out } = await shipWith(host)
  assert.equal((await shipIt(t)).stage, 'done')
  assert.deepEqual(host.adds(), [['gh', 'pr', 'edit', out.worktree.branch, '--add-assignee', 'ann']])
})

test('ship leaves an MR that already has an assignee alone', async () => {
  for (const forge of ['gitlab', 'github']) {
    const host = assigneeHost({ forge, assignees: ['bob'] })
    const { t } = await shipWith(host)
    assert.equal((await shipIt(t)).stage, 'done', forge)
    assert.deepEqual(host.adds(), [], forge)
  }
})

test('an MR that ship itself creates is already assigned: no read and no assignee call', async () => {
  let up = false
  const host = assigneeHost()
  const base = host.fake.base
  host.fake.base = (argv) => (argv.includes('create') && !up ? { code: 1, stderr: 'down' } : base(argv))
  const { t } = await shipWith(host)
  up = true
  const pre = await t.engine.shipPreview(t.id)
  assert.equal(pre.mrUrl, null)
  host.fake.calls.length = 0 // only what ship itself calls
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(done.stage, 'done')
  assert.equal(host.fake.of('create').length, 1)
  assert.deepEqual(host.adds(), [])
  assert.deepEqual(host.fake.calls.filter((a) => a.includes('view')), [], 'no MR read after the create')
})

test('an adopted MR with no assignee gets the user, addressed by its number', async () => {
  const host = assigneeHost()
  const { t } = await shipWith(host)
  t.store.update(t.id, (x) => { x.mr.adopted = { iid: 7 } })
  assert.equal((await shipIt(t)).stage, 'done')
  assert.deepEqual(host.adds(), [['glab', 'mr', 'update', '7', '--assignee', '+ann']])
})

test('a failed MR read logs one note and ship still ends done, with no assignee call', async () => {
  const host = assigneeHost({ viewFails: true })
  const { t } = await shipWith(host)
  const done = await shipIt(t)
  assert.equal(done.stage, 'done')
  assert.deepEqual(host.adds(), [])
  assert.equal(done.notes.filter((n) => /assignee/i.test(n.text) && /boom/.test(n.text)).length, 1)
})

test('a failed assignee add logs one note and ship still ends done', async () => {
  const host = assigneeHost({ addFails: true })
  const { t } = await shipWith(host)
  const done = await shipIt(t)
  assert.equal(done.stage, 'done')
  assert.equal(host.adds().length, 1)
  assert.equal(done.notes.filter((n) => /assign/i.test(n.text) && /no such user/.test(n.text)).length, 1)
  assert.ok(host.fake.calls.some((a) => a.includes('--ready')), 'still marked ready')
})

test('a forge that does not say who the user is: no assignee call, one note, ship done', async () => {
  const host = assigneeHost()
  const fake = knownForge({ user: null, base: host.fake.base })
  const { t } = await shipWith({ ...host, fake })
  const done = await shipIt(t)
  assert.equal(done.stage, 'done')
  assert.deepEqual(fake.calls.filter((a) => a.includes('--assignee')), [])
  assert.equal(done.notes.filter((n) => /without an assignee|assignee/i.test(n.text)).length, 1)
})

for (const repaired of [true, false]) {
  test(`a secret in the run's commits never reaches origin, ${repaired ? 'after a repair removed it from HEAD' : 'also at the blocked checkpoint'}`, async () => {
    const key = 'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc'
    let writes = 0
    const script = async (role, req) => {
      if (!['implementer', 'repairer', 'debugger'].includes(role)) return clear
      if (!writes++) write(req.cwd, 'app.js', `export const a = 2\nconst k = '${key}'\n`)
      else if (repaired) write(req.cwd, 'app.js', 'export const a = 2\nconst k = process.env.KEY\n')
      return {}
    }
    const t = await setup({ script })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, repaired ? 'ready' : 'blocked', JSON.stringify([out.blocked, out.history?.map((h) => h.texts), out.notes.map((n) => n.text)]))
    const onOrigin = (await git(real, t.bare, ['log', '--all', '-p'])).stdout
    assert.equal(onOrigin.includes('4eC39'), false)
    assert.ok(out.notes.some((n) => /failed: not pushed: \d+ secret/.test(n.text)), JSON.stringify(out.notes))
    assert.equal(JSON.stringify(out.notes).includes('4eC39'), false)
  })
}
