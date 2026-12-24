// An environment fix clears a check failure: dependencies are installed again when the lockfile or a manifest changed
// (stamp compare), and a stuck check is run again once on resume and once after a repair round that changed nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, appendFileSync, rmSync, lstatSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, freshAttempts } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const clear = { structured: { ready: true, summary: 'looks right', findings: [] } }
const finding = { structured: { ready: false, summary: 'not done', findings: [{ severity: 'MAJOR', title: 'needs another package', file: 'app.js', line: 1, detail: 'x' }] } }

// Fails only when the change is there (a = 2) and node_modules/.ok is missing (a git-ignored file: the environment).
const CHECK = `import {readFileSync, existsSync, appendFileSync} from 'node:fs'
appendFileSync('.check-log', 'x\\n')
if (readFileSync('app.js', 'utf8').includes('a = 2') && !existsSync('node_modules/.ok')) { console.log('--- FAIL: TestEnv'); process.exit(1) }`

async function makeRepo({ pkg = false, config = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-envre-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  await git(run, dir, ['config', 'core.autocrlf', 'false']) // else a win32 worktree checks the lockfile out with CRLF and differs from the main checkout's
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), CHECK)
  writeFileSync(join(dir, '.gitignore'), '.check-log\nnode_modules\n')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, ...config }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text)
  if (pkg) {
    writeFileSync(join(dir, 'package.json'), '{"name":"x","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n')
    writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n')
  }
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function fakeSubagents(script) {
  const calls = []
  return {
    calls,
    of: (role) => calls.filter((c) => c.role === role),
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      calls.push({ role, cwd: spec.request.cwd, prompt: spec.request.prompt[0].text })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: answer.stopReason ?? 'completed', diagnostic: answer.error, output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

/** The real runner, except an install: it is recorded (and only makes the folder). */
function recordingRunner({ ok = false } = {}) {
  const installs = []
  const rec = async (argv, opts = {}) => {
    const [cmd, ...rest] = argv[0] === 'cmd' && argv[3] === '/c' ? argv.slice(4) : argv // win32: `cmd /d /s /c npm ci …`
    if (cmd === 'npm' && rest[0] === 'ci') {
      installs.push(opts.cwd)
      mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true })
      if (ok) writeFileSync(join(opts.cwd, 'node_modules', '.ok'), '')
      return { code: 0, stdout: '', stderr: '', ms: 0, timedOut: false }
    }
    return run(argv, opts)
  }
  return { rec, installsIn: (dir) => installs.filter((d) => d === dir).length }
}

function setup(subagents, repo, runner = run) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  return { store, engine, id: r.id }
}

/** What `ardhan resume` does for a blocked run (bin/ardhan.mjs), with an optional note. */
const resume = (t, note) => t.store.update(t.id, (x) => {
  freshAttempts(x)
  if (note) x.pendingItems = [...(x.pendingItems ?? []), { fp: `note:${Date.now()}`, text: `The user says: ${note}` }]
  delete x.blocked
  x.outcome = null
})

const writeA2 = (req) => writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')

test('AC1: a commit that changes the lockfile before a resume installs again before the checks', async () => {
  const repo = await makeRepo({ pkg: true })
  const { rec, installsIn } = recordingRunner()
  let limited = true
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); mkdirSync(join(req.cwd, 'node_modules'), { recursive: true }); writeFileSync(join(req.cwd, 'node_modules', '.ok'), ''); return {} }
    if (role === 'reviewer') return n === 1 ? finding : clear
    if (role === 'repairer' && limited) return { stopReason: 'error', error: "You've hit your usage limit (429)" }
    return role === 'security-reviewer' ? clear : {}
  })
  const t = setup(subagents, repo, rec)
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'paused')
  const wt = first.worktree.path
  assert.equal(installsIn(wt), 1) // the worktree had none
  writeFileSync(join(wt, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n')
  await git(run, wt, ['commit', '-qam', 'update the lockfile'])
  limited = false
  const second = await t.engine.execute(t.id, {})
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked))
  assert.equal(installsIn(wt), 2)
})

test('AC1: a repairer changing package.json in round 2, no item mentioning "lock", installs before the checks', async () => {
  const repo = await makeRepo({ pkg: true })
  const { rec, installsIn } = recordingRunner()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); mkdirSync(join(req.cwd, 'node_modules'), { recursive: true }); writeFileSync(join(req.cwd, 'node_modules', '.ok'), ''); return {} }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'package.json'), PKG_B); return {} }
    return role === 'reviewer' && n === 1 ? finding : clear
  })
  const t = setup(subagents, repo, rec)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.ok(!out.history.some((h) => (h.texts ?? []).some((x) => /lock/i.test(x))))
  assert.equal(installsIn(out.worktree.path), 2) // the first one, and one for the new manifest
})

test('AC1: nothing changed in the lockfile or manifests: no second install', async () => {
  const repo = await makeRepo({ pkg: true })
  const { rec, installsIn } = recordingRunner()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); mkdirSync(join(req.cwd, 'node_modules'), { recursive: true }); writeFileSync(join(req.cwd, 'node_modules', '.ok'), ''); return {} }
    if (role === 'repairer') { appendFileSync(join(req.cwd, 'app.js'), '// tweak\n'); return {} }
    return n === 1 ? finding : clear
  })
  const t = setup(subagents, repo, rec)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(subagents.of('repairer').length, 1) // a second round did run
  assert.equal(installsIn(out.worktree.path), 1)
  resume(t) // a resume with the same files: still no install
  assert.equal((await t.engine.execute(t.id, {})).stage, 'ready')
  assert.equal(installsIn(out.worktree.path), 1)
})

/** An implementer that sets a = 2 (the check then needs node_modules/.ok); a repairer that changes no tracked file and fixes the environment once `env.fixed`. */
function envScript(env) {
  return async (role, req) => {
    if (role === 'implementer') { writeA2(req); return {} }
    if (role === 'repairer') {
      if (env.fixed) { mkdirSync(join(req.cwd, 'node_modules'), { recursive: true }); writeFileSync(join(req.cwd, 'node_modules', '.ok'), '') }
      return { text: 'The failure is the environment, not the code. I changed no tracked file.' }
    }
    if (role === 'debugger') return { text: 'root cause: node_modules/.ok is missing' }
    return clear
  }
}

const checkRuns = (wt) => readFileSync(join(wt, '.check-log'), 'utf8').trim().split('\n').length

/** A run blocked by a check that only the environment can fix. */
async function blockedRun() {
  const env = { fixed: false }
  const subagents = fakeSubagents(envScript(env))
  const t = { ...setup(subagents, await makeRepo()), env, subagents }
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  assert.ok(first.pendingItems.length && first.pendingItems.every((i) => i.fp.startsWith('check:')))
  return { t, first }
}

test('AC4: a repair round that fixes only a git-ignored file: the checks run again on the tree, no no-op counted, READY', async () => {
  const env = { fixed: true }
  const subagents = fakeSubagents(envScript(env))
  const t = setup(subagents, await makeRepo())
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer'])
  assert.equal(out.history.filter((h) => h.recheck).length, 1)
  assert.equal(checkRuns(out.worktree.path), 2) // round 1, then the re-check
  assert.ok(!out.history.some((h) => h.noop && !h.recheck)) // the no-op was not counted
})

test('AC5: checks that still fail after the one re-check end BLOCKED no_progress; the re-check is once per tree', async () => {
  const { first } = await blockedRun()
  assert.equal(first.blocked.reason, 'no_progress')
  const rechecks = first.history.filter((h) => h.recheck)
  assert.equal(rechecks.length, 1)
  assert.ok(first.history.filter((h) => h.noop && !h.recheck).length >= 1) // a later no-op on the same tree is counted
})

test('AC2: a run blocked on failing checks only, resumed without a note after the env fix: checks only, no repairer, READY', async () => {
  const { t, first } = await blockedRun()
  const repairs = t.subagents.of('repairer').length
  mkdirSync(join(first.worktree.path, 'node_modules'), { recursive: true })
  writeFileSync(join(first.worktree.path, 'node_modules', '.ok'), '') // the user fixed the environment
  resume(t)
  const second = await t.engine.execute(t.id, {})
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked))
  assert.equal(t.subagents.of('repairer').length, repairs)
})

test('AC3: the same run resumed with a note: the repairer gets the note; no change from it → checks run again → READY', async () => {
  const { t } = await blockedRun()
  const repairs = t.subagents.of('repairer').length
  t.env.fixed = true // from now on the repairer fixes the environment
  resume(t, 'node_modules was stale, try again')
  const second = await t.engine.execute(t.id, {})
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked))
  assert.equal(t.subagents.of('repairer').length, repairs + 1)
  assert.match(t.subagents.of('repairer').at(-1).prompt, /node_modules was stale, try again/)
  assert.ok(second.history.some((h) => h.recheck && h.round > 2))
})

const PKG_A = '{"name":"x","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n'
// another manifest with the same dependencies: a new one without a lockfile change is a SEC-DEP item of its own
const PKG_B = '{"name":"x","version":"1.0.1","dependencies":{"left-pad":"1.3.0"}}\n'

test('AC1: linked node_modules, manifest changed with the same lockfile: a real install, not a relink', async () => {
  const repo = await makeRepo({ pkg: true })
  mkdirSync(join(repo, 'node_modules')) // the main checkout's install, which the worktree links
  writeFileSync(join(repo, 'node_modules', '.ok'), '')
  const { rec, installsIn } = recordingRunner({ ok: true })
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); return {} }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'package.json'), PKG_B); return {} }
    return role === 'reviewer' && n === 1 ? finding : clear
  })
  const t = setup(subagents, repo, rec)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  assert.equal(installsIn(wt), 1)
  assert.ok(!lstatSync(join(wt, 'node_modules')).isSymbolicLink())
})

// Fails with a module-resolution error ABOVE 70 lines of diagnostics (so the 60-line display tail loses it) while node_modules is a link.
const LINKED = `import {lstatSync, appendFileSync} from 'node:fs'
appendFileSync('.check-log', 'x\\n')
if (lstatSync('node_modules').isSymbolicLink()) { console.log("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'"); for (let i = 0; i < 70; i++) console.log('diagnostic ' + i); process.exit(1) }`
const linkedRun = (repo, wt) => readFileSync(join(wt, '.check-log'), 'utf8').split('\n').filter(Boolean).length

async function linkedCase(config) {
  const repo = await makeRepo({ pkg: true, config, files: { 'linked.mjs': LINKED } })
  mkdirSync(join(repo, 'node_modules')) // the main checkout's install, which the worktree links
  writeFileSync(join(repo, 'node_modules', '.ok'), '')
  const { rec, installsIn } = recordingRunner({ ok: true })
  const subagents = fakeSubagents(async (role, req) => { if (role === 'implementer') { writeA2(req); return {} } return clear })
  const t = setup(subagents, repo, rec)
  const out = await t.engine.execute(t.id, {})
  return { out, installs: installsIn(out.worktree.path), runs: linkedRun(repo, out.worktree.path), subagents }
}

test('AC7: a module error above the 60-line display tail still triggers one install and one rerun on a linked node_modules', async () => {
  const { out, installs, runs, subagents } = await linkedCase({ checks: { unit: 'node linked.mjs' } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(installs, 1)
  assert.equal(runs, 2)
  assert.equal(subagents.of('repairer').length, 0)
})

test('AC7: a module error in a full-stage check triggers one install and one rerun, not a repair', async () => {
  const { out, installs, runs, subagents } = await linkedCase({ checks: { unit: 'node -e 0', build: { command: 'node linked.mjs', stage: 'full' } } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(installs, 1)
  assert.equal(runs, 2)
  assert.equal(subagents.of('repairer').length, 0)
})

// A workspace's packages need their own installed node_modules: the worktree gets a real install, never the main checkout's link.
const WORKSPACES = {
  'package.json workspaces': { 'package.json': '{"name":"x","version":"1.0.0","workspaces":["packages/a"],"dependencies":{"left-pad":"1.3.0"}}\n', 'package-lock.json': '{"lockfileVersion":3}\n' },
  'pnpm-workspace.yaml': { 'package.json': PKG_A, 'package-lock.json': '{"lockfileVersion":3}\n', 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' },
}
for (const [name, files] of Object.entries(WORKSPACES)) {
  test(`workspace (${name}): same lockfile as the main checkout: a real install in the worktree, no link, READY`, async () => {
    const repo = await makeRepo({ files })
    mkdirSync(join(repo, 'node_modules')) // the main checkout's install, which a non-workspace worktree would link
    writeFileSync(join(repo, 'node_modules', '.ok'), '')
    const { rec, installsIn } = recordingRunner({ ok: true })
    const subagents = fakeSubagents(async (role, req) => { if (role === 'implementer') { writeA2(req); return {} } return clear })
    const t = setup(subagents, repo, rec)
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
    const wt = out.worktree.path
    assert.ok(!lstatSync(join(wt, 'node_modules')).isSymbolicLink())
    assert.equal(installsIn(wt), 1)
  })
}

test('AC1: manifests A → B → A installs each time (a stamp installed before is not skipped)', async () => {
  const repo = await makeRepo({ pkg: true })
  const { rec, installsIn } = recordingRunner({ ok: true })
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); return {} }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'package.json'), n === 1 ? PKG_B : PKG_A); return {} }
    return role === 'reviewer' && n <= 2 ? finding : clear
  })
  const t = setup(subagents, repo, rec)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(subagents.of('repairer').length, 2)
  assert.equal(installsIn(out.worktree.path), 3) // A, B, A again
})

test('AC1: node_modules deleted after an install of the same stamp is installed again', async () => {
  const repo = await makeRepo({ pkg: true })
  const { rec, installsIn } = recordingRunner({ ok: true })
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); return {} }
    if (role === 'repairer') { rmSync(join(req.cwd, 'node_modules'), { recursive: true, force: true }); appendFileSync(join(req.cwd, 'app.js'), '// tweak\n'); return {} }
    return n === 1 ? finding : clear
  })
  const t = setup(subagents, repo, rec)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(installsIn(out.worktree.path), 2)
  assert.ok(existsSync(join(out.worktree.path, 'node_modules', '.ok')))
})

test('AC2: a paused run resumes at its repair, not at a checks-only round that would count the failure again', async () => {
  let limited = false
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeA2(req); return {} }
    if (role === 'repairer') {
      if (n === 3 && !limited) { limited = true; return { stopReason: 'error', error: "You've hit your usage limit (429)" } }
      if (n >= 3) { mkdirSync(join(req.cwd, 'node_modules'), { recursive: true }); writeFileSync(join(req.cwd, 'node_modules', '.ok'), ''); return {} }
      appendFileSync(join(req.cwd, 'app.js'), `// try ${n}\n`) // a tracked change each round: no no-op, no re-check
      return {}
    }
    if (role === 'debugger') return { text: 'root cause: node_modules/.ok is missing' }
    return clear
  })
  const t = setup(subagents, await makeRepo())
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'paused')
  assert.equal(Math.max(...Object.values(t.engine.unitState(t.id, 'run').counts)), 3) // the escalate rung is next
  const second = await t.engine.execute(t.id, {}) // no resume reset: a paused run keeps its counts
  assert.equal(second.stage, 'ready', JSON.stringify(second.blocked))
  assert.equal(subagents.of('repairer').length, 4) // the paused call, and the one on resume
})
