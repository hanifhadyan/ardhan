// The engine prepares the ship preview at READY (shipPreview + shipPreparedAt, the stage stays `ready`), so one yes that names
// the run can ship it. Origin is a real bare repo on disk; the forge (glab) is a fake runner. Nothing touches the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { proofDir } from '../src/proof-report.js'
import { onPrompt, onTool } from '../src/hook.js'
import { endMessage } from '../src/phone.js'
import { waitGone } from './gone.mjs'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const clear = { structured: { ready: true, summary: 'looks right', criteria: [], findings: [] } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-prep-'))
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

/** A READY engine run. `onList(store, id)` runs when the preview reads the changed files and may return a failed result for it. */
async function ready({ onList, stale, learn, wire = true, learnTimeoutMs } = {}) {
  const hooks = { onList, learn } // learn(argv, opts): what `learn update --from-run` answers; none = the real runner
  const learnCalls = []
  const sent = []
  const dir = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const calls = []
  let id
  const runner = (argv, opts) => {
    if (argv[0] === 'glab' || argv[0] === 'gh') {
      calls.push(argv)
      if (argv[1] === 'api' && argv[2] === 'user') return Promise.resolve({ code: 0, stdout: JSON.stringify({ username: 'ann' }), stderr: '' })
      if (argv[1] === 'api') return Promise.resolve({ code: 0, stdout: '[]', stderr: '' })
      return Promise.resolve({ code: 0, stdout: `${MR_URL}\n`, stderr: '' })
    }
    if (argv[0] === 'learn') {
      learnCalls.push({ argv, opts, stage: store.get(id)?.stage })
      return Promise.resolve((hooks.learn ?? (() => ({ code: 0, stdout: '', stderr: '', ms: 0 })))(argv, opts, { engine, id })) // never the real binary: no answer is nothing new
    }
    // the preview lists from..HEAD; the security gate lists base..worktree and must not be hit
    if (argv.includes('--name-only') && argv.includes('-z') && argv.at(-1) === 'HEAD' && hooks.onList) { const r = hooks.onList(store, id); if (r) return Promise.resolve(r) }
    return real(argv, opts)
  }
  const subagents = { async startActivation(spec) {
    const role = spec.label.replace('ardhan ', '')
    if (role === 'implementer') writeFileSync(join(spec.request.cwd, 'app.js'), 'export const a = 2\n')
    return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], structured: role === 'implementer' ? undefined : clear.structured }), dispose: async () => {} }
  } }
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog), remoteUrl: 'https://gitlab.example.com/g/p.git', notify: (r, text) => sent.push(text), ...(wire && { learnExe: () => 'learn', ...(learnTimeoutMs && { learnTimeoutMs }) }) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo: dir, goal: 'set a to 2' }), ...(stale && { shipPreparedAt: stale }) })
  id = r.id
  const out = await engine.execute(id, {})
  return { engine, store, id, calls, out, hooks, learnCalls, sent, get: () => store.get(id) }
}

test('READY stores the preview and shipPreparedAt, and the run stays ready: no ship stage, no forge write', async () => {
  const t = await ready()
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked ?? t.out.notes))
  assert.equal(t.out.outcome, 'READY')
  const r = t.get()
  assert.equal(r.shipPreview.head, r.ready.head)
  assert.match(r.shipPreview.id, /^[0-9a-f]{32}$/)
  assert.ok(r.shipPreparedAt >= r.ready.at, 'prepared after READY was reached')
  assert.equal(r.shipPreview.reviewer, undefined) // the forge listed no merged MRs: no reviewer found, none chosen
  assert.deepEqual(t.calls.filter((a) => a.includes('create') || a.includes('--ready') || a.includes('--reviewer')), t.calls.filter((a) => a.includes('create')), 'only the draft MR is created')
})

test('READY when the preview cannot be made: logged, stage and outcome unchanged, no prepared time', async () => {
  const t = await ready({ onList: () => ({ code: 128, stdout: '', stderr: 'fatal: bad object', ms: 0 }), stale: 1 }) // 1: a time left from an earlier round
  assert.equal(t.out.stage, 'ready')
  assert.equal(t.out.outcome, 'READY')
  const r = t.get()
  assert.equal(r.shipPreview, undefined)
  assert.equal(r.shipPreparedAt, undefined, 'a time from an earlier round does not outlive a failed preparation')
  assert.ok(r.notes.some((n) => /^ship preview not prepared: .*changed files cannot be listed.*fatal: bad object/.test(n.text)), JSON.stringify(r.notes))
})

test('every later write sets shipPreparedAt again: ship-preview moves the stage to ship, prepare keeps it', async () => {
  const t = await ready()
  const first = t.get().shipPreparedAt
  await sleep(5)
  await t.engine.shipPreview(t.id)
  const second = t.get().shipPreparedAt
  assert.equal(t.get().stage, 'ship')
  assert.ok(second > first)
  mkdirSync(proofDir(t.id), { recursive: true })
  writeFileSync(join(proofDir(t.id), 'mr-section.md'), '## Real test proof\n\nall 3 cases pass\n')
  await sleep(5)
  await t.engine.shipPreview(t.id, { prepare: true }) // what proof-report does
  assert.equal(t.get().stage, 'ship', 'prepare does not move the stage')
  assert.ok(t.get().shipPreparedAt > second)
  assert.match(t.get().shipPreview.proof, /all 3 cases pass/)
})

test('a preview made again keeps the reviewer the user named (reviewer or none)', async () => {
  const t = await ready()
  await t.engine.shipPreview(t.id, { reviewer: 'zed' })
  await t.engine.shipPreview(t.id, { prepare: true })
  assert.deepEqual([t.get().shipPreview.reviewer, t.get().shipPreview.reviewerFrom], ['zed', 'asked'])
  await t.engine.shipPreview(t.id, { noReviewer: true })
  await t.engine.shipPreview(t.id, { prepare: true })
  assert.deepEqual([t.get().shipPreview.noReviewer, t.get().shipPreview.reviewerFrom], [true, 'asked'])

})

test('a resume that lands while the preview is being built: the late preview is dropped', async () => {
  const t = await ready()
  const before = t.get()
  t.hooks.onList = (store, id) => { store.update(id, (x) => { x.stage = 'implement'; delete x.shipPreview; delete x.shipPreparedAt }) } // what a resume does
  await t.engine.shipPreview(t.id, { prepare: true })
  assert.equal(t.get().stage, 'implement')
  assert.equal(t.get().shipPreview, undefined)
  assert.equal(t.get().shipPreparedAt, undefined)
  assert.ok(before.shipPreview, 'READY had made one')
  // the same read with a new head: a preview for the old head is not stored on it either
  t.store.update(t.id, (x) => { x.stage = 'ready' })
  t.hooks.onList = (store, id) => { store.update(id, (x) => { x.ready = { head: 'f'.repeat(40), at: Date.now() } }) }
  await t.engine.shipPreview(t.id, { prepare: true })
  assert.equal(t.get().shipPreview, undefined)
})

test('an explicit ship-preview written while the prepared one is being built is not replaced by it', async () => {
  const t = await ready()
  t.hooks.onList = (store, id) => { // what a ship-preview of another session writes in the meantime
    store.update(id, (x) => { x.stage = 'ship'; x.shipPreparedAt = Date.now() + 1; x.shipPreview = { ...x.shipPreview, id: 'e'.repeat(32), reviewer: 'zed' } })
  }
  await t.engine.shipPreview(t.id, { prepare: true })
  assert.equal(t.get().shipPreview.id, 'e'.repeat(32))
  assert.equal(t.get().shipPreview.reviewer, 'zed')
})

test('prepare refuses a run that is not waiting, and a review run', async () => {
  const t = await ready()
  t.store.update(t.id, (x) => { x.stage = 'blocked' })
  await assert.rejects(t.engine.shipPreview(t.id, { prepare: true }), /run is blocked, not READY/)
  t.store.update(t.id, (x) => { x.stage = 'ready'; x.kind = 'review' })
  await assert.rejects(t.engine.shipPreview(t.id, { prepare: true }), /review/)
})

test('a run that waits on the main chat is neither previewed nor shipped: the refusal names the cases and the proof-report step; nothing is stored or sent to the forge', async () => {
  const t = await ready()
  const p = t.get().shipPreview
  const head = t.get().ready.head
  t.store.update(t.id, (x) => { // the state the engine leaves when a real-test case is not run
    x.stage = 'review'; x.outcome = 'WAITING'; x.mainChat = { head, cases: ['AC1#2'], at: Date.now() }
    x.tester = { head, cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'not-run' } } }
    for (const k of ['ready', 'shipPreview', 'shipPreparedAt', 'shipShownAt']) delete x[k]
  })
  const refusal = new RegExp(`run ${t.id} waits on the main chat: 1 real-test cases not run \\(AC1#2\\)\\. Next: run the 1 not-run cases in the main chat, then record them with ardhan proof-report ${t.id} --manifest `)
  const before = JSON.stringify(t.get())
  const forge = t.calls.length
  await assert.rejects(t.engine.shipPreview(t.id, {}), refusal)
  await assert.rejects(t.engine.shipPreview(t.id, { prepare: true }), refusal)
  await assert.rejects(t.engine.ship(t.id, { head, preview: p.id }, { reviewer: 'zed' }), refusal)
  assert.equal(JSON.stringify(t.get()), before, 'nothing stored')
  assert.equal(t.calls.length, forge, 'no forge call')
  // a failed case names resume instead
  t.store.update(t.id, (x) => { x.proofCounts = { head, pass: 1, fail: 1, 'not-run': 0 } })
  await assert.rejects(t.engine.ship(t.id, { head, preview: p.id }), new RegExp(`1 real-test case\\(s\\) failed. Next: fix the 1 failed real-test case\\(s\\), then ardhan resume ${t.id} --note`))
  // a failed case and a not-run one: both counts, the not-run step first, then the fix
  t.store.update(t.id, (x) => { x.proofCounts = { head, pass: 0, fail: 1, 'not-run': 1 } })
  await assert.rejects(t.engine.ship(t.id, { head, preview: p.id }), new RegExp(`1 real-test cases not run \\(AC1#2\\), 1 real-test case\\(s\\) failed. Next: run the 1 not-run cases .*ardhan proof-report ${t.id} --manifest .*, then fix the 1 failed real-test case\\(s\\) and resume with ardhan resume ${t.id} --note`))
  // a branch that moved after the proof: resume, not proof-report
  t.store.update(t.id, (x) => { x.proofCounts = { head, pass: 2, fail: 0, 'not-run': 0 }; x.mainChat.movedTo = 'b'.repeat(40) })
  await assert.rejects(t.engine.ship(t.id, { head, preview: p.id }), new RegExp(`waits on the main chat: the branch moved after the proof: ardhan resume ${t.id} --note`))
})

test('a yes for a preview the user was shown does not cover the one the engine writes next (rule a and rule b)', async () => {
  const t = await ready()
  const ctx = { host: 'claude-code', home: process.env.ARDHAN_HOME }
  const ship = `ardhan ship ${t.id} --head ${t.get().ready.head.slice(0, 12)} --preview 0123456789ab`
  const hook = (cmd) => onTool({ session_id: 's1', cwd: '/r', tool_name: 'Bash', tool_input: { command: cmd } }, ctx)
  await t.engine.shipPreview(t.id, { reviewer: 'zed' }) // ardhan ship-preview ...
  t.store.update(t.id, (x) => { x.shipShownAt = Date.now() }) // ... and the CLI marks it shown
  await sleep(5)
  await onPrompt({ session_id: 's1', prompt: `Ardhan, yes ship ${t.id}.` }, ctx)
  assert.equal(await hook(ship), null, 'the yes covers the preview it was given for')
  await sleep(5)
  await t.engine.shipPreview(t.id, { prepare: true }) // proof-report or a re-READY replaces it
  assert.equal(t.get().shipShownAt, undefined)
  assert.match((await hook(ship)).reason, /not shown you/)
})

test('a stopped run cannot be shipped on its prepared preview: the engine refuses, the prepared and shown times are gone', async () => {
  const t = await ready()
  const p = t.get().shipPreview
  t.store.update(t.id, (x) => { x.shipShownAt = Date.now() })
  await t.engine.stop(t.id, 'cancelled', 'stopped by you')
  const r = t.get()
  assert.equal(r.stage, 'cancelled')
  assert.deepEqual([r.shipPreparedAt, r.shipShownAt], [undefined, undefined])
  await assert.rejects(t.engine.ship(t.id, { head: p.head, preview: p.id }, { reviewer: 'zed' }), /run is cancelled, not waiting to ship/)
})

const BLOCK = 'New in app <web> (MR !7):\n• Staff sign-in & roles\n• Reports\nSee it: learn serve app'
const ok = (stdout) => () => ({ code: 0, stdout, stderr: '', ms: 1 })
const skipNotes = (r) => r.notes.filter((n) => /^learn update skipped: /.test(n.text))

test('READY asks learn for the block once, before the stage flips, with ARDHAN_HOME and 30 s; the run and the phone message hold it trimmed', async () => {
  const t = await ready({ learn: ok(`\n  ${BLOCK}  \n\n`) })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked ?? t.out.notes))
  assert.equal(t.learnCalls.length, 1)
  const c = t.learnCalls[0]
  assert.deepEqual(c.argv, ['learn', 'update', '--from-run', t.id])
  assert.equal(c.opts.env.ARDHAN_HOME, t.store.root)
  assert.equal(c.opts.timeoutMs, 30_000)
  assert.notEqual(c.stage, 'ready', 'asked before the stage flips: follow exits on the first ready it sees')
  assert.equal(t.get().learn, BLOCK)
  assert.ok(endMessage(t.get()).endsWith(`\n\n${BLOCK.replace('&', '&amp;').replace('<web>', '&lt;web&gt;')}`))
  assert.equal(t.sent.at(-1), endMessage(t.get()), 'the message sent at READY carries the block')
  assert.ok(t.get().shipPreview && t.get().shipPreparedAt, 'the ship preview is still prepared')
})

test('READY with empty or blank learn output stores no learn key and adds no note', async () => {
  for (const out of ['', '  \n\t\n']) {
    const t = await ready({ learn: ok(out) })
    assert.equal(t.get().stage, 'ready')
    assert.equal('learn' in t.get(), false)
    assert.deepEqual(skipNotes(t.get()), [])
  }
})

test('READY when learn fails (not on PATH, bad input, usage, timeout, a throw): one skip note, no learn, READY and the ship preview as without it', async () => {
  const long = 'x'.repeat(500)
  const cases = [
    [() => ({ code: 127, stdout: '', stderr: 'could not start learn: ENOENT', ms: 0 }), /^learn update skipped: learn is not on PATH$/],
    [() => ({ code: 1, stdout: 'ignored', stderr: 'no such run\nmore', ms: 0 }), /^learn update skipped: no such run \(exit 1\)$/],
    [() => ({ code: 2, stdout: '', stderr: 'usage: learn update --from-run <id>', ms: 0 }), /^learn update skipped: usage: .* \(exit 2\)$/],
    [() => ({ code: 124, stdout: '', stderr: 'timed out after 30000 ms', ms: 30_000, timedOut: true }), /^learn update skipped: timed out after 30 s$/],
    [() => { throw new Error('runner exploded') }, /^learn update skipped: runner exploded$/],
    [() => ({ code: 1, stdout: '', stderr: long, ms: 0 }), /^learn update skipped: x+$/],
    [() => ({ code: 0, stdout: BLOCK, stderr: '', ms: 30_000, timedOut: true }), /^learn update skipped: timed out after 30 s$/], // a clean exit on SIGTERM is still a timeout: its stdout is not taken
    [() => { throw new Error('first\nsecond\r\n  third') }, /^learn update skipped: first second third$/],
    [() => ({ code: 1, stdout: '', stderr: '\n\n  \nwhy\nmore', ms: 0 }), /^learn update skipped: why \(exit 1\)$/],
  ]
  const base = await ready({ wire: false }) // the same run without the call: the baseline
  const shape = (r) => [r.stage, r.outcome, Boolean(r.ready?.head), r.shipPreview?.head === r.ready?.head, /^[0-9a-f]{32}$/.test(r.shipPreview?.id), r.shipPreparedAt >= r.ready?.at, Object.keys(r).filter((k) => !['learn'].includes(k)).sort().join()]
  for (const [learn, want] of cases) {
    const t = await ready({ learn })
    const r = t.get()
    assert.deepEqual([r.stage, r.outcome], ['ready', 'READY'], JSON.stringify(r.notes))
    assert.equal('learn' in r, false)
    const notes = skipNotes(r)
    assert.equal(notes.length, 1, JSON.stringify(r.notes))
    assert.match(notes[0].text, want)
    assert.ok(notes[0].text.length <= 200)
    assert.ok(!/[\r\n]/.test(notes[0].text), 'one physical line')
    assert.deepEqual(shape(r), shape(base.get()), 'stage, outcome, heads, preview and prepared time as without the call')
    assert.equal(t.sent.at(-1), endMessage(r))
    assert.ok(!t.sent.at(-1).includes('New in'))
  }
})

test('a second READY of the run asks learn again: the new block replaces the old, empty output clears it', async () => {
  const t = await ready({ learn: ok(BLOCK) })
  assert.equal(t.get().learn, BLOCK)
  const again = () => t.engine.ready(t.id, t.get().worktree)
  t.hooks.learn = ok('New in app (MR !7):\n• Newer')
  await again()
  assert.equal(t.get().learn, 'New in app (MR !7):\n• Newer')
  t.hooks.learn = ok('\n')
  await again()
  assert.equal('learn' in t.get(), false)
  t.hooks.learn = () => ({ code: 1, stdout: '', stderr: 'bad', ms: 0 })
  t.store.update(t.id, (x) => { x.learn = 'old' })
  await again()
  assert.equal('learn' in t.get(), false, 'a failed ask leaves no stale block either')
  assert.equal(t.learnCalls.length, 4)
})

test('an Engine built without learnExe never runs learn', async () => {
  const t = await ready({ wire: false, learn: ok(BLOCK) })
  assert.equal(t.get().stage, 'ready')
  assert.deepEqual(t.learnCalls, [])
  assert.equal('learn' in t.get(), false)
  assert.deepEqual(skipNotes(t.get()), [])
})

test('learn that ignores SIGTERM and leaves a child on its pipes cannot hold READY: the deadline kills the tree, one timeout note', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-stubborn-'))
  const child = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`
  const script = join(dir, 'learn.js')
  // the parent records the child pid at spawn: under load the child's own node start can lose the 300 ms race with the deadline
  writeFileSync(script, `process.on('SIGTERM', () => {})
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'agent.pid'))}, String(process.pid))
const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' }) // holds the pipes, same group
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'child.pid'))}, String(c.pid))
setInterval(() => {}, 1000)
`)
  const started = Date.now()
  const t = await ready({ learnTimeoutMs: 3000, learn: (argv, opts) => real([process.execPath, script], opts) }) // the real runner, as the CLI host has it // 3 s: both node startups must write their pid before the deadline, even on a loaded machine
  assert.ok(Date.now() - started < 60_000)
  const r = t.get()
  assert.deepEqual([r.stage, r.outcome], ['ready', 'READY'])
  assert.equal('learn' in r, false)
  assert.deepEqual(skipNotes(r).map((n) => n.text), ['learn update skipped: timed out after 3 s'])
  for (const f of ['agent.pid', 'child.pid']) await waitGone(Number(readFileSync(join(dir, f), 'utf8'))) // gone, with a bounded wait: the kill can land late under load
})

test('a stop that comes while learn runs publishes no READY: cancelled, no block, no preview, no READY message', async () => {
  const t = await ready({ learn: (argv, opts, { engine, id }) => { assert.ok(engine.active.has(id), 'the run is still cancellable while learn runs'); engine.cancel(id); return ok(BLOCK)() } })
  const r = t.get()
  assert.deepEqual([r.stage, r.outcome], ['cancelled', 'BLOCKED'])
  assert.equal(r.blocked.reason, 'cancelled')
  assert.equal('learn' in r, false)
  assert.equal(r.shipPreparedAt, undefined)
  assert.deepEqual(skipNotes(r), [])
  assert.ok(!t.sent.some((m) => m.includes('Ready to ship') || m.includes('New in')))
})

test('learn gets the absolute ARDHAN_HOME and the run signal even when the home is relative to this process', async () => {
  const cwd = process.cwd()
  const outer = mkdtempSync(join(tmpdir(), 'ardhan-rel-'))
  process.chdir(outer)
  try {
    const seen = []
    const store = new Store('state')
    const r = store.save(newRun(store, { sessionId: 's', repo: outer, goal: 'g' }))
    const engine = new Engine({ run: async (argv, opts) => { seen.push(opts); return { code: 0, stdout: 'B', stderr: '', ms: 1 } }, store, learnExe: () => 'learn' })
    const stop = new AbortController()
    assert.equal(await engine.learnBlock(r.id, stop.signal), 'B')
    assert.equal(seen[0].env.ARDHAN_HOME, join(outer, 'state'))
    assert.ok(isAbsolute(seen[0].env.ARDHAN_HOME))
    stop.abort()
    assert.ok(seen[0].signal.aborted, 'the run signal reaches the runner')
  } finally { process.chdir(cwd) }
})
