// Run state from the forge: settleWaitingRuns (a waiting run whose MR was merged or closed is done) and shipPreview / ship on a
// done run whose MR is still open. Origin is a real bare repo on disk; the forge (glab) is a fake runner.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { takeLock, releaseLock, lockPath } from '../src/lock.js'
import { resolveRoles } from '../src/models.js'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const REMOTE_URL = 'https://gitlab.example.com/g/p.git'
const clear = { structured: { ready: true, summary: 'looks right', criteria: [], findings: [] } }

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-rs-'))
  await git(real, dir, ['init', '-q', '-b', 'main'])
  await git(real, dir, ['config', 'user.email', 't@t'])
  await git(real, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 3, lessons: false }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(real, dir, ['add', '-A'])
  await git(real, dir, ['commit', '-q', '-m', 'init'])
  const bare = mkdtempSync(join(tmpdir(), 'ardhan-origin-'))
  await git(real, bare, ['init', '-q', '--bare', '-b', 'main'])
  await git(real, dir, ['remote', 'add', 'origin', bare])
  await git(real, dir, ['push', '-q', 'origin', 'main'])
  return dir
}

/** A fake forge: `forge.state` is what the MR read answers ('opened' | 'merged' | 'closed' | 'fail'); every other glab call succeeds. */
function forgeRunner() {
  const f = { state: 'opened', calls: [], reads: [] }
  f.run = (argv, opts) => {
    if (argv[0] !== 'glab' && argv[0] !== 'gh') return real(argv, opts)
    f.calls.push(argv)
    if (argv[1] === 'api') {
      f.reads.push({ timeoutMs: opts?.timeoutMs, onRead: f.onRead?.() })
      if (f.state === 'fail') return Promise.resolve({ code: 1, stdout: '', stderr: 'glab: 502 bad gateway' })
      return Promise.resolve({ code: 0, stderr: '', stdout: JSON.stringify({ iid: 7, title: 't', state: f.state, web_url: MR_URL, source_branch: 'b', target_branch: 'main' }) })
    }
    return Promise.resolve({ code: 0, stderr: '', stdout: `${MR_URL}\n` })
  }
  f.readsOf = () => f.calls.filter((a) => a[1] === 'api').length
  return f
}

const edit = async (role, req) => {
  if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
  return clear
}

/** A run executed to READY, with its draft MR recorded. */
async function readyRun() {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const fake = forgeRunner()
  const store = new Store()
  const subagents = { async startActivation(spec) {
    const answer = await edit(spec.label.replace('ardhan ', ''), spec.request)
    return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], structured: answer.structured }), dispose: async () => {} }
  } }
  const engine = new Engine({ run: fake.run, store, subagents, roles: () => resolveRoles(catalog), remoteUrl: REMOTE_URL, notify: () => {} })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.mr.url, MR_URL)
  return { repo, store, engine, fake, id: r.id, get: () => store.get(r.id) }
}

test('settleWaitingRuns: a merged or closed MR makes a READY run done and records the state; opened and a failed read change nothing', async () => {
  for (const [state, stage] of [['merged', 'done'], ['closed', 'done'], ['opened', 'ready'], ['fail', 'ready']]) {
    const t = await readyRun()
    t.fake.state = state
    await t.engine.settleWaitingRuns({ repo: t.repo })
    const r = t.get()
    assert.equal(r.stage, stage, state)
    assert.equal(r.mrClosed?.state, stage === 'done' ? state : undefined, state)
    assert.ok(r.mrSeenAt > 0, state)
  }
})

test('settleWaitingRuns: a ship-stage run settles too; a running run, another repo and a read in the last 5 minutes are skipped', async () => {
  const t = await readyRun()
  t.fake.state = 'merged'
  t.store.update(t.id, (x) => { x.stage = 'ship' })
  const reads = t.fake.readsOf()
  t.engine.active.set(t.id, new AbortController()) // running in this process
  await t.engine.settleWaitingRuns({ repo: t.repo })
  t.engine.active.delete(t.id)
  await t.engine.settleWaitingRuns({ repo: '/some/other/repo' })
  assert.equal(t.fake.readsOf(), reads)
  assert.equal(t.get().stage, 'ship')
  t.store.update(t.id, (x) => { x.mrSeenAt = Date.now() - 60_000 })
  await t.engine.settleWaitingRuns({})
  assert.equal(t.fake.readsOf(), reads) // read a minute ago: not read again
  t.store.update(t.id, (x) => { x.mrSeenAt = Date.now() - 301_000 })
  await t.engine.settleWaitingRuns({})
  assert.equal(t.get().stage, 'done')
})

test('settleWaitingRuns: mrSeenAt is stamped before the read and the read is cut at 10 s, so a hanging forge cannot re-hang every poll', async () => {
  const t = await readyRun()
  t.fake.state = 'merged'
  t.fake.onRead = () => t.get().mrSeenAt // what the run holds at the moment the forge is asked
  const before = Date.now()
  await t.engine.settleWaitingRuns({})
  const read = t.fake.reads.at(-1)
  assert.ok(read.onRead >= before, 'stamp written before the read')
  assert.equal(read.timeoutMs, 10_000)
})

test('settleWaitingRuns: a waiting run behind 200 newer finished runs still settles', async () => {
  const t = await readyRun()
  t.fake.state = 'merged'
  for (let i = 0; i < 200; i++) {
    const n = t.store.save(newRun(t.store, { sessionId: 's', repo: t.repo, goal: `g${i}` }))
    t.store.update(n.id, (x) => { x.stage = 'done'; x.createdAt = Date.now() + 10_000 + i })
  }
  await t.engine.settleWaitingRuns({ repo: t.repo })
  assert.equal(t.get().stage, 'done')
  assert.equal(t.get().mrClosed?.state, 'merged')
})

test('settleWaitingRuns: a run resumed while the forge was read keeps its new state, also behind 200 newer finished runs', async () => {
  const resumes = {
    'a new stage': (t) => t.store.update(t.id, (x) => { x.stage = 'repair' }),
    'a live executor': (t) => t.store.update(t.id, (x) => { x.executor = { pid: process.pid } }),
  }
  for (const [name, resume] of Object.entries(resumes)) {
    const t = await readyRun()
    t.fake.state = 'merged'
    for (let i = 0; i < 201; i++) {
      const n = t.store.save(newRun(t.store, { sessionId: 's', repo: t.repo, goal: `g${i}` }))
      t.store.update(n.id, (x) => { x.stage = 'done'; x.createdAt = Date.now() + 10_000 + i })
    }
    t.fake.reads.length = 0 // the draft's own forge reads (the user) are not the settle read
    t.fake.onRead = () => resume(t) // the run is resumed during the read
    await t.engine.settleWaitingRuns({ repo: t.repo })
    assert.equal(t.fake.reads.length, 1, name) // only the waiting run was read
    assert.equal(t.fake.reads[0].timeoutMs, 10_000, name)
    assert.equal(t.get().mrClosed, undefined, name)
    assert.equal(t.get().stage, name === 'a new stage' ? 'repair' : 'ready', name)
  }
})

/** A follow-up run of `t`'s run: `continues` it, with or without a worktree of its own. */
function followUp(t, over = {}) {
  const n = t.store.save(newRun(t.store, { sessionId: 's', repo: t.repo, goal: 'phase 2' }))
  t.store.update(n.id, (x) => { x.continues = t.id; x.stage = 'implement'; Object.assign(x, over) })
  return n.id
}

test('settleWaitingRuns: a READY or ship run that a follow-up with a worktree continues is done, superseded, with no forge read', async () => {
  for (const stage of ['ready', 'ship']) {
    const t = await readyRun()
    t.store.update(t.id, (x) => { x.stage = stage })
    const next = followUp(t, { worktree: { path: '/p', branch: 'b' } })
    const reads = t.fake.readsOf()
    const logs = t.get().notes.length
    await t.engine.settleWaitingRuns({ repo: t.repo })
    assert.equal(t.get().stage, 'done', stage)
    assert.equal(t.get().supersededBy, next, stage)
    assert.equal(t.get().mrSeenAt, undefined, stage) // not the forge throttle
    assert.equal(t.fake.readsOf(), reads, stage)
    assert.equal(t.store.get(next).stage, 'implement', stage) // the follow-up is untouched
    assert.equal(t.get().notes.length - logs, 1, stage)
  }
})

test('settleWaitingRuns: not superseded when the follow-up has no worktree, the earlier run is running, or the repo differs', async () => {
  const t = await readyRun()
  const next = followUp(t)
  await t.engine.settleWaitingRuns({ repo: t.repo })
  assert.equal(t.get().stage, 'ready') // no worktree yet: the earlier run keeps the branch and MR
  assert.equal(t.get().supersededBy, undefined)
  t.store.update(next, (x) => { x.worktree = { path: '/p', branch: 'b' } })
  t.engine.active.set(t.id, new AbortController()) // running in this process
  await t.engine.settleWaitingRuns({ repo: t.repo })
  t.engine.active.delete(t.id)
  assert.equal(t.get().stage, 'ready')
  await t.engine.settleWaitingRuns({ repo: '/some/other/repo' })
  assert.equal(t.get().stage, 'ready')
  t.store.update(t.id, (x) => { x.executor = { pid: process.pid } }) // a live executor of another process
  await t.engine.settleWaitingRuns({})
  assert.equal(t.get().stage, 'ready')
})

test('settleWaitingRuns: a resume between the scan and the write keeps its run (the run lock, and a fresh read of the run)', async () => {
  // a) the resume holds the run's lock
  let t = await readyRun()
  followUp(t, { worktree: { path: '/p', branch: 'b' } })
  const lock = takeLock(t.id)
  try { await t.engine.settleWaitingRuns({}) } finally { releaseLock(lock) }
  assert.equal(t.get().stage, 'ready')
  assert.equal(t.get().supersededBy, undefined)
  await t.engine.settleWaitingRuns({}) // the lock is let go: now it settles
  assert.equal(t.get().stage, 'done')
  assert.equal(existsSync(lockPath(t.id)), false)
  // b) the scan read READY, then the resume recorded its executor: the stale list must not close it
  for (const resumed of [(x) => { x.executor = { pid: process.pid } }, (x) => { x.stage = 'repair' }]) {
    t = await readyRun()
    followUp(t, { worktree: { path: '/p', branch: 'b' } })
    const stale = t.store.list(Infinity)
    t.store.update(t.id, resumed)
    const list = t.store.list.bind(t.store)
    let calls = 0
    t.store.list = (n) => (calls++ === 0 ? stale : list(n)) // only the scan sees the old records
    await t.engine.settleWaitingRuns({})
    assert.notEqual(t.get().stage, 'done')
    assert.equal(t.get().supersededBy, undefined)
    assert.equal(existsSync(lockPath(t.id)), false)
  }
})

test('settleWaitingRuns: a removed follow-up worktree does not own the branch, so the earlier run that took it back is left alone', async () => {
  const t = await readyRun()
  followUp(t, { worktree: { path: '/p', branch: 'b', removed: true }, stage: 'cancelled' }) // stopped and cleaned
  await t.engine.settleWaitingRuns({})
  assert.equal(t.get().stage, 'ready') // the earlier run resumed on the moved branch and is READY again
  assert.equal(t.get().supersededBy, undefined)
})

test('settleWaitingRuns: a done or repair run is not superseded again', async () => {
  const t = await readyRun()
  followUp(t, { worktree: { path: '/p', branch: 'b' } })
  t.store.update(t.id, (x) => { x.stage = 'repair' })
  await t.engine.settleWaitingRuns({})
  assert.equal(t.get().stage, 'repair')
  assert.equal(t.get().supersededBy, undefined)
})

test('mrState: no MR → null; the iid comes from the saved url, or from an adopted MR', async () => {
  const t = await readyRun()
  assert.equal(await t.engine.mrState({ ...t.get(), mr: undefined }), null)
  assert.equal(await t.engine.mrState(t.get()), 'opened')
  assert.deepEqual(t.fake.calls.at(-1).slice(0, 3), ['glab', 'api', 'projects/:id/merge_requests/7'])
  await t.engine.mrState({ ...t.get(), mr: { forge: 'gitlab', url: 'x', adopted: { iid: 9 } } })
  assert.equal(t.fake.calls.at(-1)[2], 'projects/:id/merge_requests/9')
  t.fake.state = 'fail'
  assert.equal(await t.engine.mrState(t.get()), null)
})

test('a done run whose MR is open: shipPreview re-creates a removed worktree, ship marks it ready and ends done again', async () => {
  const t = await readyRun()
  const first = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: first.head, preview: first.id, quote: 'ship it' }, { reviewer: 'rev' })
  assert.equal(t.get().stage, 'done')
  assert.equal(t.get().worktree.removed, undefined) // ship keeps the main worktree while the MR is open
  assert.ok(existsSync(t.get().worktree.path))
  assert.equal(await t.engine.removeWorktree(t.id), true) // a hand removal; shipPreview makes it again
  assert.equal(t.get().worktree.removed, true)
  const readyCalls = t.fake.calls.filter((a) => a.includes('--ready')).length

  const pre = await t.engine.shipPreview(t.id)
  assert.equal(t.get().stage, 'ship')
  assert.ok(existsSync(t.get().worktree.path))
  assert.equal(pre.head, first.head)
  const done = await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it again' }, { reviewer: 'rev' })
  assert.equal(done.stage, 'done')
  assert.equal(t.fake.calls.filter((a) => a.includes('--ready')).length, readyCalls + 1)
})

test('a done run: preview refused when the MR is merged, closed or unreadable', async () => {
  const t = await readyRun()
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  for (const [state, text] of [['merged', /MR is merged, not open/], ['closed', /MR is closed, not open/], ['fail', /MR is not readable, not open/]]) {
    t.fake.state = state
    await assert.rejects(t.engine.shipPreview(t.id), text)
    assert.equal(t.get().stage, 'done')
  }
})

test('a done run with an open MR whose branch moved: the preview refuses with the resume hint', async () => {
  const t = await readyRun()
  const pre = await t.engine.shipPreview(t.id)
  await t.engine.ship(t.id, { head: pre.head, preview: pre.id, quote: 'ship it' }, { reviewer: 'rev' })
  const wt = await t.engine.worktree(t.id) // the worktree is made again
  writeFileSync(join(wt.path, 'more.js'), 'export const m = 1\n')
  await git(real, wt.path, ['add', '-A'])
  await git(real, wt.path, ['commit', '-q', '-m', 'feat: more'])
  await assert.rejects(t.engine.shipPreview(t.id), new RegExp(`commits were added after the run was verified; run ardhan resume ${t.id}`))
  assert.equal(t.get().stage, 'done')
})

test('checkProofs: the engine checks file, sha256 and commits after the head, so the read-only reviewer needs no sha256sum', async () => {
  const t = await readyRun()
  const wt = t.get().worktree.path
  const file = join(mkdtempSync(join(tmpdir(), 'ardhan-proof-')), 'e2e.txt')
  writeFileSync(file, 'PASS\n')
  const sha256 = createHash('sha256').update('PASS\n').digest('hex')
  const tip = (await git(real, wt, ['rev-parse', 'HEAD'])).stdout.trim()
  const proof = { path: file, sha256, head: tip, note: 'n', at: 1 }
  assert.equal(await t.engine.checkProofs(undefined, wt), undefined)
  const [ok] = await t.engine.checkProofs([proof], wt)
  assert.match(ok.check, /^verified: file exists, sha256 matches; no commit after/)
  writeFileSync(join(wt, 'more.js'), 'x\n')
  await git(real, wt, ['add', '-A']); await git(real, wt, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more'])
  const [moved] = await t.engine.checkProofs([proof], wt)
  assert.match(moved.check, /^verified: .*commits made after the proof's head:\n\w+ more/s)
  const [bad, gone, nohead] = await t.engine.checkProofs([{ ...proof, sha256: 'a'.repeat(64) }, { ...proof, path: `${file}.nope` }, { ...proof, head: 'f'.repeat(40) }], wt)
  assert.match(bad.check, /^NOT verified: the file now has sha256 /)
  assert.match(gone.check, /^NOT verified: cannot read the file \(ENOENT\)/)
  assert.match(nohead.check, /^NOT verified: the head f+ is not in this branch/)
})
