// The rules that keep a run from looping or hanging: a repair that changes nothing climbs the ladder at once, tests
// that already fail on the base never block, the whole suite runs once at the end, a usage limit pauses, a read-only
// agent cannot change the change, a stalled agent is a failed attempt, and every run has a time budget.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, appendFileSync, readdirSync, rmSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, freshAttempts, redactCommand } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { endMessage } from '../src/phone.js'
import { parseResult } from '../src/cli-agents.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const clear = { structured: { ready: true, summary: 'looks right', findings: [] } }

// A go-test-like suite: one line per test, "--- FAIL: <name>" for a failure. `log` records every invocation.
const SUITE = `import {readFileSync, existsSync, appendFileSync} from 'node:fs'
const mode = process.argv[2] || 'all'
appendFileSync('.suite-log', mode + '\\n')
let bad = 0
const fail = (n) => { console.log('--- FAIL: ' + n); bad++ }
if (existsSync('OLD_BREAKAGE')) fail('TestOld')
if (readFileSync('app.js', 'utf8').includes('BUG')) fail('TestApp')
if (mode === 'all' && readFileSync('app.js', 'utf8').includes('SLOW_ONLY')) fail('TestSlowIntegration')
process.exit(bad ? 1 : 0)`

async function makeRepo({ checks, extra = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-unstuck-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'suite.mjs'), SUITE)
  writeFileSync(join(dir, '.gitignore'), '.suite-log\n')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: checks ?? { unit: 'node suite.mjs' }, maxRounds: 4, lessons: false, ...extra }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  for (const [f, t] of Object.entries(extra.files ?? {})) writeFileSync(join(dir, f), t)
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function fakeSubagents(script) {
  const calls = []
  return {
    calls,
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      calls.push({ role, model: spec.request.agentOptions.model, cwd: spec.request.cwd })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: answer.stopReason ?? 'completed', diagnostic: answer.error, output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

function setup() {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  return new Store()
}

test('a repair round that changes nothing climbs the ladder at once and never reruns the checks', async () => {
  const repo = await makeRepo()
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') return { text: 'This failure is not caused by my change. I changed nothing.' }
    return { text: 'root cause: app.js line 1' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'no_progress')
  assert.match(out.blocked.detail, /not caused by my change/) // the agent's own words reach the user
  assert.ok(out.history.filter((h) => h.noop).length >= 1)
  // the checks ran once on the change (plus once on the base), never again on the same code
  const wtRuns = readFileSync(join(out.worktree.path, '.suite-log'), 'utf8').trim().split('\n')
  assert.equal(wtRuns.length, 2)
  const roles = subagents.calls.map((c) => c.role)
  assert.ok(roles.includes('debugger'), roles.join(','))
  assert.ok(roles.length <= 6, roles.join(','))
})

test('a test that already fails on the base commit never costs a repair round', async () => {
  const repo = await makeRepo({ extra: { files: { OLD_BREAKAGE: 'x' } } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return { text: 'done' } }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
  assert.ok(out.notes.some((n) => /already failing on the base commit/.test(n.text)))
  assert.deepEqual(out.baseFailures.unit.names, ['TestOld'])
})

test('a NEW failure next to an old one is repaired; the old one is left alone', async () => {
  const repo = await makeRepo({ extra: { files: { OLD_BREAKAGE: 'x' } } })
  const store = setup()
  let brief = ''
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return {} }
    if (role === 'repairer') { brief = req.prompt[0].text; writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready')
  assert.match(brief, /1 NEW failure/)
  assert.match(brief, /TestApp/)
  assert.doesNotMatch(brief.split('NEW failure')[1].split('```')[0], /TestOld/)
})

test('related tests each round, the whole suite once at the end; a whole-suite failure is repaired', async () => {
  const repo = await makeRepo({ checks: { unit: { command: 'node suite.mjs all', related: 'node suite.mjs related {files}' } } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // SLOW_ONLY\n'); return {} }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const modes = readFileSync(join(out.worktree.path, '.suite-log'), 'utf8').trim().split('\n')
  // round 1: related passes, review, whole suite fails (TestSlowIntegration); round 2: related, review, whole suite passes
  assert.deepEqual(modes, ['related', 'all', 'related', 'all'])
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer', 'repairer', 'reviewer'])
})

test('progress: one phone message per new stage, saying what Ardhan does now and why a repair runs', async () => {
  const repo = await makeRepo({ checks: { unit: { command: 'node suite.mjs all', related: 'node suite.mjs related {files}' } } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // SLOW_ONLY\n'); return {} }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    return clear
  })
  const progress = []
  const notes = []
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), progress: (r, t) => progress.push(t), notify: (r, t) => notes.push(t) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const heads = progress.map((t) => /<b>(.+?)<\/b>/.exec(t)[1])
  assert.deepEqual(heads, [
    'Writing the code', 'Running the checks', 'Reviewing the change', 'Final checks',
    'Repair round 2', 'Running the checks', 'Reviewing again', 'Final checks',
  ])
  for (const t of progress) assert.match(t, new RegExp(`^.+\\na=2\\n📁 ${basename(repo)}\\n[\\s\\S]*\\n(⏱ \\d+m in · )?<code>${r.id}</code>$`))
  assert.match(progress[4], /\n<b>Fixing<\/b>\n<blockquote>• .+/)
  assert.equal(notes.length, 1) // the finish goes through notify, not progress
  assert.match(notes[0], /^✅ <b>Ready to ship<\/b> — /)
  assert.match(notes[0], /\n🔁 1 repair round on the way\n/)
})

test('a run stopped at its round limit gets a fresh round budget on resume, not an instant second block', async () => {
  const repo = await makeRepo({ extra: { maxRounds: 1 } })
  const store = setup()
  let fixed = false
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer' || role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), `export const a = '${role}-${n}'\n`); return {} }
    if (role === 'reviewer' && !fixed) return { structured: { ready: false, summary: 'no', findings: [{ severity: 'MAJOR', title: `finding ${n}`, file: 'app.js', line: 1, detail: 'x' }] } }
    if (role === 'reviewer') return clear
    return { text: 'root cause: app.js' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const first = await engine.execute(r.id, {})
  assert.equal(first.stage, 'blocked')
  assert.equal(first.blocked.reason, 'repair_limit')
  const before = subagents.calls.length
  // what `ardhan resume` does for a blocked run
  store.update(r.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null })
  fixed = true
  const second = await engine.execute(r.id, {})
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked))
  assert.deepEqual(subagents.calls.slice(before).map((c) => c.role), ['repairer', 'reviewer']) // one more real round
})

test('a usage limit pauses the run; resume goes on from where it stopped', async () => {
  const repo = await makeRepo()
  const store = setup()
  let limited = true
  const notes = []
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer' && limited) return { stopReason: 'error', error: "You've hit your usage limit (429)" }
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), notify: (r, text) => notes.push(text) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const first = await engine.execute(r.id, {})
  assert.equal(first.stage, 'paused')
  assert.equal(first.outcome, 'PAUSED')
  assert.equal(first.paused.provider, 'claude')
  assert.match(notes[0], /^⏸ <b>Paused<\/b> — claude usage limit/)
  limited = false
  const second = await engine.execute(r.id, {})
  assert.equal(second.stage, 'ready')
  assert.match(notes.at(-1), /<b>Ready to ship<\/b>/)
})

test('a reviewer that edits the worktree: its edits are stashed and the run is not READY', async () => {
  const repo = await makeRepo()
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    if (role === 'reviewer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 999 // reviewer\n'); return clear }
    return {}
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'blocked')
  assert.match(out.blocked.detail, /may only read/)
  assert.equal(readFileSync(join(out.worktree.path, 'app.js'), 'utf8'), 'export const a = 2\n')
  assert.match((await git(run, out.worktree.path, ['stash', 'list'])).stdout, /read-only reviewer/)
})

test('a read-only agent in a task worktree is guarded too', async () => {
  const repo = await makeRepo()
  const store = setup()
  const runAgent = async (a) => { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 999\n'); return { ok: true, text: 'done', model: 'claude-opus-5-5' } }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'g' }), tasks: [{ id: 'T1', files: ['app.js'] }] })
  const wt = await engine.worktree(r.id)
  const tw = await engine.taskWorktree(r.id, 'T1', (await git(run, wt.path, ['rev-parse', 'HEAD'])).stdout.trim())
  const res = await engine.agent(r.id, 'reviewer', 'reviewer', { cwd: tw.path, prompt: 'p' }, 'T1')
  assert.equal(res.ok, false)
  assert.match(res.error, /may only read/)
  assert.equal(readFileSync(join(tw.path, 'app.js'), 'utf8'), 'export const a = 1\n')
  assert.match((await git(run, tw.path, ['stash', 'list'])).stdout, /read-only reviewer/)
})

test('a guarded agent whose edits cannot be stashed: the run is told which git step failed and why, not left to a later fingerprint', async () => {
  const repo = await makeRepo()
  const store = setup()
  let lock
  const runAgent = async (a) => {
    writeFileSync(join(a.cwd, 'app.js'), 'export const a = 999\n')
    writeFileSync(lock, '') // a peer's git call holds the index
    return { ok: true, text: 'done', model: 'claude-opus-5-5' }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const wt = await engine.worktree(r.id)
  lock = resolve(wt.path, (await git(run, wt.path, ['rev-parse', '--git-path', 'index.lock'])).stdout.trim())
  try {
    await assert.rejects(engine.agent(r.id, 'reviewer', 'reviewer', { cwd: wt.path, prompt: 'p' }), (e) => {
      assert.match(e.message, /could not be put back/)
      assert.match(e.message, /\(git stash failed: (?:error|fatal): Unable to create '.*index\.lock': File exists\./)
      return true
    })
  } finally { rmSync(lock, { force: true }) }
})

test('a guarded agent whose backend throws and whose edits cannot be stashed: the error carries both, the backend\'s too', async () => {
  const repo = await makeRepo()
  const store = setup()
  let lock
  const runAgent = async (a) => {
    writeFileSync(join(a.cwd, 'app.js'), 'export const a = 999\n')
    writeFileSync(lock, '')
    throw new Error('backend exploded')
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const wt = await engine.worktree(r.id)
  lock = resolve(wt.path, (await git(run, wt.path, ['rev-parse', '--git-path', 'index.lock'])).stdout.trim())
  try {
    await assert.rejects(engine.agent(r.id, 'reviewer', 'reviewer', { cwd: wt.path, prompt: 'p' }), (e) => {
      assert.match(e.message, /could not be put back/)
      assert.match(e.message, /\(git stash failed: /)
      assert.match(e.message, /; the agent also failed: backend exploded$/)
      assert.equal(e.cause.message, 'backend exploded')
      return true
    })
  } finally { rmSync(lock, { force: true }) }
})

test('a guarded agent that returns a failure and whose edits cannot be stashed: the error carries the returned failure too', async () => {
  const repo = await makeRepo()
  const store = setup()
  let lock
  const runAgent = async (a) => {
    writeFileSync(join(a.cwd, 'app.js'), 'export const a = 999\n')
    writeFileSync(lock, '')
    return { ok: false, error: 'agent timed out after 30 min', stopReason: 'timeout' }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const wt = await engine.worktree(r.id)
  lock = resolve(wt.path, (await git(run, wt.path, ['rev-parse', '--git-path', 'index.lock'])).stdout.trim())
  try {
    await assert.rejects(engine.agent(r.id, 'reviewer', 'reviewer', { cwd: wt.path, prompt: 'p' }), (e) => {
      assert.match(e.message, /could not be put back/)
      assert.match(e.message, /\(git stash failed: /)
      assert.match(e.message, /; the agent also failed: agent timed out after 30 min$/)
      return true
    })
  } finally { rmSync(lock, { force: true }) }
})

/**
 * A restore whose stash fails as `stash` says (default: without a word, as an older git's does on a held index.lock). The
 * agent changed one tracked file, and `held` says whether the lock is there. `probe` answers `update-index` instead of git.
 * Returns the error and the git calls made.
 */
async function stashError(held, stash = { code: 1, stdout: '', stderr: '' }, probe) {
  const repo = await makeRepo()
  const store = setup()
  const engine = new Engine({ run, store, roles: () => resolveRoles(catalog) })
  const wt = await engine.worktree(store.save(newRun(store, { sessionId: 's', repo, goal: 'g' })).id)
  // A settled index has nothing to refresh, so git takes no lock unless told to write.
  const app = join(wt.path, 'app.js')
  const past = new Date(Date.now() - 3_600_000)
  utimesSync(app, past, past)
  await git(run, wt.path, ['update-index', '--refresh'])
  const base = await engine.baseline(wt.path)
  writeFileSync(app, 'export const a = 999\n')
  const lock = resolve(wt.path, (await git(run, wt.path, ['rev-parse', '--git-path', 'index.lock'])).stdout.trim())
  const calls = []
  engine.d.run = (argv, o) => { calls.push({ argv, env: o.env }); return argv.includes('stash') ? Promise.resolve(stash) : probe && argv.includes('update-index') ? Promise.resolve(probe) : run(argv, o) }
  if (held) writeFileSync(lock, '')
  try {
    const error = await engine.restore(wt.path, { dispatched: true, running: new Set(), roles: ['reviewer'] }, base).then(() => assert.fail('the restore did not fail'), (e) => e)
    return { error, calls }
  } finally { rmSync(lock, { force: true }) }
}

test('a silent stash that lost to a held index.lock: the reason is git\'s sentence and the restore is contended', async () => {
  const { error: e, calls } = await stashError(true)
  assert.match(e.message, /could not be put back.*\(git stash failed: fatal: Unable to create '.*index\.lock': File exists\.\)$/)
  assert.equal(e.contended, true)
  // the sentence is matched by its words, so both calls ask for them untranslated
  assert.deepEqual(calls.filter((c) => c.argv.includes('stash') || c.argv.includes('update-index')).map((c) => c.env.LC_ALL), ['C', 'C'])
})

test('a silent stash with no lock held: the reason is its exit code and the restore is not contended', async () => {
  const { error: e } = await stashError(false)
  assert.match(e.message, /could not be put back.*\(git stash failed: exit 1\)$/)
  assert.equal(e.contended, false)
})

test('a stash that may not create index.lock is not contended, and git\'s sentence is the reason', async () => {
  const said = "fatal: Unable to create '/repo/.git/index.lock': Permission denied"
  const { error: e } = await stashError(false, { code: 128, stdout: '', stderr: `${said}\n` })
  assert.ok(e.message.endsWith(`(git stash failed: ${said})`), e.message)
  assert.equal(e.contended, false)
})

test('a stash that failed for another reason keeps it when update-index may not create index.lock', async () => {
  const probe = { code: 128, stdout: '', stderr: "fatal: Unable to create '/repo/.git/index.lock': Permission denied\n" }
  const { error: e } = await stashError(false, { code: 1, stdout: '', stderr: 'error: could not write index\n' }, probe)
  assert.ok(e.message.endsWith('(git stash failed: error: could not write index)'), e.message)
  assert.equal(e.contended, false)
})

test('a stash that timed out keeps the timeout as the reason, is not contended and asks git nothing more', async () => {
  const { error: e, calls } = await stashError(true, { code: 124, stdout: '', stderr: 'Saved nothing yet\ntimed out after 60000 ms', timedOut: true })
  assert.match(e.message, /\(git stash failed: timed out after 60000 ms\)$/)
  assert.equal(e.contended, false)
  assert.equal(calls.some((c) => c.argv.includes('update-index')), false)
})

test('every review finding of every severity is stored on the round; MINOR ones do not block', async () => {
  const repo = await makeRepo()
  const store = setup()
  const findings = [{ severity: 'MINOR', title: 'rename a', file: 'app.js', line: 1, detail: 'd' }, { severity: 'NIT', title: 'spacing', file: 'app.js', detail: 'd' }]
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    if (role === 'reviewer') return { structured: { ready: true, summary: 'ok', findings } }
    return {}
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready')
  assert.deepEqual(out.history.at(-1).findings, [{ severity: 'MINOR', title: 'rename a', file: 'app.js' }, { severity: 'NIT', title: 'spacing', file: 'app.js' }])
})

test('a stalled implementer is a failed attempt that climbs the ladder; a model switch stops the run', async () => {
  const repo = await makeRepo()
  const store = setup()
  const backendCalls = []
  const runAgent = async (a) => {
    backendCalls.push(a.role)
    if (a.role === 'implementer') return { ok: false, text: '', stopReason: 'stalled', error: 'implementer stalled: no output for 10 min, stopped' }
    if (a.role === 'repairer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'done', usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 }, model: 'claude-sonnet-5-5' } }
    return { ok: true, text: '', structured: clear.structured }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(backendCalls, ['implementer', 'repairer', 'reviewer'])
  assert.ok(out.history[0].stalled)
  assert.equal(out.usage.output, 7) // tokens from a CLI backend are recorded

  const store2 = setup()
  const runAgent2 = async (a) => ({ ok: false, text: '', stopReason: 'error', mismatch: true, error: `${a.role} ran on provider openai-codex, not claude` })
  const engine2 = new Engine({ run, store: store2, runAgent: runAgent2, roles: () => resolveRoles(catalog) })
  const r2 = store2.save(newRun(store2, { sessionId: 's', repo, goal: 'a=2' }))
  const out2 = await engine2.execute(r2.id, {})
  assert.equal(out2.blocked.reason, 'model_mismatch')
})

test('every agent gets a time limit and a stall timer; a run past its time budget stops', async () => {
  const repo = await makeRepo()
  const store = setup()
  const seen = []
  const runAgent = async (a) => {
    seen.push({ role: a.role, timeoutMs: a.timeoutMs, idleMs: a.idleMs, readOnly: a.readOnly })
    if (a.role === 'implementer') writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n')
    return { ok: true, text: 'done', structured: clear.structured }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  assert.equal((await engine.execute(r.id, {})).stage, 'ready')
  assert.deepEqual(seen, [
    { role: 'implementer', timeoutMs: 45 * 60_000, idleMs: 10 * 60_000, readOnly: false },
    { role: 'reviewer', timeoutMs: 45 * 60_000, idleMs: 10 * 60_000, readOnly: true },
  ])
  // a run resumed long after it started (here: 4 hours) stops at its 180 min budget instead of going on
  const late = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=3' }), execStartedAt: Date.now() - 4 * 3600_000 })
  const out = await engine.execute(late.id, {})
  assert.equal(out.blocked.reason, 'time_budget')
})

test('an agent the engine\'s own time limit stops is a timeout that is retried, not a cancelled run', async () => {
  const repo = await makeRepo({ extra: { agentTimeoutMinutes: 0.002 } }) // 120 ms
  const store = setup()
  const backendCalls = []
  const runAgent = async (a) => {
    backendCalls.push(a.role)
    // the first implementer ignores its timeoutMs and is stopped by the signal, the way the CLI backend reports it (`aborted`)
    if (a.role === 'implementer') return new Promise((res) => a.signal.addEventListener('abort', () => res({ ok: false, text: '', stopReason: 'cancelled', error: 'implementer stopped' }), { once: true }))
    if (a.role === 'repairer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'done' } }
    return { ok: true, text: '', structured: clear.structured }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(backendCalls, ['implementer', 'repairer', 'reviewer'])
})

test('a read-only role that only leaves build caches (e.g. __pycache__) is not flagged', async () => {
  const { BUILD_CACHE } = await import('../src/repo.js')
  for (const p of ['hosts/hermes/__pycache__/x.cpython-314.pyc', '__pycache__/a.pyc', 'a/.pytest_cache/v/x', 'mod.pyc']) assert.ok(BUILD_CACHE.test(p), p)
  for (const p of ['src/pycache.js', 'hosts/hermes/ardhan/__init__.py', 'cache/x.js']) assert.ok(!BUILD_CACHE.test(p), p)
})

test('a fix committed by a human while the run waits is checked, not treated as a repair that changed nothing', async () => {
  const repo = await makeRepo()
  const store = setup()
  let limited = true
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer' && limited) return { stopReason: 'error', error: "You've hit your usage limit (429)" }
    if (role === 'repairer') return { text: 'No change: the fix is already on the branch.' }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const first = await engine.execute(r.id, {})
  assert.equal(first.stage, 'paused')
  // the human fixes it in the worktree while the run waits
  writeFileSync(join(first.worktree.path, 'app.js'), 'export const a = 2\n')
  await git(run, first.worktree.path, ['commit', '-qam', 'human fix'])
  limited = false
  const second = await engine.execute(r.id, {})
  assert.equal(second.stage, 'ready')
  assert.ok(!subagents.calls.some((c) => c.role === 'debugger'))
})

test('a run blocked at the repair limit, resumed after a human fix, checks and reviews the fix once', async () => {
  const repo = await makeRepo()
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') { appendFileSync(join(req.cwd, 'app.js'), '// tried\n'); return { text: 'tried' } }
    if (role === 'debugger') return { text: 'root cause: app.js' }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const first = await engine.execute(r.id, {})
  assert.equal(first.stage, 'blocked')
  const repairs = subagents.calls.filter((c) => c.role === 'repairer').length
  writeFileSync(join(first.worktree.path, 'app.js'), 'export const a = 2\n')
  await git(run, first.worktree.path, ['commit', '-qam', 'human fix'])
  const second = await engine.execute(r.id, {})
  assert.equal(second.stage, 'ready')
  assert.equal(subagents.calls.filter((c) => c.role === 'repairer').length, repairs) // no repair round, only checks and review
})

// A check that fails the same way on the base commit: no repair changes that. `lint` prints app.js and exits 1 with no
// per-test names, so its fingerprint differs between the base and the branch and the item stays open.
const LINT = { 'lint.mjs': "import {readFileSync} from 'node:fs'\nconsole.log(readFileSync('app.js', 'utf8'))\nprocess.exit(1)" }
// (digits are normalised in a fingerprint, so the branch's app.js differs from the base's in letters)
const noopSubagents = () => fakeSubagents(async (role, req) => {
  if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const renamed = 2\n'); return { text: 'done' } }
  if (role === 'repairer') return { text: 'lint already fails on develop. I changed nothing.' }
  return { text: 'root cause: app.js line 1' }
})

async function baseFailureRun(saved = {}) {
  const repo = await makeRepo({ checks: { lint: 'node lint.mjs' }, extra: { files: LINT } })
  const store = setup()
  const subagents = noopSubagents()
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), ...saved })
  const out = await engine.execute(r.id, {})
  return { out, subagents, repo }
}

test('a no-op repair round on a check that also fails on the base commit stops with base_failure', async () => {
  const { out, subagents, repo } = await baseFailureRun()
  const base = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim().slice(0, 10)
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'base_failure', JSON.stringify(out.blocked))
  assert.match(out.blocked.detail, /lint/)
  assert.ok(out.blocked.detail.includes(base), out.blocked.detail)
  assert.equal(out.history.filter((h) => h.noop).length, 1)
  assert.ok(!subagents.calls.some((c) => c.role === 'debugger'), subagents.calls.map((c) => c.role).join(','))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer'])
})

test('base_failure also stops when the stored baseline is empty: the base is checked in the no-op round', async () => {
  const { out, subagents } = await baseFailureRun({ baseFailures: {}, baseFailuresV: 3 })
  assert.equal(out.blocked.reason, 'base_failure', JSON.stringify(out.blocked))
  assert.equal(out.history.filter((h) => h.noop).length, 1)
  assert.ok(!subagents.calls.some((c) => c.role === 'debugger'))
  assert.deepEqual(out.baseFailures, {}) // the proof is not saved into the run
  // the base run left its cached result: baseFailuresAt ran there
  assert.ok(readdirSync(join(process.env.ARDHAN_HOME, 'baseline')).some((f) => f.endsWith('.json')))
})

test('base_failure never covers an item with NEW per-test failures: the ladder still handles it', async () => {
  const repo = await makeRepo({ extra: { files: { OLD_BREAKAGE: 'x' } } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') return { text: 'I changed nothing.' }
    return { text: 'root cause: app.js line 1' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.blocked.reason, 'no_progress', JSON.stringify(out.blocked))
  assert.ok(subagents.calls.some((c) => c.role === 'debugger'))
})

test('base_failure after the env re-check: the checks rerun once, then the base is checked, no debugger, no second no-op', async () => {
  const { out, subagents } = await baseFailureRun()
  assert.equal(out.blocked.reason, 'base_failure', JSON.stringify(out.blocked))
  assert.deepEqual(out.history.map((h) => (h.recheck ? 'recheck' : h.noop ? 'noop' : 'checks')), ['checks', 'recheck', 'checks'])
  assert.equal(subagents.calls.filter((c) => c.role === 'repairer').length, 1)
})

// A reviewer that gives no answer once is asked once more (same prompt, no repair, no new checks, no new cross-check).
async function reviewerRun(answers, { crossCheck } = {}) {
  const repo = await makeRepo({ extra: crossCheck ? { crossCheck } : {} })
  const store = setup()
  const calls = []
  const prompts = []
  const engine = new Engine({ run, store, runAgent: async (a) => {
    calls.push(a.role)
    if (a.role === 'implementer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'done' } }
    if (a.role === 'reviewer') {
      prompts.push(a.prompt)
      const next = answers[Math.min(prompts.length, answers.length) - 1]
      return typeof next === 'function' ? next(engine, r.id) : next
    }
    return { ok: true, text: '', structured: clear.structured }
  }, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  return { out, calls, prompts, retries: out.notes.filter((n) => /asking it once more/.test(n.text)) }
}
const good = { ok: true, text: '', structured: clear.structured }

test('a reviewer that failed or gave no structured result is asked once more with the same prompt; the run goes on', async () => {
  for (const first of [{ ok: false, text: '', error: 'reviewer crashed' }, { ok: true, text: 'no json' }]) {
    const t = await reviewerRun([first, good], { crossCheck: 'always' })
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.equal(t.calls.filter((c) => c === 'reviewer').length, 2)
    assert.equal(t.calls.filter((c) => c === 'cross-check').length, 1) // the first cross-check result is kept
    assert.ok(!t.calls.includes('repairer'))
    assert.deepEqual(t.prompts[1], t.prompts[0])
    assert.equal(t.retries.length, 1)
    assert.ok(t.retries[0].text.includes(first.error ?? 'no structured result'), t.retries[0].text)
  }
})

test('a reviewer that stays silent blocks the run as unverified; a usage limit, a mismatch and a cancelled run get no retry', async () => {
  const silent = await reviewerRun([{ ok: false, text: '', error: 'boom' }, { ok: true, text: 'no json' }])
  assert.equal(silent.out.blocked.reason, 'unverified')
  assert.equal(silent.out.blocked.detail, 'the reviewer did not answer: no structured result')
  assert.equal(silent.calls.filter((c) => c === 'reviewer').length, 2)

  const limit = await reviewerRun([{ ok: false, text: '', error: "You've hit your usage limit (429)" }, good])
  assert.equal(limit.out.stage, 'paused')
  assert.equal(limit.calls.filter((c) => c === 'reviewer').length, 1)
  assert.equal(limit.retries.length, 0)

  const later = await reviewerRun([{ ok: false, text: '', error: 'boom' }, { ok: false, text: '', error: "You've hit your usage limit (429)" }])
  assert.equal(later.out.stage, 'paused') // a limit on the retry still pauses
  assert.equal(later.calls.filter((c) => c === 'reviewer').length, 2)

  const mismatch = await reviewerRun([{ ok: false, text: '', mismatch: true, error: 'reviewer ran on provider openai-codex, not claude' }, good])
  assert.equal(mismatch.out.blocked.reason, 'model_mismatch')
  assert.equal(mismatch.calls.filter((c) => c === 'reviewer').length, 1)

  const cancelled = await reviewerRun([(engine, id) => { engine.cancel(id); return { ok: false, text: '', error: 'cancelled' } }, good])
  assert.equal(cancelled.calls.filter((c) => c === 'reviewer').length, 1)
  assert.equal(cancelled.retries.length, 0)
})

test('a stop while the reviewer runs ends the run as cancelled (stopped by you), not as unverified; no retry, no repair', async () => {
  const t = await reviewerRun([(engine, id) => { engine.cancel(id); return { ok: false, text: '', error: 'reviewer stopped' } }, good])
  assert.equal(t.out.stage, 'cancelled', JSON.stringify(t.out.blocked))
  assert.equal(t.out.blocked.reason, 'cancelled')
  assert.equal(t.out.blocked.detail, 'stopped by you')
  assert.equal(t.calls.filter((c) => c === 'reviewer').length, 1)
  assert.ok(!t.calls.includes('repairer'))
  assert.equal(t.retries.length, 0)
})

test('a stalled implementer then a repair that changes nothing: no re-review of the same tree, the ladder climbs to the debugger', async () => {
  const repo = await makeRepo()
  const store = setup()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a.role)
    if (a.role === 'implementer') return { ok: false, text: '', stopReason: 'stalled', error: 'implementer stalled: no output for 10 min, stopped' }
    if (a.role === 'repairer' && calls.filter((c) => c === 'repairer').length === 1) return { ok: true, text: 'nothing to change' }
    if (a.role === 'repairer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'done' } }
    if (a.role === 'debugger') return { ok: true, text: 'root cause: app.js line 1' }
    return { ok: true, text: '', structured: clear.structured }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.ok(!out.notes.some((n) => /reviewing the same tree again/.test(n.text)))
  assert.ok(calls.includes('debugger'), calls.join(','))
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
})

test('a stalled implementer that committed its work, then a no-op repair: the tree is checked and reviewed once, no debugger', async () => {
  const repo = await makeRepo({ extra: { crossCheck: 'off' } })
  const store = setup()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a.role)
    if (a.role === 'implementer') {
      writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n')
      await git(run, a.cwd, ['add', '-A'])
      await git(run, a.cwd, ['commit', '-q', '-m', 'a=2'])
      return { ok: false, text: '', stopReason: 'stalled', error: 'implementer stalled: no output for 10 min, stopped' }
    }
    if (a.role === 'repairer') return { ok: true, text: 'nothing to change' }
    return { ok: true, text: '', structured: clear.structured }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(out.notes.filter((n) => /reviewing the same tree again/.test(n.text)).length, 1)
  assert.deepEqual(calls, ['implementer', 'repairer', 'reviewer'])
  const modes = readFileSync(join(out.worktree.path, '.suite-log'), 'utf8').trim().split('\n')
  assert.deepEqual(modes, ['all'])
  assert.ok(out.verified)
})

test('an agent: item recorded on another tree than the one now: a no-op repair still gets the one re-review', async () => {
  let clean = false
  const repo = await makeRepo({ extra: { crossCheck: 'off' } })
  const store = setup()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a.role)
    if (a.role === 'implementer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'done' } }
    if (a.role === 'repairer') return { ok: true, text: 'nothing to change' }
    return { ok: true, text: '', structured: !clean ? { ready: false, summary: 'no', findings: [{ severity: 'MAJOR', title: 'stale MR text', file: 'MR', detail: 'd' }] } : clear.structured }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  assert.equal((await engine.execute(r.id, {})).stage, 'blocked') // the finding stands after a no-op repair and one re-review
  clean = true
  store.update(r.id, (x) => { x.pendingItems = [{ fp: 'agent:stalled', tree: 'not-this-tree', text: 'The last attempt stalled and was stopped.' }]; freshAttempts(x); delete x.blocked; x.outcome = null })
  calls.length = 0
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(calls, ['repairer', 'reviewer'])
  assert.ok(!calls.includes('debugger'))
})

// ---------------------------------------------------------------- resume after `ardhan stop`, and a note on a changed tree

/** A run stopped in the middle of a repair round that left `partial.js` uncommitted, resumed the way `ardhan resume` does. `onRepair(req, n)` answers the repairer after the stop. */
async function stoppedRun(onRepair) {
  const repo = await makeRepo()
  const store = setup()
  let id
  let engine
  let stopped = false
  let n = 0
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer' && !stopped) { // the user stops the run in the middle of this repair round
      stopped = true
      writeFileSync(join(req.cwd, 'partial.js'), 'export const wip = 1\n')
      engine.cancel(id)
      return { stopReason: 'error', error: 'cancelled' }
    }
    if (role === 'repairer') return onRepair(req, ++n)
    return clear
  })
  engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  id = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' })).id
  const first = await engine.execute(id, {})
  assert.equal(first.stage, 'cancelled')
  const tip = (await git(run, first.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim()
  assert.match((await git(run, first.worktree.path, ['status', '--porcelain'])).stdout, /\?\? partial\.js/) // left uncommitted by the stop
  // the stop says where the work was left: worktree, branch, HEAD and the uncommitted files, in blocked.state and in one note
  const short = (await git(run, first.worktree.path, ['rev-parse', '--short', 'HEAD'])).stdout.trim()
  for (const text of [first.blocked.state, first.notes.filter((n) => n.text === first.blocked.state).map((n) => n.text).join()]) {
    for (const part of [first.worktree.path, first.worktree.branch, short, 'partial.js', 'repair', 'round 2']) assert.ok(text.includes(part), `${part} missing from: ${text}`)
  }
  assert.equal(first.notes.filter((n) => n.text === first.blocked.state).length, 1)
  assert.equal(first.blocked.detail, 'stopped by you')
  store.update(id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null }) // what `ardhan resume` does for a stopped run
  subagents.calls.length = 0
  return { id, engine, store, subagents, tip, wt: first.worktree.path, resume: () => engine.execute(id, {}) }
}
/** The commit subjects made after the stop (`tip` is HEAD at the stop). */
const subjects = async (wt, tip) => (await git(run, wt, ['log', '--format=%s', `${tip}..HEAD`])).stdout

test('after a stop, resume keeps the stopped round\'s partial work uncommitted: one log line, an agent round (not a verify-only one) sees it, and the agent commits it itself', async () => {
  let seen
  const t = await stoppedRun(async (req) => {
    seen = { head: (await git(run, req.cwd, ['rev-parse', 'HEAD'])).stdout.trim(), status: (await git(run, req.cwd, ['status', '--porcelain'])).stdout.trim() }
    writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    await git(run, req.cwd, ['add', '-A'])
    await git(run, req.cwd, ['commit', '-qm', 'feat: keep the partial work'])
    return { text: 'fixed' }
  })
  const second = await t.resume()
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked ?? second.notes))
  assert.equal(t.subagents.calls[0].role, 'repairer') // an agent round first, not checks of the changed tree
  assert.deepEqual(seen, { head: t.tip, status: '?? partial.js' }) // the repairer saw the work, still uncommitted: no \"chore: commit leftover changes\" before it
  assert.equal(second.notes.filter((n) => /partial work from the stopped round was kept uncommitted/.test(n.text)).length, 1)
  assert.doesNotMatch(await subjects(t.wt, t.tip), /leftover/)
})

test('a resumed agent that returns without touching the stopped files: they are never committed as leftovers; the next round must commit them', async () => {
  const t = await stoppedRun(async (req, n) => {
    if (n === 1) return { text: 'looked at it, changed nothing' } // a no-op agent
    writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    await git(run, req.cwd, ['add', '-A'])
    await git(run, req.cwd, ['commit', '-qm', 'feat: keep the partial work'])
    return { text: 'committed it' }
  })
  const second = await t.resume()
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked ?? second.notes))
  assert.doesNotMatch(await subjects(t.wt, t.tip), /leftover/)
  assert.equal(t.subagents.calls.filter((c) => c.role === 'repairer').length, 2)
  assert.ok(second.history.some((h) => h.partial)) // the first round was recorded as holding the partial work, not as a checked round
  assert.equal((await git(run, t.wt, ['status', '--porcelain'])).stdout.trim(), '')
})

test('a resumed agent that never commits the stopped files blocks the run as partial_work: nothing was committed, so nothing can be pushed', async () => {
  const t = await stoppedRun(async () => ({ text: 'changed nothing' }))
  const second = await t.resume()
  assert.equal(second.stage, 'blocked')
  assert.equal(second.blocked.reason, 'partial_work')
  assert.match(second.blocked.detail, /partial\.js/)
  assert.doesNotMatch(await subjects(t.wt, t.tip), /leftover/)
  assert.match((await git(run, t.wt, ['status', '--porcelain'])).stdout, /\?\? partial\.js/) // still the user's to read
  assert.equal((await git(run, t.wt, ['rev-parse', 'HEAD'])).stdout.trim(), t.tip)
})

test('a pending note always gets its repair round before the checks, even when a human changed the tree', async () => {
  const repo = await makeRepo()
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') { appendFileSync(join(req.cwd, 'app.js'), '// tried\n'); return { text: 'tried' } }
    if (role === 'debugger') return { text: 'root cause: app.js' }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const first = await engine.execute(r.id, {})
  assert.equal(first.stage, 'blocked')
  writeFileSync(join(first.worktree.path, 'app.js'), 'export const a = 2\n')
  await git(run, first.worktree.path, ['commit', '-qam', 'human fix'])
  // `ardhan resume --note`
  store.update(r.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null; x.pendingItems = [...(x.pendingItems ?? []), { fp: 'note:1', text: 'The user says: also add a comment' }] })
  subagents.calls.length = 0
  const second = await engine.execute(r.id, {})
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked ?? second.notes))
  assert.equal(subagents.calls[0].role, 'repairer') // not a verify-only round: the note would have been dropped when the checks passed
})

// ---------------------------------------------------------------- a stop that lands while the checks run

/**
 * A run stopped by the user while a suite starts in the worktree. `script(role, req)` answers the agents; the run is armed after `armAfter`
 * answered, and the next suite that starts in that worktree (matching `only`) calls engine.cancel(id): the check then comes back as exit 130.
 */
async function stopDuringChecks({ checks, extra, armAfter, only = () => true, script }) {
  const repo = await makeRepo({ checks, extra })
  const store = setup()
  let id
  let engine
  let armed = null
  const subagents = fakeSubagents(async (role, req) => {
    const answer = await script(role, req)
    if (role === armAfter) armed = req.cwd
    return answer
  })
  const stoppingRun = (argv, opts = {}) => {
    if (armed && opts.cwd === armed && argv.join(' ').includes('suite.mjs') && only(argv)) { armed = null; engine.cancel(id) }
    return run(argv, opts)
  }
  engine = new Engine({ run: stoppingRun, store, subagents, roles: () => resolveRoles(catalog) })
  id = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' })).id
  const out = await engine.execute(id, {})
  return { out, roles: subagents.calls.map((c) => c.role), armed }
}
const failsThenTries = async (role, req) => {
  if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n')
  if (role === 'repairer') appendFileSync(join(req.cwd, 'app.js'), '// tried\n') // a changed tree, still failing
  return role === 'reviewer' ? clear : { text: 'done' }
}
const cancelled = (out) => {
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked))
  assert.equal(out.blocked.reason, 'cancelled')
  assert.equal(out.blocked.detail, 'stopped by you')
}
/** The round-1 failure is still what is open: no round 2 entry, no "aborted" check item. */
const roundOneOnly = (out) => {
  assert.deepEqual(out.history.map((h) => h.round), [1])
  const fps = out.pendingItems.map((i) => i.fp)
  assert.ok(fps.length && fps.every((fp) => fp.startsWith('check:')), JSON.stringify(fps))
  assert.deepEqual(Object.keys(out.counts), fps)
  assert.ok(Object.values(out.counts).every((n) => n === 1))
  assert.doesNotMatch(JSON.stringify(out.pendingItems), /aborted/)
}

test('a stop during a repair round\'s checks ends cancelled and records no round', async () => {
  const t = await stopDuringChecks({ armAfter: 'repairer', script: failsThenTries })
  cancelled(t.out)
  assert.deepEqual(t.roles, ['implementer', 'repairer']) // no second repairer, no debugger, no reviewer after the stop
  roundOneOnly(t.out)
  assert.equal(t.armed, null) // the stop really came from the round-2 suite
})

test('a stop in the last round\'s checks is not a repair_limit block', async () => {
  const t = await stopDuringChecks({ extra: { maxRounds: 1 }, armAfter: 'repairer', script: failsThenTries })
  cancelled(t.out)
  assert.deepEqual(t.roles, ['implementer', 'repairer'])
  roundOneOnly(t.out)
  assert.equal(t.armed, null)
})

test('a stop during the final checks ends cancelled', async () => {
  const t = await stopDuringChecks({
    checks: { unit: { command: 'node suite.mjs all', related: 'node suite.mjs related {files}' } },
    armAfter: 'reviewer',
    only: (argv) => argv.includes('all'),
    script: async (role, req) => {
      if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // SLOW_ONLY\n')
      return role === 'reviewer' ? clear : { text: 'done' }
    },
  })
  cancelled(t.out)
  assert.deepEqual(t.roles, ['implementer', 'reviewer']) // no repair round, no debugger
  assert.equal(t.armed, null)
  assert.deepEqual(t.out.history, []) // the final checks' abort is not a round
  assert.ok(!t.out.pendingItems?.length)
  assert.deepEqual(t.out.ladder, { fingerprint: null, rung: 0 }) // no ladder step
})

test('a stop report for a run with no worktree, or one whose folder is gone, says so and never throws', async () => {
  const store = setup()
  const engine = new Engine({ run, store, subagents: fakeSubagents(async () => ({})), roles: () => resolveRoles(catalog) })
  const none = store.save(newRun(store, { sessionId: 's', repo: '/nowhere', goal: 'g' }))
  const a = await engine.stop(none.id, 'cancelled', 'stopped by you')
  assert.match(a.blocked.state, /no worktree yet.*nothing else runs/i)
  const gone = store.save(newRun(store, { sessionId: 's', repo: '/nowhere', goal: 'g' }))
  store.update(gone.id, (x) => { x.worktree = { path: join(tmpdir(), 'ardhan-gone-wt'), branch: 'feat/x' } })
  const b = await engine.stop(gone.id, 'cancelled', 'stopped by you')
  assert.match(b.blocked.state, /ardhan-gone-wt.*feat\/x.*(missing|not readable)/s)
  const other = store.save(newRun(store, { sessionId: 's', repo: '/nowhere', goal: 'g' }))
  assert.equal((await engine.stop(other.id, 'error', 'boom')).blocked.state, undefined) // only a stop by the user reports the tree
})

// B: a check whose command cannot be spawned (checks run without a shell: `VAR=x cmd` is a program named `VAR=x`) is no test failure.
// Every check command the engine starts goes through `calls` (argv and cwd): a base run is one whose cwd is not the run's worktree.
async function configRun(checks, { files, saved, answer } = {}) {
  const repo = await makeRepo({ checks, extra: files ? { files } : {} })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return { text: 'done' } }
    return clear
  })
  const calls = []
  const counting = (argv, opts) => { calls.push({ argv, cwd: opts?.cwd }); return (argv.some((a) => /^(x|b)\.mjs$/.test(a)) && answer?.(argv)) || run(argv, opts) }
  const sent = []
  const engine = new Engine({ run: counting, store, subagents, roles: () => resolveRoles(catalog), notify: (_run, text) => sent.push(text) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), ...saved })
  const out = await engine.execute(r.id, {})
  const checkCalls = calls.filter((c) => c.argv.some((a) => /^(x|b|suite)\.mjs$/.test(a)))
  return { out, subagents, repo, engine, store, id: r.id, sent, checkCalls, baseRuns: () => checkCalls.filter((c) => c.cwd !== out.worktree.path).length }
}

test('a check that cannot start stops the run at once as check_config: no repairer, no debugger, no base run; the detail says how to fix it', async () => {
  const t = await configRun({ unit: 'NOPE_VAR=1 node x.mjs' })
  assert.equal(t.out.stage, 'blocked')
  assert.equal(t.out.blocked.reason, 'check_config', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['implementer'])
  assert.equal(t.checkCalls.length, 1) // the one head check: no base command was started (a fresh run has no saved baseline)
  assert.equal(t.baseRuns(), 0)
  assert.equal(existsSync(join(process.env.ARDHAN_HOME, 'baseline')), false)
  const d = t.out.blocked.detail
  assert.match(d, /check `unit`/)
  assert.ok(d.includes('`NOPE_VAR=1 node x.mjs`'), d)
  assert.match(d, /ENOENT/)
  assert.match(d, /without a shell/)
  assert.ok(d.includes(join(process.env.ARDHAN_HOME, 'projects', `${basename(t.repo)}.json`)), d)
  assert.match(d, /`env VAR=x cmd` instead of `VAR=x cmd`/)
  assert.match(d, /install the missing program/)
})

test('check_config: the command in the detail is redacted', async () => {
  const secret = 'abcdef0123456789abcdef0123'
  const t = await configRun({ unit: `API_TOKEN=${secret} node x.mjs` })
  assert.equal(t.out.blocked.reason, 'check_config')
  assert.ok(!t.out.blocked.detail.includes(secret), t.out.blocked.detail)
  assert.match(t.out.blocked.detail, /API_TOKEN=<REDACTED> node x\.mjs/)
})

test('check_config also stops at the final whole-suite check, after the review, with no repair', async () => {
  const t = await configRun({ unit: 'node suite.mjs', build: { command: 'NOPE_VAR=1 node b.mjs', stage: 'full' } })
  assert.equal(t.out.blocked.reason, 'check_config', JSON.stringify(t.out.blocked))
  assert.match(t.out.blocked.detail, /check `build`/)
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
  assert.equal(t.baseRuns(), 0)
})

test('check_config: after the check entry is fixed, a resume only checks and reviews again, with no new implementer', async () => {
  const t = await configRun({ unit: 'NOPE_VAR=1 node suite.mjs' })
  assert.equal(t.out.blocked.reason, 'check_config')
  writeFileSync(join(t.repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'env NOPE_VAR=1 node suite.mjs' }, maxRounds: 4, lessons: false }))
  const again = await t.engine.execute(t.id, {})
  assert.equal(again.stage, 'ready', JSON.stringify(again.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
})

test('a real failing test that prints ENOENT is still repaired, not a check_config stop', async () => {
  const files = { 'enoent.mjs': "import {readFileSync} from 'node:fs'\nif (readFileSync('app.js', 'utf8').includes('BUG')) { console.log('--- FAIL: TestSpawn'); console.log('Error: spawn foo ENOENT'); process.exit(1) }" }
  const repo = await makeRepo({ checks: { unit: 'node enoent.mjs' }, extra: { files } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return { text: 'fixed' } }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(subagents.calls.filter((c) => c.role === 'repairer').length, 1)
})

// A: real names from one run. The base fails one test; the change run on head fails two more, in the whole suite only.
const JEST_BASE = "ContactForm — Story 2.4 › Save › clears the label when 'None' is picked"
const JEST_NEW = ['ContactForm — Story 2.4 › Save › calls PUT and shows success toast on submit', 'ContactForm — Story 2.4 › Validation › does NOT call PUT when required fields are empty']
// A fake Jest: the full run fails BASE, plus NEW once app.js says NEWFAIL; a run with `-t` fails every selected name (data-dependent tests
// fail when run alone) except those in `passAlone`. `.jest-log` records each run.
const fakeJest = (passAlone = []) => `import {readFileSync, appendFileSync} from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'related') process.exit(0) // the related-tests command of a round passes: only the whole suite fails
const at = args.indexOf('-t')
const ALL = ${JSON.stringify([JEST_BASE, ...JEST_NEW])}
let failing
if (at >= 0) {
  const re = new RegExp(args[at + 1], 'i')
  failing = ALL.filter((n) => re.test(n.replaceAll(' › ', ' '))).filter((n) => !${JSON.stringify(passAlone)}.includes(n))
} else {
  failing = [ALL[0], ...(readFileSync('app.js', 'utf8').includes('NEWFAIL') ? ALL.slice(1) : [])]
}
appendFileSync('.jest-log', (at >= 0 ? 'filtered ' + args[at + 1] : 'all') + '\\n')
console.log('FAIL src/ContactDetail.test.tsx')
for (const n of failing) console.log('  ● ' + n)
console.log('Tests:       ' + failing.length + ' failed, ' + (ALL.length - failing.length) + ' passed, ' + ALL.length + ' total')
process.exit(failing.length ? 1 : 0)`

async function jestRun(passAlone, command = 'node jest.mjs') {
  const repo = await makeRepo({ checks: { unit: command }, extra: { files: { 'jest.mjs': fakeJest(passAlone), '.gitignore': '.suite-log\n.jest-log\n' } } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // NEWFAIL\n'); return { text: 'done' } }
    if (role === 'repairer') return { text: 'These fail on the base too. I changed nothing.' }
    if (role === 'debugger') return { text: 'root cause: app.js line 1' }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  let baseTestRuns = 0
  const baseTests = engine.baseTests.bind(engine)
  engine.baseTests = (...a) => { baseTestRuns++; return baseTests(...a) }
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), baseFailures: { unit: { fp: 'base-fp', names: [JEST_BASE] } }, baseFailuresV: 3 })
  const out = await engine.execute(r.id, {})
  return { out, subagents, baseTestRuns: () => baseTestRuns, roles: subagents.calls.map((c) => c.role) }
}

test('a no-op repair on per-test failures that also fail alone on the base is READY with one repairer call, no debugger (names from a real run)', async () => {
  const t = await jestRun([])
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(t.roles.filter((r) => r === 'repairer').length, 1)
  assert.ok(!t.roles.includes('debugger'), t.roles.join(','))
  const note = t.out.notes.find((n) => /already failing on the base commit \(each fails again when run alone/.test(n.text))
  assert.ok(note, JSON.stringify(t.out.notes))
  for (const n of JEST_NEW) assert.ok(note.text.includes(n), note.text)
  assert.equal(t.baseTestRuns(), 1)
  assert.deepEqual(t.out.baseFailures, { unit: { fp: 'base-fp', names: [JEST_BASE] } }) // the extra names are not stored in the run
})

test('the same holds when the failures come from the final whole-suite run (the related command of each round passes)', async () => {
  const t = await jestRun([], { command: 'node jest.mjs', related: 'node jest.mjs related {files}' })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(t.roles.filter((r) => r === 'repairer').length, 1)
  assert.ok(!t.roles.includes('debugger'), t.roles.join(','))
  assert.equal(t.baseTestRuns(), 1)
})

test('a new failing name that passes when run alone on the base stays a repair item: the ladder runs, the base is run once', async () => {
  const t = await jestRun([JEST_NEW[1]])
  assert.equal(t.out.stage, 'blocked')
  assert.equal(t.out.blocked.reason, 'no_progress', JSON.stringify(t.out.blocked))
  assert.ok(t.roles.includes('debugger'), t.roles.join(','))
  assert.equal(t.baseTestRuns(), 1)
  assert.equal(readdirSync(join(process.env.ARDHAN_HOME, 'baseline')).filter((f) => f.endsWith('.json')).length, 1) // one filtered run, saved
})

test('check_config: a launch error that is no config problem (EMFILE) is no check_config stop, and gets no install-or-edit advice', async () => {
  const t = await configRun({ unit: 'node x.mjs' }, { answer: () => ({ code: 127, stdout: '', stderr: 'spawn node EMFILE', ms: 1, spawnError: 'EMFILE' }) })
  assert.notEqual(t.out.blocked?.reason, 'check_config', JSON.stringify(t.out.blocked))
  assert.ok(!/install the missing program/.test(JSON.stringify(t.out.blocked ?? {})))
})

test('check_config: a secret flag value of the command stays out of the detail and of the phone message (space-separated and =)', async () => {
  for (const flags of ['--password hunter2value', '--api-key=hunter2value', '--token "hunter2 value"']) {
    const t = await configRun({ unit: `missing-tool-xyz ${flags}` })
    assert.equal(t.out.blocked.reason, 'check_config', JSON.stringify(t.out.blocked))
    for (const text of [t.out.blocked.detail, ...t.sent, JSON.stringify(t.store.get(t.id).notes), JSON.stringify(t.store.get(t.id).blocked)]) assert.ok(!/hunter2/.test(text), `${flags}: ${text}`)
    assert.match(t.out.blocked.detail, /--(password|api-key|token)[ =]<REDACTED>/)
    assert.ok(t.sent.length >= 1)
  }
})

test('redactCommand hides the value of a flag that ENDS in a secret word, not of one that only contains it', () => {
  const R = '<REDACTED>'
  const table = [
    ['npx jest --passWithNoTests src/a.test.ts', 'npx jest --passWithNoTests src/a.test.ts'],
    ['vitest run --passWithNoTests --coverage', 'vitest run --passWithNoTests --coverage'],
    ['cmd --authorize-only x', 'cmd --authorize-only x'],
    ['cmd --authorize-only y', 'cmd --authorize-only y'],
    ['cmd --tokenizer x', 'cmd --tokenizer x'],
    ['cmd --secret-key x', `cmd --secret-key ${R}`],
    ['cmd --auth-key x', `cmd --auth-key ${R}`],
    ['cmd --token-value x', `cmd --token-value ${R}`],
    ['cmd --password-file x', `cmd --password-file ${R}`],
    ['cmd --api-key=x', `cmd --api-key=${R}`],
    ['cmd --secretkey x', `cmd --secretkey ${R}`],
    ['cmd --client_secret_id x', `cmd --client_secret_id ${R}`],
    ['cmd --password hunter2x', `cmd --password ${R}`],
    ['cmd --password=hunter2x', `cmd --password=${R}`],
    ['cmd --db-pass x', `cmd --db-pass ${R}`],
    ['cmd --passwd x', `cmd --passwd ${R}`],
    ['cmd --api-key x', `cmd --api-key ${R}`],
    ['cmd --auth-token x', `cmd --auth-token ${R}`],
    ['cmd --secret x', `cmd --secret ${R}`],
  ]
  for (const [input, want] of table) assert.equal(redactCommand(input), want, input)
})

test('check_config: a 600-char command is cut in the phone message, the fix and the project file are not', async () => {
  const t = await configRun({ unit: `NOPE_VAR=1 node x.mjs ${'a'.repeat(600)}` })
  assert.equal(t.out.blocked.reason, 'check_config', JSON.stringify(t.out.blocked))
  const msg = endMessage(t.store.get(t.id))
  assert.match(msg, /env VAR=x cmd/)
  assert.ok(msg.includes(basename(t.repo) + '.json'), msg)
  assert.match(msg, /install the missing program/)
  assert.match(msg, /\(ENOENT\)/)
  assert.ok(!msg.includes('a'.repeat(200)), 'the command is cut')
})

test('check_config: a check named like an Object.prototype key (constructor) is compared with the base as any other', async () => {
  const t = await configRun({ constructor: 'node suite.mjs' }, { saved: { baseFailures: { constructor: { fp: 'x', names: ['TestOld'] } }, baseFailuresV: 3 } })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
})

test('check_config: a fast check that cannot start ends the round at once: a hanging sibling is stopped, not waited for', async () => {
  const files = { 'hang.mjs': 'setInterval(() => {}, 1000)' }
  const t0 = Date.now()
  const t = await configRun({ hang: { command: 'node hang.mjs', stage: 'fast' }, unit: 'NOPE_VAR=1 node x.mjs' }, { files })
  assert.equal(t.out.blocked.reason, 'check_config', JSON.stringify(t.out.blocked))
  assert.ok(Date.now() - t0 < 30_000, `${Date.now() - t0} ms`)
})

// A: the base run uses the script of the BASE commit, not the one of the head. `npm run test` calls `node jest.mjs` (the fake Jest).
async function scriptRun({ base, head }) {
  const manifest = (script) => JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: script } })
  const repo = await makeRepo({ checks: { unit: 'npm run test --silent' }, extra: { files: { 'jest.mjs': fakeJest([]), 'package.json': manifest(base), '.gitignore': '.suite-log\n.jest-log\n' } } })
  const store = setup()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // NEWFAIL\n'); writeFileSync(join(req.cwd, 'package.json'), manifest(head)); return { text: 'done' } }
    if (role === 'repairer') return { text: 'These fail on the base too. I changed nothing.' }
    if (role === 'debugger') return { text: 'root cause: app.js line 1' }
    return clear
  })
  const calls = []
  const spy = (argv, opts) => { if (argv[0] === 'npm') calls.push({ argv, cwd: opts?.cwd }); return run(argv, opts) }
  const engine = new Engine({ run: spy, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), baseFailures: { unit: { fp: 'base-fp', names: [JEST_BASE] } }, baseFailuresV: 3 })
  const out = await engine.execute(r.id, {})
  return { out, roles: subagents.calls.map((c) => c.role), filtered: calls.filter((c) => c.argv.includes('-t') && c.cwd !== out.worktree.path) }
}

test('the filtered base run is built from the base commit script: a head script without the trailing `&& true` does not make a base run of `jest && true` count', async () => {
  const t = await scriptRun({ base: 'node jest.mjs && true', head: 'node jest.mjs' })
  assert.deepEqual(t.filtered, []) // base: the filter would go to `true`, not to Jest: no filtered run at all
  assert.equal(t.out.blocked?.reason, 'no_progress', JSON.stringify(t.out.blocked))
  assert.ok(t.roles.includes('debugger'), t.roles.join(','))
})

test('the filtered base run runs in the base checkout with the pattern as one argv entry after the npm separator, from the base script', async () => {
  const t = await scriptRun({ base: 'node jest.mjs', head: 'node jest.mjs && true' }) // head's own script would not take a filter
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(t.filtered.length, 1)
  const argv = t.filtered[0].argv
  assert.deepEqual(argv.slice(0, 4), ['npm', 'run', 'test', '--silent'])
  assert.deepEqual(argv.slice(4, 6), ['--', '-t'])
  assert.equal(argv.length, 7)
  assert.ok(new RegExp(argv[6], 'i').test(JEST_NEW[0].replaceAll(' › ', ' ')))
  assert.notEqual(t.filtered[0].cwd, t.out.worktree.path)
  assert.notEqual(t.filtered[0].cwd, t.out.repo)
})

// ---------------------------------------------------------------- the Hermes gateway goes away under an agent

const DISCONNECTED = 'Gateway disconnected; turn outcome is unknown. Resume the printed session ID to check whether it completed or was interrupted; do not resend the work.'
/** What the CLI backend hands the engine for one Hermes result line. */
const hermesEnds = (result) => {
  const res = parseResult('hermes', { code: 1, stdout: JSON.stringify({ type: 'result', text: '', tokens: { input: 100, output: 10 }, ...result }), stderr: '', route: { provider: 'claude', model: 'claude-sonnet-5-5' } })
  return { ...res, stopReason: res.ok ? 'completed' : 'error' }
}
const gatewayDown = (error = DISCONNECTED) => hermesEnds({ exit_code: 1, error })
const answered = () => ({ ok: true, text: 'done', structured: clear.structured })
const writeApp = (cwd, text = 'export const a = 2\n') => writeFileSync(join(cwd, 'app.js'), text)

/** A repo, a run and an engine whose agents are `backend(args, n)`; `n` counts the calls of that role. */
async function gatewayRun(backend, deps = { gatewayWaits: [0, 0] }) {
  const repo = await makeRepo()
  const store = setup()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a)
    return backend(a, calls.filter((c) => c.role === a.role).length)
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog), ...deps })
  const id = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' })).id
  return { repo, store, engine, id, calls, roles: () => calls.map((c) => c.role), execute: () => engine.execute(id, {}) }
}

test('gateway lost: a repairer cut off mid-repair is started again in the same round and worktree, with no debugger and no extra round', async () => {
  let seen
  const t = await gatewayRun(async (a, n) => {
    if (a.role === 'implementer') { writeApp(a.cwd, 'export const a = 2 // BUG\n'); return answered() }
    if (a.role === 'repairer' && n === 1) {
      writeApp(a.cwd)
      await git(run, a.cwd, ['commit', '-qam', 'half of the repair'])
      writeFileSync(join(a.cwd, 'wip.js'), 'export const wip = 1\n')
      return gatewayDown()
    }
    if (a.role === 'repairer') {
      seen = { log: (await git(run, a.cwd, ['log', '--format=%s'])).stdout, status: (await git(run, a.cwd, ['status', '--porcelain'])).stdout.trim() }
      return { ...answered(), usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 } }
    }
    return answered()
  })
  const out = await t.execute()
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(t.roles(), ['implementer', 'repairer', 'repairer', 'reviewer'])
  const [, first, second] = t.calls
  assert.equal(second.cwd, first.cwd)
  assert.match(seen.log, /half of the repair/)
  assert.equal(seen.status, '?? wip.js')
  assert.deepEqual(out.history.map((h) => h.round), [1, 2])
  assert.ok(Object.values(out.counts).every((n) => n === 1), JSON.stringify(out.counts))
  assert.ok(second.prompt.startsWith(first.prompt))
  assert.match(second.prompt.slice(first.prompt.length), /cut off.*`git log`.*`git status`/s)
  assert.equal(out.notes.filter((n) => /^repairer was cut off \(.*Gateway disconnected.*in 0 s \(try 2 of 3\)/.test(n.text)).length, 1, JSON.stringify(out.notes))
  const records = out.agents.filter((a) => a.role === 'repairer')
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'done')
  assert.equal(out.usage.input, 105) // the lost attempt and the one that answered
  assert.equal(out.usage.output, 17)
})

test('gateway lost: an implementer in round 1 and a reviewer in review are started again; the tester is not', async () => {
  const t = await gatewayRun(async (a, n) => {
    if (a.role === 'implementer' && n === 1) { // cut off after it had committed everything
      writeApp(a.cwd)
      await git(run, a.cwd, ['commit', '-qam', 'a=2'])
      return gatewayDown()
    }
    if (a.role === 'reviewer' && n === 1) return hermesEnds({ exit_code: 130, interrupted: true })
    if (a.role === 'tester') return gatewayDown()
    return answered()
  })
  const out = await t.execute()
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(t.roles(), ['implementer', 'implementer', 'reviewer', 'reviewer'])
  assert.deepEqual(out.history.map((h) => h.round), [1])
  assert.ok(!out.notes.some((n) => /asking it once more/.test(n.text)))
  t.calls.length = 0
  const res = await t.engine.agent(t.id, 'tester', 'tester', { cwd: out.worktree.path, prompt: 'p' })
  assert.equal(res.ok, false)
  assert.deepEqual(t.roles(), ['tester'])
})

test('gateway lost: two retries, then the run blocks as agent_failed with the gateway\'s own text; a resume works once it is back', async () => {
  const { GATEWAY_WAITS } = await import('../src/engine.js')
  assert.deepEqual(GATEWAY_WAITS, [30_000, 120_000])
  let up = false
  const t = await gatewayRun(async (a) => {
    if (!up) return gatewayDown('Gateway draining: an update is paused')
    if (a.role === 'implementer') writeApp(a.cwd)
    return answered()
  })
  const out = await t.execute()
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'agent_failed', JSON.stringify(out.blocked))
  assert.equal(out.blocked.detail, 'hermes failed: Gateway draining: an update is paused')
  assert.deepEqual(t.roles(), ['implementer', 'implementer', 'implementer'])
  assert.equal(t.calls[2].prompt, t.calls[1].prompt) // one note, not one per try
  up = true
  t.store.update(t.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null }) // what `ardhan resume` does
  assert.equal((await t.execute()).stage, 'ready')
})

test('gateway lost: ardhan stop during the wait ends the run as cancelled at once, with no further agent', async () => {
  const t = await gatewayRun(async () => gatewayDown(), {}) // the default waits
  const emit = t.store.emit.bind(t.store)
  let stopped
  t.store.emit = (e) => { emit(e); if (e.type === 'note' && / was cut off /.test(e.text)) setImmediate(() => { stopped = Date.now(); t.engine.cancel(t.id) }) }
  const out = await t.execute()
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked))
  assert.equal(out.blocked.detail, 'stopped by you')
  assert.ok(Date.now() - stopped < 25_000, `${Date.now() - stopped} ms: the 30 s wait was not ended`) // timed from the stop: making the worktree is slow on some hosts
  assert.deepEqual(t.roles(), ['implementer'])
  assert.ok(out.notes.some((n) => /in 30 s \(try 2 of 3\)/.test(n.text)), JSON.stringify(out.notes))
  assert.equal(out.agents[0].status, 'cancelled')
  assert.equal(out.usage.input, 100)
})

test('gateway lost: ardhan stop while a planner waits (no signal, only the record is marked) ends the wait at once and starts no further planner', async () => {
  const t = await gatewayRun(async () => gatewayDown(), { gatewayWaits: [0, 60_000] })
  const emit = t.store.emit.bind(t.store)
  let stopped
  // a little later, so the stop lands inside the second wait and not before it
  t.store.emit = (e) => { emit(e); if (e.type === 'note' && / \(try 3 of 3\)/.test(e.text)) setTimeout(() => { stopped = Date.now(); t.store.update(t.id, (x) => { x.stage = 'cancelled' }) }, 50) }
  await assert.rejects(t.engine.plan(t.id), /was stopped/)
  assert.ok(Date.now() - stopped < 20_000, `${Date.now() - stopped} ms: the 60 s wait was not ended`)
  assert.deepEqual(t.roles(), ['planner', 'planner'])
  assert.equal(t.store.get(t.id).agents[0].status, 'cancelled')
})

test('gateway lost: an agent Ardhan stopped, stalled or timed out is not started again by this path', async () => {
  let stopReason
  const t = await gatewayRun(async () => ({ ...gatewayDown(), stopReason }))
  const wt = await t.engine.worktree(t.id)
  for (stopReason of ['cancelled', 'stalled', 'timeout']) {
    t.calls.length = 0
    const res = await t.engine.agent(t.id, 'implementer', 'implementer', { cwd: wt.path, prompt: 'p' })
    assert.equal(res.stopReason, stopReason)
    assert.equal(t.calls.length, 1, stopReason)
  }
})

test('gateway lost: a usage limit on the retry pauses the run', async () => {
  const t = await gatewayRun(async (a, n) => (n === 1 ? gatewayDown() : hermesEnds({ exit_code: 1, error: "You've hit your usage limit (429)" })))
  const out = await t.execute()
  assert.equal(out.stage, 'paused', JSON.stringify(out.blocked))
  assert.deepEqual(t.roles(), ['implementer', 'implementer'])
})

test('gateway lost: a reviewer still cut off after its retries is asked once more, then the run blocks as unverified', async () => {
  const t = await gatewayRun(async (a) => {
    if (a.role === 'reviewer') return gatewayDown()
    writeApp(a.cwd)
    return answered()
  })
  const out = await t.execute()
  assert.equal(out.blocked?.reason, 'unverified', JSON.stringify(out.blocked))
  assert.match(out.blocked.detail, /Gateway disconnected/)
  assert.equal(t.roles().filter((r) => r === 'reviewer').length, 6)
  assert.equal(t.roles().filter((r) => r === 'implementer').length, 1)
})

test('gateway lost: team tasks cut off together are each started again in their own worktree', async () => {
  const lost = new Set()
  const t = await gatewayRun(async (a) => {
    if (lost.has(a.cwd)) return answered()
    lost.add(a.cwd)
    return gatewayDown()
  })
  t.store.update(t.id, (x) => { x.tasks = [{ id: 'T1', files: ['app.js'] }, { id: 'T2', files: ['b.js'] }] })
  const wt = await t.engine.worktree(t.id)
  const base = (await git(run, wt.path, ['rev-parse', 'HEAD'])).stdout.trim()
  const trees = [await t.engine.taskWorktree(t.id, 'T1', base), await t.engine.taskWorktree(t.id, 'T2', base)]
  const results = await Promise.all(trees.map((tw, i) => t.engine.agent(t.id, 'implementer', 'implementer', { cwd: tw.path, prompt: 'p' }, `T${i + 1}`)))
  assert.deepEqual(results.map((r) => r.ok), [true, true])
  for (const tw of trees) assert.equal(t.calls.filter((c) => c.cwd === tw.path).length, 2)
})

test('gateway lost: the Claude fallback of a quota-hit GPT agent is started again too', async () => {
  const t = await gatewayRun(async (a, n) => {
    if (a.route.provider === 'codex') return { ok: false, text: '', stopReason: 'error', error: 'codex failed: usage limit reached' }
    return n === 2 ? gatewayDown() : answered()
  })
  const res = await t.engine.agent(t.id, 'cross-check', { provider: 'codex', model: 'gpt-6.1-sol' }, { cwd: t.repo, prompt: 'p' })
  assert.equal(res.ok, true, res.error)
  assert.deepEqual(t.calls.map((c) => c.route.provider), ['codex', 'claude', 'claude'])
})

test('gateway lost: a retry that throws does not bill the lost attempt twice', async () => {
  const t = await gatewayRun(async (a, n) => {
    if (n === 1) return gatewayDown()
    throw new Error('backend exploded')
  })
  await assert.rejects(t.engine.agent(t.id, 'implementer', 'implementer', { cwd: t.repo, prompt: 'p' }), /backend exploded/)
  const out = t.store.get(t.id)
  assert.equal(out.usage.input, 100)
  assert.equal(out.agents[0].status, 'failed')
})
