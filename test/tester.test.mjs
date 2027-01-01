// The tester lane of the run review stage: a Sonnet tester runs the spec's `## Real test` cases beside the reviewers, on a port and
// with data of its own; the engine turns its manifest into the proof report and its failed cases into repair items; later rounds
// re-run only the cases the repair can have changed. A fake `runAgent` plays every role (the pattern of review-specialists.test.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, linkSync } from 'node:fs'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, basename, resolve, sep } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, sha256, testDbName, freshAttempts } from '../src/engine.js'
import { takeLock, releaseLock } from '../src/lock.js'
import { Store, newRun, parseCriteria, realTestCases } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { proofDir } from '../src/proof-report.js'
import { appMapFile } from '../src/checks.js'
import { tasksOf } from '../src/team.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const SPEC = `# Set a
## Goal
set a to 2
## Acceptance criteria
- [ ] AC1: a is 2
## Scope
- In: app.js
## Real test
### Show a
- AC1 · CLI (node app.js) · input: run it · expected: prints 2
- AC1 · browser · input: open the page · expected: the page shows 2
`
const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text) } }
const logged = (out, re) => out.notes.some((n) => re.test(n.text))
const major = (title, file = 'app.js') => ({ severity: 'MAJOR', title, file, line: 1, detail: `${title} detail` })
const report = (role, findings = []) => ({ ready: !findings.some((f) => f.severity !== 'MINOR'), summary: `${role} said`, criteria: role === 'reviewer' || role === 'cross-check' ? [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }] : [], findings })
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')

async function makeRepo(config = {}, seed) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-tester-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  put(dir, { 'check.mjs': 'process.exit(0)', 'app.js': 'export const a = 1\n', ...seed })
  put(dir, { '.ardhan/project.json': JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'off', ...config }) })
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

/** What the tester's prompt hands it: the keys of its cases and its own resources. */
const given = (prompt) => ({
  keys: [...prompt.matchAll(/^- (AC\d+#\d+) · flow:/gm)].map((m) => m[1]),
  port: Number(/on port (\d+)/.exec(prompt)[1]),
  dataDir: /Data folder: (\S+) \(outside/.exec(prompt)[1],
  db: /Database: (\S+)\./.exec(prompt)[1],
  evidence: /Evidence folder: (\S+)/.exec(prompt)[1],
})

/**
 * A run on a fresh repo with a fake `runAgent`. The implementer writes `files`; the repairer is `repair(args, n, run)`; a reviewer answers
 * `answer(role, n)`; the tester answers `tester(info, n, args)` with { status, ... } per case key (a `fail` or `not-run` verdict) or `false`
 * for a result it did not write, and by default writes a `pass` manifest with a screenshot per case. A case verdict `null` leaves it
 * out of the manifest (not finished); `cut` is the answer given instead of a result after the manifest is written. `expect`: the roles whose answers wait
 * for each other's start in the first round.
 */
async function setup({ config, seed, files = { 'app.js': 'export const a = 2\n' }, repair, answer = (role) => report(role), tester = () => ({}), spec = SPEC, expect, manifest, learn } = {}) {
  const repo = await makeRepo(config, seed)
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const calls = []
  const events = []
  const seen = new Set()
  let release
  const allStarted = new Promise((r) => { release = r })
  let held = false
  let id
  const runAgent = async (a) => {
    const n = calls.filter((c) => c.role === a.role).length + 1
    calls.push({ role: a.role, n, prompt: a.prompt, cwd: a.cwd, model: a.route.model, effort: a.effort, addDirs: a.addDirs, dataDir: a.dataDir, readOnly: a.readOnly })
    if (a.role === 'implementer') { put(a.cwd, files); return { ok: true, text: 'done', model: a.route.model } }
    if (a.role === 'repairer') return { ok: true, text: (await repair?.(a, n, store.get(id))) ?? 'done', model: a.route.model }
    events.push(`start:${a.role}`)
    if (expect) {
      seen.add(a.role)
      if (expect.every((r) => seen.has(r))) release()
      if (n === 1 && !(await Promise.race([allStarted.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000).unref())]))) held = true
    }
    if (a.role === 'tester') {
      const info = given(a.prompt)
      const verdicts = (await tester(info, n, a)) ?? {}
      events.push('answer:tester')
      if (verdicts.ok === false) return verdicts
      if (verdicts.nofile) return { ok: true, text: '', structured: { summary: 'ran', manifest: join(info.evidence, 'manifest.json') }, model: a.route.model } // it answered but wrote no manifest
      mkdirSync(info.evidence, { recursive: true })
      const all = realTestCases(spec)
      const flows = {}
      for (const key of info.keys) {
        const c = all.find((x) => x.key === key)
        const v = verdicts[key] === undefined ? { status: 'pass' } : verdicts[key]
        if (v === null) continue
        const file = `shot-${key.replace('#', '-')}.png`
        const media = v.status === 'not-run' ? [] : [{ path: `tester/${basename(info.evidence)}/${file}`, caption: key }]
        if (media.length) writeFileSync(join(info.evidence, file), PNG)
        ;(flows[c.flow] ??= []).push({ criterion: c.id, surface: c.surface, input: c.input, expected: c.expected, actual: v.actual ?? (v.status === 'pass' ? c.expected : 'something else'), reason: v.reason, status: v.status, media })
      }
      const doc = manifest ? manifest(info, flows) : { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) }
      writeFileSync(join(info.evidence, 'manifest.json'), typeof doc === 'string' ? doc : JSON.stringify(doc))
      if (verdicts.cut) return typeof verdicts.cut === 'function' ? verdicts.cut(a) : verdicts.cut
      return { ok: true, text: '', structured: { summary: 'ran', manifest: join(info.evidence, 'manifest.json') }, model: a.route.model }
    }
    events.push(`answer:${a.role}`)
    const res = await answer(a.role, n, a)
    return res?.ok === false ? res : { ok: true, text: '', structured: res, model: a.route.model }
  }
  const sent = [] // the phone messages
  // `learn`: the text a stubbed learn prints (the real learn is never run); without it no learnExe is wired
  const runner = learn ? async (argv, opts) => (argv[0] === 'learn' ? { code: 0, stdout: learn, stderr: '', ms: 1 } : run(argv, opts)) : run
  const engine = new Engine({ run: runner, store, runAgent, roles: () => resolveRoles(catalog), notify: (r, text) => sent.push(text), ...(learn && { learnExe: () => 'learn' }) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }), spec: { title: 'Set a', text: spec, sha256: sha256(spec) }, criteria: parseCriteria(spec) })
  id = r.id
  const of = (role) => calls.filter((c) => c.role === role)
  return { repo, store, engine, calls, events, sent, id, of, roles: () => calls.map((c) => c.role), held: () => held, proof: () => proofDir(id) }
}

const bump = (a) => put(a.cwd, { 'app.js': `export const a = ${Math.random()}\n` })
const merged = (t) => JSON.parse(readFileSync(join(t.proof(), 'manifest.json'), 'utf8'))
const casesOf = (t) => merged(t).flows.flatMap((f) => f.cases)
/** A run that ended with cases left to the main chat waits in `review` with a `mainChat` marker: never `ready`, no ship preview. */
const waits = (out) => {
  assert.equal(out.stage, 'review', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.outcome, 'WAITING')
  assert.ok(out.mainChat?.cases.length > 0, JSON.stringify(out.mainChat))
  assert.equal(out.ready, undefined)
  assert.equal(out.shipPreview, undefined)
}

// ---------------------------------------------------------------- AC1 the gate and the lane order

test('lane order: the tester, the code reviewer, security and the cross-check start before any returns; UI and UX start after the tester answers', async () => {
  const want = ['tester', 'reviewer', 'security-reviewer', 'cross-check']
  const t = await setup({ config: { crossCheck: 'always' }, files: { 'auth/Login.tsx': 'export const L = 1\n' }, expect: want })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.held(), false, 'an answer came before every lane had started')
  const firstAnswer = t.events.findIndex((e) => e.startsWith('answer:'))
  assert.deepEqual(t.events.slice(0, firstAnswer).sort(), want.map((r) => `start:${r}`).sort())
  assert.ok(t.events.indexOf('start:ui-reviewer') > t.events.indexOf('answer:tester'), 'UI starts after the tester answered')
  assert.ok(t.events.indexOf('start:ux-reviewer') > t.events.indexOf('answer:tester'), 'UX starts after the tester answered')
  assert.equal(t.of('tester')[0].model, 'claude-sonnet-5-5')
  assert.equal(t.of('tester')[0].effort, 'medium')
  assert.deepEqual(out.steps.filter((s) => s.key === 'tester').map((s) => s.label), ['Real test'])
})

test('no `## Real test` case: no tester, and UI and UX start with the others as before', async () => {
  const none = SPEC.split('## Real test')[0]
  const t = await setup({ spec: none, files: { 'ui/Button.tsx': 'export const B = 1\n' }, expect: ['reviewer', 'ui-reviewer', 'ux-reviewer'] })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.held(), false)
  assert.equal(t.of('tester').length, 0)
  assert.equal(out.tester, undefined)
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
})

test('the tester is given the acceptance criteria its cases belong to, so a requirement the case text lacks is visible; other criteria are not', async () => {
  const spec = SPEC.replace('- [ ] AC1: a is 2', '- [ ] AC1: a is 2 and Cancel keeps the row\n- [ ] AC2: unrelated rule')
  const t = await setup({ spec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const prompt = t.of('tester')[0].prompt
  assert.match(prompt, /- AC1: a is 2 and Cancel keeps the row/)
  assert.doesNotMatch(prompt, /AC2: unrelated rule/)
})

test('the tester is given the user\'s resume-note decisions, so a case the decision overrides is judged by the decision', async () => {
  const t = await setup()
  t.store.update(t.id, (x) => { x.corrections = [{ kind: 'note', text: 'shutdown drops a date with fewer than 5 held', stage: 'review', at: Date.now() }] })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const prompt = t.of('tester')[0].prompt
  assert.match(prompt, /`{4,}decisions\n- shutdown drops a date with fewer than 5 held\n`{4,}/)
  assert.match(prompt, /the decision wins/)
})

test('the tester gets the whole text of a criterion, its indented sub-bullet lines too', async () => {
  const spec = SPEC.replace('- [ ] AC1: a is 2', '- [ ] AC1: a is 2\n    - Cancel keeps the row\n    - the popup stays at 320px wide\n- [ ] AC2: unrelated rule')
  const t = await setup({ spec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const prompt = t.of('tester')[0].prompt
  assert.match(prompt, /- AC1: a is 2\n\s+- Cancel keeps the row\n\s+- the popup stays at 320px wide/)
  assert.doesNotMatch(prompt, /AC2: unrelated rule/)
})

test('a team run: the tester runs once on the whole branch, never on a task unit', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a.role)
    if (a.role === 'implementer') { put(a.cwd, /Your task: T1/.test(a.prompt) ? { 'src/b.js': 'export const b = 1\n' } : { 'src/c.js': 'export const c = 1\n' }); return { ok: true, text: 'done' } }
    if (a.role === 'tester') {
      const info = given(a.prompt)
      mkdirSync(info.evidence, { recursive: true })
      writeFileSync(join(info.evidence, 'manifest.json'), JSON.stringify({ flows: [{ name: 'Real test', cases: [{ criterion: 'AC1', surface: 'CLI', input: 'run', expected: 'ok', status: 'not-run', reason: 'later' }] }] }))
      return { ok: true, text: '', structured: { summary: 'x', manifest: 'x' } }
    }
    return { ok: true, text: '', structured: report(a.role) }
  }
  const text = `# Team\n## Goal\nBuild.\n## Acceptance criteria\n- [ ] AC1: both\n## Tasks\n### T1: B\n- Files: src/b.js\n- Done when: it exists\n### T2: C\n- Files: src/c.js\n- Done when: it exists\n## Real test\n- AC1 · CLI · input: run · expected: ok\n`
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team', text, sha256: 'x' }, criteria: parseCriteria(text), tasks: tasksOf(text) })
  const out = await engine.execute(r.id, {})
  waits(out)
  assert.equal(calls.filter((x) => x === 'tester').length, 1, 'one tester: the run unit runs it, the task units never do')
})

// ---------------------------------------------------------------- AC2 isolation

test('isolation: its own port, throwaway data outside the worktree (removed), a safe DB name, an evidence folder, only its own folders granted', async () => {
  let info
  const t = await setup({ tester: (i) => { info = i; mkdirSync(i.dataDir, { recursive: true }); writeFileSync(join(i.dataDir, 'x'), 'y'); return {} } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(info.port > 0 && info.port < 65536)
  assert.ok(!info.dataDir.startsWith(out.worktree.path), 'the data folder is outside the worktree')
  assert.equal(existsSync(info.dataDir), false, 'the data folder is removed afterwards')
  assert.match(info.db, /^ardhan_test_[a-z0-9_]+_r1_[a-z0-9]{6}$/)
  assert.ok(info.db.length <= 63)
  assert.match(info.evidence, new RegExp(`^${join(t.proof(), 'tester', 'r1-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[A-Za-z0-9]{6}$`))
  assert.deepEqual(t.of('tester')[0].addDirs, [info.evidence, info.dataDir]) // never the whole proof folder
  assert.equal(t.of('tester')[0].dataDir, info.dataDir, 'the engine hands the backend the attempt\'s data folder, which holds its empty config folder')
  assert.match(t.of('tester')[0].prompt, /bind the app to 127\.0\.0\.1 on port \d+/)
  assert.equal(logged(out, /tester left/), false)
})

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// A file symlink needs a privilege some Windows accounts lack (EPERM): the tests that need one are skipped, and say so.
const CAN_LINK = (() => {
  const d = mkdtempSync(join(tmpdir(), 'ardhan-link-'))
  try { symlinkSync(join(d, 'a'), join(d, 'b')); return true } catch (e) { if (e.code === 'EPERM') return false; throw e } finally { rmSync(d, { recursive: true, force: true }) }
})()
const needLink = { skip: !CAN_LINK && 'file symlinks need a privilege this account lacks (EPERM)' }
const lf = (s) => s.replace(/\r\n/g, '\n') // core.autocrlf rewrites a file git puts back

test('isolation: a data folder that cannot be made fails the try before any tester starts, naming the folder and the code, without a retry', async () => {
  const t = await setup()
  const notDir = join(mkdtempSync(join(tmpdir(), 'ardhan-file-')), 'tmp')
  writeFileSync(notDir, 'x') // a regular file as TMPDIR: mkdtemp under it fails with ENOTDIR whatever the uid
  const keys = ['TMPDIR', 'TEMP', 'TMP'] // os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows
  const was = keys.map((k) => process.env[k])
  for (const k of keys) process.env[k] = notDir // only for this run
  let out
  try { out = await t.engine.execute(t.id, {}) } finally {
    for (const [i, k] of keys.entries()) { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i] }
    rmSync(dirname(notDir), { recursive: true, force: true })
  }
  assert.equal(t.of('tester').length, 0, 'no tester agent started')
  const code = process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR' // mkdtemp under a file
  const note = new RegExp(`no port or data folder for the tester: ${esc(notDir)} \\(${code}\\)`)
  assert.equal(out.notes.filter((n) => note.test(n.text)).length, 1, 'one attempt, one note: no retry')
  assert.ok(casesOf(t).every((c) => c.status === 'not-run' && c.reason.includes(`${notDir.replace(/:/g, ' ')} (${code})`)), JSON.stringify(casesOf(t))) // the reason has no `:`
})

test('isolation: a data folder that cannot be removed after the tester is a note, not a block; the cases are kept', async () => {
  let left
  const t = await setup({ tester: (i) => {
    left = i.dataDir
    mkdirSync(join(i.dataDir, 'pgsock'), { recursive: true }); writeFileSync(join(i.dataDir, 'pgsock', 's'), 'x'); chmodSync(join(i.dataDir, 'pgsock'), 0o555) // a container's files
    return {}
  } })
  let out, stays
  try { out = await t.engine.execute(t.id, {}); stays = existsSync(left) } finally { if (left) { try { chmodSync(join(left, 'pgsock'), 0o755) } catch { /* removed already */ } rmSync(left, { recursive: true, force: true }) } }
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(logged(out, /BLOCKED/), false)
  // a folder that is left always has a note naming it, and one that is removed has none: true for any uid
  const note = logged(out, new RegExp(`${esc(left)} left: could not remove \\(E[A-Z]+\\)`))
  assert.equal(stays, note, JSON.stringify(out.notes))
})

test('isolation: a failed try whose evidence folder cannot be removed is a note too, and the run goes on', async () => {
  const evs = []
  let stays
  const t = await setup({ tester: (i) => {
    evs.push(i.evidence)
    mkdirSync(join(i.evidence, 'sub'), { recursive: true }); writeFileSync(join(i.evidence, 'sub', 'f'), 'x'); chmodSync(join(i.evidence, 'sub'), 0o555)
    return { nofile: true }
  } })
  let out
  try { out = await t.engine.execute(t.id, {}); stays = evs.map((ev) => existsSync(ev)) } finally {
    for (const ev of evs) { try { chmodSync(join(ev, 'sub'), 0o755) } catch { /* removed already */ } rmSync(ev, { recursive: true, force: true }) }
  }
  assert.ok(evs.length > 0, 'a tester ran')
  waits(out)
  for (const [i, ev] of evs.entries()) {
    const note = logged(out, new RegExp(`${esc(ev)} left: could not remove \\(E[A-Z]+\\)`))
    assert.equal(stays[i], note, `${ev}: ${JSON.stringify(out.notes)}`)
  }
})

test('isolation: a tester that leaves its port listening is logged', async () => {
  const srv = createServer()
  let port
  const t = await setup({ tester: async (i) => { port = i.port; await new Promise((r) => srv.listen(i.port, '127.0.0.1', r)); return {} } })
  try {
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.ok(logged(out, new RegExp(`tester left 127\\.0\\.0\\.1:${port} listening`)))
  } finally { srv.close() }
})

test('isolation: a tester that edits the worktree has its edits stashed and its result fails; the run goes on with its cases not-run', async () => {
  const t = await setup({ tester: (i, n, a) => { put(a.cwd, { 'stray.txt': 'edit' }); put(a.cwd, { 'app.js': 'export const a = 99\n' }); return {} } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(existsSync(join(out.worktree.path, 'stray.txt')), false)
  assert.equal(lf(readFileSync(join(out.worktree.path, 'app.js'), 'utf8')), 'export const a = 2\n')
  assert.equal(t.of('tester').length, 2, 'asked once more')
  assert.ok(casesOf(t).every((c) => c.status === 'not-run' && /changed the worktree/.test(c.reason)))
})

test('isolation: a tester that edits beside a peer holding index.lock: the window has one baseline, and the edits are put back once the last agent is out', async () => {
  const wait = (p, what) => Promise.race([p, new Promise((r, no) => setTimeout(() => no(new Error(what)), 5000).unref())]) // a wrong engine must fail the test, not hang it
  let locked, second
  const lockHeld = new Promise((r) => { locked = r })
  const secondDispatch = new Promise((r) => { second = r })
  const edit = (a) => { put(a.cwd, { 'stray.txt': 'edit' }); put(a.cwd, { 'app.js': 'export const a = 99\n' }) }
  const reviewerEnded = async () => { for (let i = 0; i < 500; i++) { if (t.store.get(t.id).agents.some((x) => x.role === 'reviewer' && x.endedAt)) return; await new Promise((r) => setTimeout(r, 10)) } throw new Error('the reviewer did not end') }
  const t = await setup({
    // the reviewer holds the worktree's index.lock from its start until the tester's 2nd dispatch
    answer: async (role, n, a) => {
      if (role !== 'reviewer' || n > 1) return report(role)
      const lock = resolve(a.cwd, (await git(run, a.cwd, ['rev-parse', '--git-path', 'index.lock'])).stdout.trim())
      writeFileSync(lock, '')
      locked()
      try { await wait(secondDispatch, 'the tester was not asked a 2nd time') } finally { rmSync(lock, { force: true }) }
      return report(role)
    },
    tester: async (i, n, a) => {
      if (n === 1) await wait(lockHeld, 'the reviewer never took the lock')
      else second()
      edit(a)
      if (n > 1) await reviewerEnded() // the 2nd attempt is the last agent out
      return {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(existsSync(join(out.worktree.path, 'stray.txt')), false)
  assert.equal(lf(readFileSync(join(out.worktree.path, 'app.js'), 'utf8')), 'export const a = 2\n')
  assert.equal(t.of('tester').length, 2, 'asked once more')
  assert.ok(logged(out, /the worktree could not be put back before the tester started: .*could not be put back as it was before.*\(git stash failed: .*index\.lock/), 'the lock-contended join restore is logged')
  assert.ok(casesOf(t).every((c) => c.status === 'not-run' && /changed the worktree/.test(c.reason)))
})

test('isolation: a tester retry that starts on its own stray edits while a reviewer holds the window: the tree is put back first, then it runs and its cases are not not-run', async () => {
  const wait = (p, what) => Promise.race([p, new Promise((r, no) => setTimeout(() => no(new Error(what)), 5000).unref())])
  let second
  const secondDispatch = new Promise((r) => { second = r })
  const t = await setup({
    answer: async (role, n) => { if (role === 'reviewer' && n === 1) await wait(secondDispatch, 'the tester was not asked a 2nd time'); return report(role) }, // holds the window open
    tester: (i, n, a) => {
      if (n === 1) { put(a.cwd, { 'stray.txt': 'edit', 'app.js': 'export const a = 99\n' }); return {} }
      second() // attempt 2 edits nothing
      return {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 2, 'asked once more')
  assert.ok(logged(out, /the tester changed the worktree.*its edits will be stashed when the last agent leaves the worktree/), 'a peer was still in: the edits are not stashed yet')
  assert.equal(existsSync(join(out.worktree.path, 'stray.txt')), false)
  assert.equal(lf(readFileSync(join(out.worktree.path, 'app.js'), 'utf8')), 'export const a = 2\n')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
})

test('isolation: a reviewer that edits while a tester retry restores the tree: its stashed edits fail it, it is asked once more alone and the run is ready', async () => {
  const wait = (p, what) => Promise.race([p, new Promise((r, no) => setTimeout(() => no(new Error(what)), 5000).unref())])
  let second
  const secondDispatch = new Promise((r) => { second = r })
  const t = await setup({
    answer: async (role, n, a) => { // the reviewer edits, then holds the window open until the tester's retry has restored the tree
      if (role === 'reviewer' && n === 1) { put(a.cwd, { 'app.js': 'export const a = 77\n' }); await wait(secondDispatch, 'the tester was not asked a 2nd time') }
      return report(role)
    },
    tester: (i, n, a) => {
      if (n === 1) { put(a.cwd, { 'stray.txt': 'edit' }); return {} }
      second() // attempt 2 edits nothing
      return {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('reviewer').length, 2, 'the join restore stashed its edit: its first review does not count')
  assert.ok(logged(out, /the reviewer did not answer \(the worktree was changed by another agent while the reviewer ran and was already stashed by a restore/))
  assert.ok(!logged(out, /the reviewer changed the worktree/), 'a restore marked it: it is not told it changed the worktree')
  assert.ok(!logged(out, /the reviewer did not answer .*its edits will be stashed/))
  assert.equal(lf(readFileSync(join(out.worktree.path, 'app.js'), 'utf8')), 'export const a = 2\n')
  assert.equal(existsSync(join(out.worktree.path, 'stray.txt')), false)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
})

test('isolation: a tester retry whose join restore fails is never dispatched: the run is blocked with the failed step', async () => {
  const wait = (p, what) => Promise.race([p, new Promise((r, no) => setTimeout(() => no(new Error(what)), 5000).unref())])
  let tried
  const stashTried = new Promise((r) => { tried = r })
  const t = await setup({
    answer: async (role, n) => { if (role === 'reviewer' && n === 1) await wait(stashTried, 'the join restore never ran'); return report(role) }, // holds the window open
    tester: (i, n, a) => { put(a.cwd, { 'stray.txt': 'edit' }); return {} },
  })
  const real = t.engine.d.run
  let failed = false
  t.engine.d.run = async (argv, o) => { // the first stash fails with an error that is not a lock
    if (!failed && argv.includes('stash') && argv.includes('push')) { failed = true; tried(); return { code: 1, stdout: '', stderr: 'fatal: disk exploded\n' } }
    return real(argv, o)
  }
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.match(out.blocked.detail, /could not be put back/)
  assert.match(out.blocked.detail, /git stash failed: fatal: disk exploded/)
  assert.equal(t.of('tester').length, 1, 'the retry was never dispatched on the unrestored tree')
})

test('isolation: a peer that threw and a tester whose edits cannot be put back: the run is blocked with the put-back error, not the peer\'s', async () => {
  const wait = (p, what) => Promise.race([p, new Promise((r, no) => setTimeout(() => no(new Error(what)), 5000).unref())])
  let edited, lock
  const testerEdited = new Promise((r) => { edited = r })
  const t = await setup({
    answer: async (role) => { // the reviewer throws once the tester has edited, and is out of the window before the tester leaves it
      await wait(testerEdited, 'the tester never edited')
      throw new Error('reviewer backend exploded')
    },
    tester: async (i, n, a) => {
      put(a.cwd, { 'app.js': 'export const a = 99\n' })
      lock = resolve(a.cwd, (await git(run, a.cwd, ['rev-parse', '--git-path', 'index.lock'])).stdout.trim())
      writeFileSync(lock, '') // git cannot stash now
      edited()
      for (let k = 0; k < 500 && t.engine.guarded.get(a.cwd)?.n !== 1; k++) await new Promise((r) => setTimeout(r, 10)) // the reviewer is out
      return {}
    },
  })
  try {
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'blocked')
    assert.match(out.blocked.detail, /could not be put back/)
    assert.match(out.blocked.detail, /git stash failed/)
  } finally { rmSync(lock, { force: true }) }
})

// ---------------------------------------------------------------- AC3 results

test('results: the manifest becomes <proof>/manifest.json, index.html and mr-section.md with no manual step; the UI and UX briefs list the images', async () => {
  const t = await setup({ files: { 'ui/Button.tsx': 'export const B = 1\n' } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  for (const f of ['manifest.json', 'index.html', 'mr-section.md']) assert.ok(existsSync(join(t.proof(), f)), f)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.match(readFileSync(join(t.proof(), 'mr-section.md'), 'utf8'), /\| Show a \| 2 \| 0 \| 0 \|/)
  for (const role of ['ui-reviewer', 'ux-reviewer']) {
    const prompt = t.of(role)[0].prompt
    assert.ok(casesOf(t).every((c) => prompt.includes(join(t.proof(), c.media[0].path)) && /^tester\/r1-[A-Za-z0-9]{6}\/shot-AC1-\d\.png$/.test(c.media[0].path)), role)
    assert.deepEqual(t.of(role)[0].addDirs, [t.proof()])
  }
  assert.doesNotMatch(t.of('reviewer')[0].prompt, /shot-AC1/)
  assert.deepEqual(out.tester.cases['AC1#2'], { status: 'pass', head: out.verified.head, surface: 'browser' })
  assert.equal(out.tester.head, out.verified.head)
})

test('results: a failed case is a test:<AC>:<n> item, marks its criterion failed, makes a repair round and is run again', async () => {
  let during
  const t = await setup({
    repair: (a, n, r) => { during = r.criteria[0].status; bump(a) },
    tester: (i, n) => (n === 1 ? { 'AC1#2': { status: 'fail', actual: 'the page shows 3' } } : {}),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(out.history[0].items.includes('test:AC1:2'), JSON.stringify(out.history[0].items))
  assert.equal(during, 'failed', 'the reviewers met AC1, the tester did not: it is failed')
  assert.match(t.of('repairer')[0].prompt, /Real test AC1#2 failed \(browser\)[\s\S]*Expected: the page shows 2[\s\S]*The tester saw: the page shows 3/)
  assert.equal(out.criteria[0].status, 'done')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.deepEqual(t.of('tester').length, 2)
  // the board reads the answers off the steps: the failed case with the tester's step, the reviewer's criteria with its own
  const round = (key, n) => out.steps.find((s) => s.key === key && s.round === n)
  assert.deepEqual([round('tester', 1).fails, round('tester', 1).open, round('tester', 2).fails, round('tester', 2).open], [['AC1'], 1, [], 0])
  assert.equal(round('review', 1).open, 0) // the reviewer's own CRITICAL/MAJOR count: none here
  assert.ok(round('review', 1).ac.every((c) => typeof c.id === 'string' && typeof c.met === 'boolean') && round('review', 1).ac.length > 0, JSON.stringify(round('review', 1)))
})

test('results: a failed criterion stays out of reviewedMet', async () => {
  const t = await setup({ tester: () => ({ 'AC1#1': { status: 'fail', actual: 'nothing' } }), config: { maxRounds: 1 }, repair: bump })
  const out = await t.engine.execute(t.id, {})
  assert.notEqual(out.stage, 'ready')
  assert.deepEqual(out.reviewedMet ?? [], [])
})

test('not-run case → waits on main chat, no READY', async () => {
  const t = await setup({ learn: 'New in app:\n• step', tester: () => ({ 'AC1#2': { status: 'not-run', reason: 'needs the main chat' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(out.mainChat.cases, ['AC1#2'])
  assert.equal(out.mainChat.head, (await git(run, out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.equal(out.learn, 'New in app:\n• step', 'the learn block is kept for the READY that follows')
  assert.equal(t.sent.length, 1, JSON.stringify(t.sent))
  assert.match(t.sent[0], /^⏳ <b>Waiting on main chat<\/b>/)
  assert.doesNotMatch(t.sent[0], /Ready to ship/)
  assert.equal(logged(out, /^READY at /), false)
})

test('all pass → READY', async () => {
  const t = await setup({})
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.mainChat, undefined)
  assert.equal(out.ready.head, (await git(run, out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.equal(out.outcome, 'READY')
  assert.equal(t.sent.length, 1)
  assert.match(t.sent[0], /Ready to ship/)
})

test('settleProof: 0 not-run and 0 fail for the waiting head → READY at that head, with its preview, the learn block and one READY message', async () => {
  const t = await setup({ learn: 'New in app:\n• step', tester: () => ({ 'AC1#2': { status: 'not-run', reason: 'needs the main chat' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  t.store.update(t.id, (x) => { x.proofCounts = { head: x.mainChat.head, pass: 2, fail: 0, 'not-run': 0 }; x.tester.cases['AC1#2'].status = 'pass' })
  const { run: done, why } = await t.engine.settleProof(t.id, out.mainChat.head)
  assert.equal(why, 'ready')
  assert.equal(done.stage, 'ready')
  assert.equal(done.ready.head, out.mainChat.head)
  assert.equal(done.mainChat, undefined)
  assert.equal(done.outcome, 'READY')
  assert.equal(done.learn, 'New in app:\n• step')
  assert.ok(done.shipPreparedAt && done.shipPreview?.head === out.mainChat.head, 'the preview is prepared')
  assert.equal(t.sent.length, 2)
  assert.match(t.sent[1], /Ready to ship/)
  assert.doesNotMatch(t.sent[1], /no ship preview/)
})

test('settleProof: a case still not run or failed leaves the run waiting; so does a live executor, a stale head and a run that does not wait', async () => {
  const t = await setup({ tester: () => ({ 'AC1#2': { status: 'not-run', reason: 'needs the main chat' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  const at = out.mainChat.head
  const counts = (n) => t.store.update(t.id, (x) => { x.proofCounts = { head: x.mainChat.head, pass: 1, fail: 0, 'not-run': 0, ...n } })
  counts({ 'not-run': 1 })
  assert.deepEqual(await t.engine.settleProof(t.id, at).then((s) => [s.run.stage, s.why]), ['review', 'open'])
  counts({ fail: 1 })
  assert.deepEqual(await t.engine.settleProof(t.id, at).then((s) => [s.run.stage, s.why]), ['review', 'open'])
  counts({})
  t.store.update(t.id, (x) => { x.executor = { pid: process.pid, at: Date.now() } }) // alive, not ended: it holds the run
  assert.deepEqual(await t.engine.settleProof(t.id, at).then((s) => [s.run.stage, s.why]), ['review', 'executor'])
  assert.equal(t.sent.length, 1, 'no READY message')
  t.store.update(t.id, (x) => { x.executor.endedAt = Date.now() })
  assert.deepEqual(await t.engine.settleProof(t.id, 'another-head').then((s) => [s.run.stage, s.why]), ['review', 'stale'], 'a report for another head counts for nothing')
  t.store.update(t.id, (x) => { x.proofCounts.head = 'another-head' })
  assert.deepEqual(await t.engine.settleProof(t.id, at).then((s) => [s.run.stage, s.why]), ['review', 'stale'], 'counts of another head count for nothing')
  counts({})
  t.store.update(t.id, (x) => { delete x.mainChat })
  assert.equal((await t.engine.settleProof(t.id, at)).why, undefined, 'a run that does not wait is as it was')
  assert.equal(t.store.get(t.id).stage, 'review')
})

test('settleProof: a branch with commits after the proof is not READY, and no READY message goes out', async () => {
  const t = await setup({ tester: () => ({ 'AC1#2': { status: 'not-run', reason: 'needs the main chat' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  await git(run, out.worktree.path, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'later'])
  t.store.update(t.id, (x) => { x.proofCounts = { head: x.mainChat.head, pass: 2, fail: 0, 'not-run': 0 }; x.tester.cases['AC1#2'].status = 'pass' })
  const s = await t.engine.settleProof(t.id, out.mainChat.head)
  assert.equal(s.why, 'moved')
  assert.equal(s.run.stage, 'review')
  assert.ok(s.run.mainChat)
  assert.equal(s.run.ready, undefined)
  assert.equal(t.sent.length, 1, 'only the waiting message')
  const tip = (await git(run, out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim()
  assert.equal(s.run.mainChat.movedTo, tip, 'the views read the moved branch from the marker: they name resume, not proof-report')
  // a later report that reopens a case decides again: the marker goes
  t.store.update(t.id, (x) => { x.proofCounts = { head: x.mainChat.head, pass: 1, fail: 0, 'not-run': 1 }; x.tester.cases['AC1#2'].status = 'not-run' })
  const again = await t.engine.settleProof(t.id, out.mainChat.head)
  assert.equal(again.why, 'open')
  assert.equal(again.run.mainChat.movedTo, undefined)
})

test('settleProof: a READY run whose report reopened a case waits again, its preview withdrawn; a clean one stays READY', async () => {
  const t = await setup({})
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const at = out.ready.head
  assert.ok(out.shipPreview, 'READY prepared its preview')
  assert.equal((await t.engine.settleProof(t.id, at)).why, undefined)
  assert.equal(t.store.get(t.id).stage, 'ready')
  t.store.update(t.id, (x) => { x.proofCounts = { head: at, pass: 1, fail: 0, 'not-run': 1 }; x.tester.cases['AC1#2'].status = 'not-run' })
  const s = await t.engine.settleProof(t.id, at)
  assert.equal(s.why, 'reopened')
  assert.equal(s.run.stage, 'review')
  assert.deepEqual([s.run.mainChat.head, s.run.mainChat.cases], [at, ['AC1#2']])
  assert.deepEqual([s.run.ready, s.run.shipPreview, s.run.shipPreparedAt], [undefined, undefined, undefined])
  assert.match(t.sent.at(-1), /^⏳ <b>Waiting on main chat<\/b>/)
})

test('a READY whose ship preview cannot be prepared says so in its phone message', async () => {
  const t = await setup({})
  t.engine.shipPreview = async () => { throw new Error('commits were added after the run was verified') }
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.sent.length, 1)
  assert.match(t.sent[0], /Ready to ship/)
  assert.match(t.sent[0], /no ship preview[\s\S]*commits were added after the run was verified[\s\S]*ardhan ship-preview/)
})

test('a run with no tester ends in READY', async () => {
  const t = await setup({ spec: SPEC.replace(/## Real test[\s\S]*$/, '') })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.mainChat, undefined)
})

test('results: a not-run case makes no item, and it is in the manifest', async () => {
  const t = await setup({ tester: () => ({ 'AC1#2': { status: 'not-run', reason: 'needs the main chat' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('repairer').length, 0)
  assert.deepEqual(casesOf(t).map((c) => [c.status, c.reason ?? '']), [['pass', ''], ['not-run', 'needs the main chat']])
  assert.deepEqual(out.tester.cases['AC1#2'].status, 'not-run')
})

for (const c of [
  { name: 'no structured answer', tester: () => ({ ok: false, error: 'it crashed' }), reason: /it crashed/ },
  { name: 'no manifest file', tester: () => ({ nofile: true }), reason: /manifest cannot be read/ },
  { name: 'a manifest that is not JSON', manifest: () => 'not json', reason: /cannot be read/ },
  { name: 'a manifest in which no case matches an asked case (every criterion id is wrong)', manifest: (i, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.map((c) => ({ ...c, criterion: 'AC9' })) })) }), reason: /matches none of the cases asked/ },
  { name: 'a media path outside the proof folder', manifest: () => ({ flows: [{ name: 'Show a', cases: [{ criterion: 'AC1', surface: 'CLI', input: 'x', expected: 'y', actual: 'z', status: 'pass', media: [{ path: '../../etc/passwd' }] }] }] }), reason: /outside its own evidence folder/ },
  { name: 'a matched case with a status that is none (the check still runs on the matched cases)', manifest: (i, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.map((c) => ({ ...c, status: 'maybe' })) })) }), reason: /manifest is refused/ },
  { name: 'a matched case whose media file is missing', manifest: (i, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.map((c) => ({ ...c, media: [{ path: `tester/${basename(i.evidence)}/gone.png` }] })) })) }), reason: /manifest is refused/ },
  { name: 'a manifest with no flows list', manifest: () => ({ cases: [] }), reason: /manifest must be/ },
]) {
  test(`results: ${c.name}: asked once more, then every case is not-run with the reason and the run goes on`, async () => {
    const t = await setup({ tester: c.tester, manifest: c.manifest })
    const out = await t.engine.execute(t.id, {})
    waits(out)
    assert.equal(t.of('tester').length, 2)
    assert.ok(logged(out, /the tester did not answer .*asking it once more/))
    assert.ok(casesOf(t).every((x) => x.status === 'not-run' && c.reason.test(x.reason) && !/[:=]/.test(x.reason)), JSON.stringify(casesOf(t)))
    assert.equal(t.of('repairer').length, 0, 'no item')
    assert.ok(!JSON.stringify(casesOf(t)).includes('hunter2abc'), 'a refused secret is never written')
    assert.deepEqual(out.steps.filter((x) => x.key === 'tester').map((x) => x.state), ['failed', 'failed'], 'a tester answer that is no good is not a done step')
  })
}

/** Every file under `dir`, as text (the report's html and md included). */
const filesUnder = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'latin1')])

test('results: redaction then accept: a secret in the tester\'s own evidence is replaced, not refused; the manifest is accepted at the first ask', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const first = Object.values(flows)[0][0]
    writeFileSync(join(i.evidence, 'resp.json'), JSON.stringify({ headers: { Authorization: 'Bearer abc123def456ghi' }, user: { name: 'a', password: 'hunter2abc' }, note: 'password: missing' }))
    first.media.push({ path: `tester/${basename(i.evidence)}/resp.json`, caption: 'response' })
    first.actual = 'password: hunter2abc'
    return { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at once, no second ask')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(casesOf(t)[0].actual, 'password: <REDACTED>')
  const dir = `tester/${casesOf(t)[0].media[0].path.split('/')[1]}` // the notes use /
  assert.ok(logged(out, new RegExp(`^tester evidence: redacted 1 value\\(s\\) in ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/manifest\\.json$`)), JSON.stringify(out.notes.map((n) => n.text)))
  assert.ok(logged(out, new RegExp(`^tester evidence: redacted 2 value\\(s\\) in ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/resp\\.json$`)))
  const body = JSON.parse(readFileSync(join(t.proof(), dir, 'resp.json'), 'utf8'))
  assert.deepEqual(body, { headers: { Authorization: 'Bearer <REDACTED>' }, user: { name: 'a', password: '<REDACTED>' }, note: 'password: missing' })
  const leaks = filesUnder(t.proof()).filter(([, text]) => /hunter2abc|abc123def456ghi/.test(text)).map(([f]) => f)
  assert.deepEqual(leaks, [], 'the raw value is in no file under the proof folder')
})

test('results: redaction leaves a symlink and a file that is not JSON alone', needLink, async () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'ardhan-outside-')), 'secret.json')
  writeFileSync(outside, JSON.stringify({ password: 'hunter2abc' }))
  const t = await setup({ manifest: (i, flows) => {
    symlinkSync(outside, join(i.evidence, 'link.json'))
    writeFileSync(join(i.evidence, 'broken.json'), '{ not json')
    return { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(JSON.parse(readFileSync(outside, 'utf8')), { password: 'hunter2abc' }, 'a file the symlink points to is not written')
  assert.equal(logged(out, /tester evidence: redacted/), false)
})

/** A manifest as the fake writes it, with `attach(info, first case)` run first (it may add files to the evidence folder). */
const withFiles = (attach) => (i, flows) => {
  attach(i, Object.values(flows)[0][0])
  return { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) }
}
const attached = (i, name) => ({ path: `tester/${basename(i.evidence)}/${name}`, caption: name })
const leaksIn = (t, re) => [...filesUnder(t.proof()).filter(([, text]) => re.test(text)).map(([f]) => f), ...readdirSync(t.proof(), { recursive: true }).filter((f) => re.test(f))]

test('results: redaction writes a new file in place of the entry: a hard-linked attachment never changes its other link', async () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'ardhan-outside-')), 'source.json')
  writeFileSync(outside, JSON.stringify({ password: 'hunter2abc' }))
  const t = await setup({ manifest: withFiles((i, first) => { linkSync(outside, join(i.evidence, 'resp.json')); first.media.push(attached(i, 'resp.json')) }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(JSON.parse(readFileSync(outside, 'utf8')), { password: 'hunter2abc' }, 'the file the hard link shares is not written')
  assert.deepEqual(leaksIn(t, /hunter2abc/), [])
})

test('results: an attempt folder that was replaced by a symlink is refused, and what it points to is not written', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  writeFileSync(join(outside, 'resp.json'), JSON.stringify({ password: 'hunter2abc' }))
  const t = await setup({ manifest: withFiles((i) => { rmSync(i.evidence, { recursive: true }); symlinkSync(outside, i.evidence, 'junction') }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(JSON.parse(readFileSync(join(outside, 'resp.json'), 'utf8')), { password: 'hunter2abc' })
  assert.ok(logged(out, /its evidence cannot be redacted/))
  assert.ok(casesOf(t).every((c) => c.status === 'not-run'))
})

test('results: redaction covers every JSON file of the attempt, a sidecar named ..capture.json and a nested one included', async () => {
  const t = await setup({ manifest: withFiles((i) => {
    writeFileSync(join(i.evidence, '..capture.json'), JSON.stringify({ headers: { Authorization: 'Bearer abc123def456ghi' } }))
    mkdirSync(join(i.evidence, 'deep'))
    writeFileSync(join(i.evidence, 'deep', 'x.json'), JSON.stringify({ token: 'tok-9f8e7d6c' }))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(leaksIn(t, /abc123def456ghi|tok-9f8e7d6c/), [])
  assert.ok(logged(out, /redacted 1 value\(s\) in tester\/r1-[A-Za-z0-9]{6}\/\.\.capture\.json$/), 'the file is still there and logged')
  assert.ok(logged(out, /in tester\/r1-[A-Za-z0-9]{6}\/deep\/x\.json$/))
})

test('results: an attachment whose name holds a secret gets a safe name and its reference follows it', async () => {
  const t = await setup({ manifest: withFiles((i, first) => {
    writeFileSync(join(i.evidence, 'token=example123.json'), JSON.stringify({ password: 'hunter2abc' }))
    first.media.push(attached(i, 'token=example123.json'))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at the first ask')
  const named = casesOf(t)[0].media[1].path
  assert.match(named, /^tester\/r1-[A-Za-z0-9]{6}\/[A-Za-z0-9._-]+\.json$/)
  assert.deepEqual(JSON.parse(readFileSync(join(t.proof(), named), 'utf8')), { password: '<REDACTED>' })
  assert.deepEqual(leaksIn(t, /example123|hunter2abc/), [], 'no file, no file name holds the value')
})

test('results: an image whose name holds a secret gets a safe name, so the manifest is not refused; the manifest follows', async () => {
  const t = await setup({ manifest: withFiles((i, first) => {
    writeFileSync(join(i.evidence, 'token=example123.png'), PNG)
    first.media.push(attached(i, 'token=example123.png'))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at the first ask')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  const named = casesOf(t)[0].media[1].path
  assert.match(named, /^tester\/r1-[A-Za-z0-9]{6}\/redacted-1\.png$/)
  assert.deepEqual(readFileSync(join(t.proof(), named)), PNG, 'the file itself is untouched')
  assert.ok(logged(out, /renamed a file whose name held a secret to tester\/r1-[A-Za-z0-9]{6}\/redacted-1\.png$/))
  assert.deepEqual(leaksIn(t, /example123/), [], 'no file name holds the value')
})

test('results: a folder whose name holds a secret is renamed, and the media paths below it follow, also when the file is renamed too', async () => {
  const t = await setup({ manifest: withFiles((i, first) => {
    mkdirSync(join(i.evidence, 'password=hunter2abc'))
    writeFileSync(join(i.evidence, 'password=hunter2abc', 'shot.png'), PNG)
    writeFileSync(join(i.evidence, 'password=hunter2abc', 'token=example123.png'), PNG)
    writeFileSync(join(i.evidence, 'redacted-1.png'), PNG) // a name the safe one must not take
    first.media.push(attached(i, 'password=hunter2abc/shot.png'), attached(i, 'password=hunter2abc/token=example123.png'))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at the first ask')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  const [, below, both] = casesOf(t)[0].media.map((m) => m.path.replace(/^tester\/r1-[A-Za-z0-9]{6}\//, ''))
  assert.equal(below, 'redacted-1/shot.png')
  assert.equal(both, 'redacted-1/redacted-1.png')
  assert.ok(existsSync(join(t.proof(), casesOf(t)[0].media[2].path)))
  assert.deepEqual(leaksIn(t, /hunter2abc|example123/), [])
})

test('results: redaction keeps a JSON number it did not touch as written', async () => {
  const t = await setup({ manifest: withFiles((i, first) => {
    writeFileSync(join(i.evidence, 'resp.json'), '{"id":9007199254740993,"ratio":1.0,"password":"hunter2abc"}')
    first.media.push(attached(i, 'resp.json'))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const file = readFileSync(join(t.proof(), casesOf(t)[0].media[1].path), 'utf8')
  assert.match(file, /"id": 9007199254740993,/)
  assert.match(file, /"ratio": 1\.0,/)
  assert.match(file, /"password": "<REDACTED>"/)
})

test('results: redaction keeps a token count written as 1e3 and removes a whole Digest header value', async () => {
  const t = await setup({ manifest: withFiles((i, first) => {
    writeFileSync(join(i.evidence, 'usage.json'), '{"tokens":{"input":1e3,"output":25},"max_tokens":2.5E+3}')
    writeFileSync(join(i.evidence, 'digest.json'), JSON.stringify({ headers: { Authorization: 'Digest username="alice", response="6629fae4"' }, log: 'Authorization: Digest username="alice", response="6629fae4"' }))
    first.media.push(attached(i, 'usage.json'), attached(i, 'digest.json'))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const [, usage, digest] = casesOf(t)[0].media.map((m) => readFileSync(join(t.proof(), m.path), 'utf8'))
  assert.equal(usage, '{"tokens":{"input":1e3,"output":25},"max_tokens":2.5E+3}', 'no secret in it: the file is not rewritten')
  assert.equal(JSON.parse(digest).headers.Authorization, '<REDACTED>')
  assert.deepEqual(leaksIn(t, /alice|6629fae4/), [])
})

test('results: the second try may answer: one more ask, no not-run', async () => {
  const t = await setup({ tester: (i, n) => (n === 1 ? { ok: false, error: 'flaky' } : {}) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 2)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
})

test('results: a quota error from the tester pauses the run, never not-run', async () => {
  const t = await setup({ tester: () => ({ ok: false, error: 'usage limit reached', provider: 'claude' }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'paused', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'a limit is not a flake: no second ask')
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
})

test('results: a tester that fails and a repair that changes nothing: the same tree is reviewed again once, not no_progress', async () => {
  const t = await setup({ tester: (i, n) => (n === 1 ? { 'AC1#1': { status: 'fail', actual: 'nothing' } } : {}), repair: () => 'No code change needed: the case failed because of the environment. I changed nothing.' })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 2)
})

// ---------------------------------------------------------------- AC4 later rounds

/** Round 1: the code reviewer raises a MAJOR (one repair round); the tester passes both cases (a CLI case and a browser case). */
const later = (repair, extra = {}) => setup({
  files: { 'app.js': 'export const a = 2\n', 'ui/Button.tsx': 'export const B = 1\n', 'docs/a.md': 'a\n', ...extra.files },
  answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  repair,
  ...extra,
})
const keysOf = (t, n) => given(t.of('tester')[n].prompt).keys

test('later rounds: a UI-only repair re-runs the browser case; the CLI case keeps its entry and media', async () => {
  const t = await later((a) => put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }))
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 0), ['AC1#1', 'AC1#2'])
  assert.deepEqual(keysOf(t, 1), ['AC1#2'])
  assert.ok(logged(out, /test AC1#1: passed at [0-9a-f]{10}, unchanged/))
  // the kept case keeps its media from round 1, the re-run one has round 2's
  const media = casesOf(t).map((c) => c.media[0].path)
  assert.match(media[0], /^tester\/r1-[A-Za-z0-9]{6}\/shot-AC1-1\.png$/)
  assert.match(media[1], /^tester\/r2-[A-Za-z0-9]{6}\/shot-AC1-2\.png$/)
  assert.ok(existsSync(join(t.proof(), media[0])), 'the kept case keeps its file')
  assert.equal(out.tester.cases['AC1#1'].head === out.tester.cases['AC1#2'].head, false, 'the kept case keeps its own head')
})

test('later rounds: a backend code repair re-runs both (a window shows any code, the CLI case a non-UI file)', async () => {
  const t = await later(bump)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC1#2'])
  assert.equal(logged(out, /test AC1#\d: passed/), false)
})

/** Two ACs, a CLI and a browser case each. */
const SPEC2 = `${SPEC.replace('## Scope', '- [ ] AC2: b is 3\n## Scope')}- AC2 · CLI (node app.js b) · input: run b · expected: prints 3
- AC2 · browser · input: open b · expected: the page shows 3
`
const ALL = ['AC1#1', 'AC1#2', 'AC2#1', 'AC2#2']
/** A reviewer of SPEC2: `unmet` are the criteria the code reviewer's first answer fails (one `ac:` item each). */
const two = (unmet, extra = {}) => (role, n) => {
  const first = n === 1 && role === 'reviewer'
  const ids = first ? [...new Set(['AC1', 'AC2', ...unmet])] : ['AC1', 'AC2']
  const criteria = role === 'reviewer' || role === 'cross-check' ? ids.map((id) => ({ id, met: !(first && unmet.includes(id)), evidence: 'app.js:1', not_run: false })) : []
  return { ...report(role, n === 1 ? extra[role] : []), criteria }
}
const unchanged = (out) => out.notes.map((n) => /^test (\S+): passed at [0-9a-f]{10}, unchanged$/.exec(n.text)?.[1]).filter(Boolean)

test('later rounds: after a repair of ac: items only, a passed case of another AC is not run again and keeps its media and head', async () => {
  const t = await later(bump, { spec: SPEC2, answer: two(['AC2']) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.history[0].items, ['ac:AC2'])
  assert.deepEqual(keysOf(t, 1), ['AC2#1', 'AC2#2'])
  assert.deepEqual(unchanged(out), ['AC1#1', 'AC1#2'])
  const media = casesOf(t).map((c) => c.media[0].path)
  assert.deepEqual(media.map((m) => m.split('/')[1].slice(0, 2)), ['r1', 'r1', 'r2', 'r2'])
  assert.ok(media.every((m) => existsSync(join(t.proof(), m))))
  assert.notEqual(out.tester.cases['AC1#1'].head, out.tester.head)
  assert.equal(out.tester.cases['AC2#1'].head, out.tester.head)
})

test('later rounds: a case that also proves another AC runs again after a repair of that AC', async () => {
  const t = await later(bump, { spec: SPEC2.replace('expected: prints 2', 'expected: prints 2 (also proves AC2)'), answer: two(['AC2']) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC2#1', 'AC2#2'])
  assert.deepEqual(unchanged(out), ['AC1#2'])
})

test('later rounds: a case kept by its AC link is run on that repair\'s code when a later docs-only round links its AC', async () => {
  const t = await later((a, n) => (n === 1 ? bump(a) : put(a.cwd, { 'docs/a.md': 'changed\n' })), {
    spec: SPEC2,
    answer: (role, n) => (role === 'reviewer' && n < 3
      ? { ...report(role), criteria: ['AC1', 'AC2'].map((id) => ({ id, met: id !== (n === 1 ? 'AC2' : 'AC1'), evidence: 'app.js:1', not_run: false })) }
      : two([])(role, 3)),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.history.map((h) => h.items), [['ac:AC2'], ['ac:AC1'], []])
  assert.equal(t.of('tester').length, 3)
  assert.deepEqual(keysOf(t, 1), ['AC2#1', 'AC2#2'])
  assert.deepEqual(keysOf(t, 2), ['AC1#1', 'AC1#2'])
  assert.equal(out.tester.cases['AC1#1'].head, out.tester.head, 'its proof is of the current head')
})

test('later rounds: a test: item links its AC; the failed case and the passed one of that AC run, the other AC does not', async () => {
  const t = await later(bump, { spec: SPEC2, answer: two([]), tester: (i, n) => (n === 1 ? { 'AC2#1': { status: 'fail', actual: 'x' } } : {}) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.history[0].items, ['test:AC2:1'])
  assert.deepEqual(keysOf(t, 1), ['AC2#1', 'AC2#2'])
  assert.deepEqual(unchanged(out), ['AC1#1', 'AC1#2'])
})

test('later rounds: the linked AC still needs the changed files to show it (a UI-only repair runs its browser case only)', async () => {
  const t = await later((a) => put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }), { spec: SPEC2, answer: two(['AC2']) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC2#2'])
})

test('later rounds: a docs-only repair of an ac: item runs no passed case', async () => {
  const t = await later((a) => put(a.cwd, { 'docs/a.md': 'changed\n' }), { spec: SPEC2, answer: two(['AC2']) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(unchanged(out), ALL)
})

test('later rounds: an unlinked case whose evidence file is gone still runs again', async () => {
  const t = await later((a) => { rmSync(join(t.proof(), casesOf(t)[0].media[0].path)); bump(a) }, { spec: SPEC2, answer: two(['AC2']) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC2#1', 'AC2#2'])
})

for (const [name, unmet, extra, config] of [
  ['a cross: item beside the ac: item', ['AC2'], { 'cross-check': [major('cross bug')] }, { crossCheck: 'always' }],
  ['a review: item beside the ac: item', ['AC2'], { reviewer: [major('wrong value')] }, undefined],
  ['an ac: id that is not in the spec', ['AC9'], {}, undefined],
  ['an ac: id that is a case key, not a criterion', ['AC2#1'], {}, undefined],
]) {
  test(`later rounds: ${name} re-runs every passed case the changed files can show`, async () => {
    const t = await later(bump, { spec: SPEC2, answer: two(unmet, extra), config })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.deepEqual(keysOf(t, 1), ALL)
    assert.deepEqual(unchanged(out), [])
  })
}

/** A reviewer finding in app.js that names the criteria it affects; `over` replaces what it says. */
const tied = (affects, over) => ({ ...major('wrong b'), affects, ...over })
/** Round 1 raises `findings`, `repair` answers them: the cases the second tester run got, and the run's result. */
async function retest(findings, { repair = bump, unmet = [], extra = {}, spec = SPEC2, config } = {}) {
  const t = await later(repair, { spec, answer: two(unmet, { reviewer: findings, ...extra }), config })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  return { t, out, ran: keysOf(t, 1), kept: unchanged(out) }
}

test('later rounds: a finding tied to one criterion keeps the passed cases of the others, with their media', async () => {
  const { t, ran, kept } = await retest([tied(['AC2'])])
  assert.deepEqual(ran, ['AC2#1', 'AC2#2'])
  assert.deepEqual(kept, ['AC1#1', 'AC1#2'])
  assert.deepEqual(casesOf(t).map((c) => c.media[0].path.split('/')[1].slice(0, 2)), ['r1', 'r1', 'r2', 'r2'])
})

for (const [name, findings, options] of [
  ['a finding that names no criterion', [major('wrong b')]],
  ['an empty criterion list', [tied([])]],
  ['a criterion that is not in the spec', [tied(['AC9'])]],
  ['a known criterion beside an unknown one', [tied(['AC2', 'AC9'])]],
  ['a criterion list that is no list', [tied('AC2')]],
  ['a list entry that is no string', [tied([['AC2']])]],
  ['a second finding that names none', [tied(['AC2']), major('other')]],
  ['a finding that names no file', [tied(['AC2'], { file: '' })]],
  ['a changed code file no item names', [tied(['AC2'])], { repair: (a) => { bump(a); put(a.cwd, { 'extra.js': 'export const x = 1\n' }) } }],
  ['a repair that only changes a file no item names', [tied(['AC2'], { file: 'other.js' })]],
  ['an ac: item beside it and a file neither names', [tied(['AC2'])], { unmet: ['AC2'], repair: (a) => { bump(a); put(a.cwd, { 'extra.js': 'export const x = 1\n' }) } }],
]) {
  test(`later rounds: ${name} re-runs every passed case the changed files can show`, async () => {
    const { ran, kept } = await retest(findings, options)
    assert.deepEqual(ran, ALL)
    assert.deepEqual(kept, [])
  })
}

/** A MINOR in app.js beside the MAJOR that affects AC2: the repairer is told to fix it too. */
const nit = (affects) => tied(affects, { severity: 'MINOR', title: 'b reads oddly' })
const major2 = tied(['AC2'])
for (const [name, reviewer, extra, config] of [
  ['a MINOR that affects the other criterion', [major2, nit(['AC1'])]],
  ['a MINOR that names no criterion', [major2, nit()]],
  ['a MINOR the cross-check ties to another criterion', [major2, nit(['AC2'])], { 'cross-check': [nit(['AC1'])] }, { crossCheck: 'always' }],
  ['a specialist MINOR that affects the other criterion', [major2], { 'ui-reviewer': [nit(['AC1'])] }],
  ['a UX MINOR listed once with the UI one', [major2], { 'ui-reviewer': [nit(['AC2'])], 'ux-reviewer': [nit(['AC1'])] }],
]) {
  test(`later rounds: ${name} re-runs every passed case the changed files can show`, async () => {
    const { ran, kept } = await retest(reviewer, { extra, config })
    assert.deepEqual(ran, ALL)
    assert.deepEqual(kept, [])
  })
}

test('later rounds: MINORs tied to the same criterion keep the passed cases of the others', async () => {
  const { t, kept } = await retest([major2, nit(['AC2'])], { extra: { 'ui-reviewer': [nit(['AC2'])] } })
  assert.match(t.of('repairer')[0].prompt, /b reads oddly/)
  assert.deepEqual(kept, ['AC1#1', 'AC1#2'])
})

test('later rounds: a finding that names both criteria keeps none', async () => {
  assert.deepEqual((await retest([tied(['AC1', 'AC2'])])).ran, ALL)
})

test('later rounds: a tied finding with an ac: item and a tied cross-check finding keeps what none of them names', async () => {
  const { ran, kept } = await retest([tied(['ac2 '], { file: './app.js:1' })], {
    unmet: ['AC2'], extra: { 'cross-check': [tied(['AC2'], { title: 'cross bug' })] }, config: { crossCheck: 'always' },
  })
  assert.deepEqual(ran, ['AC2#1', 'AC2#2'])
  assert.deepEqual(kept, ['AC1#1', 'AC1#2'])
})

test('later rounds: changed tests and docs beside the named file do not stop the keeping', async () => {
  const repair = (a) => { bump(a); put(a.cwd, { 'test/app.test.js': 'export const t = 1\n', 'docs/a.md': 'changed\n' }) }
  assert.deepEqual((await retest([tied(['AC2'])], { repair })).ran, ['AC2#1', 'AC2#2'])
})

test('later rounds: a case that also proves a criterion a finding affects runs again', async () => {
  const { ran, kept } = await retest([tied(['AC2'])], { spec: SPEC2.replace('expected: prints 2', 'expected: prints 2 (also proves AC2)') })
  assert.deepEqual(ran, ['AC1#1', 'AC2#1', 'AC2#2'])
  assert.deepEqual(kept, ['AC1#2'])
})

test('later rounds: a repair that rewrote the tested commit keeps nothing by its link', async () => {
  const t = await later(async (a, n) => {
    bump(a)
    if (n === 2) await git(run, a.cwd, ['commit', '-q', '--amend', '-am', 'rewritten'])
  }, { spec: SPEC2, answer: (role, n) => ({ ...two([])(role, 2), findings: role === 'reviewer' && n < 3 ? [tied(['AC2'], { title: `wrong b ${n}` })] : [] }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC2#1', 'AC2#2'])
  assert.deepEqual(keysOf(t, 2), ALL)
})

test('later rounds: commits by others re-run by the changed files, also in a repair round after an interrupted verify round', async () => {
  let cwd
  const t = await later((a, n) => {
    cwd = a.cwd
    if (n === 1) return 'BLOCKED: which value?'
    put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' })
  }, { spec: SPEC2, answer: two(['AC2']), tester: (i, n) => (n === 2 ? { ok: false, error: 'usage limit reached', provider: 'claude' } : {}) })
  assert.equal((await t.engine.execute(t.id, {})).stage, 'blocked')
  put(cwd, { 'app.js': 'export const a = 7\n' })
  await git(run, cwd, ['commit', '-q', '-am', 'by someone else'])
  t.store.update(t.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null })
  assert.equal((await t.engine.execute(t.id, {})).stage, 'paused') // the verify-only round: its tester gives no answer
  assert.deepEqual(keysOf(t, 1), ALL)
  const out = await t.engine.execute(t.id, {}) // the saved ac: item gets its repair now; the others' commit is still untested
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(t.store.get(t.id).history.at(-1).items, [])
  assert.equal(t.of('repairer').length, 2)
  assert.deepEqual(keysOf(t, 2), ALL)
})

for (const [name, files] of [['a docs-only repair', { 'docs/a.md': 'changed\n' }], ['a test-only repair', { 'test/app.test.js': 'export const t = 1\n' }]]) {
  test(`later rounds: ${name} re-runs none (no second tester agent)`, async () => {
    const t = await later((a) => put(a.cwd, files))
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(t.of('tester').length, 1)
    assert.equal(out.notes.filter((n) => /test AC1#\d: passed at [0-9a-f]{10}, unchanged/.test(n.text)).length >= 2, true)
    const media = casesOf(t).map((c) => c.media[0].path)
    assert.ok(media.every((m) => /^tester\/r1-[A-Za-z0-9]{6}\/shot-AC1-\d\.png$/.test(m)) && media.every((m) => existsSync(join(t.proof(), m))))
    assert.ok(existsSync(join(t.proof(), 'mr-section.md')))
  })
}

test('later rounds: a not-run case is never re-run by the tester, and a failed one is, whatever the repair', async () => {
  const t = await later((a) => put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }), {
    tester: (i, n) => (n === 1 ? { 'AC1#1': { status: 'not-run', reason: 'needs the main chat' }, 'AC1#2': { status: 'fail', actual: 'blank' } } : {}),
  })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(keysOf(t, 1), ['AC1#2'])
  assert.deepEqual(casesOf(t).map((c) => c.status), ['not-run', 'pass'])
  assert.ok(logged(out, /test AC1#1: not run, left to the main chat/))
})

test('later rounds: a docs-only repair after a failed case still re-runs the failed case', async () => {
  const t = await later((a) => put(a.cwd, { 'docs/a.md': 'changed\n' }), { tester: (i, n) => (n === 1 ? { 'AC1#1': { status: 'fail', actual: 'x' } } : {}) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1'])
})

test('later rounds: the proof folder is kept apart per round, and the merged manifest lists the cases in the spec order', async () => {
  const t = await later((a) => put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }))
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const dirs = readdirSync(join(t.proof(), 'tester')).sort()
  assert.equal(dirs.length, 2)
  assert.match(dirs[0], /^r1-/)
  assert.match(dirs[1], /^r2-/)
  assert.deepEqual(casesOf(t).map((c) => c.surface), ['CLI (node app.js)', 'browser'])
  assert.equal(dirname(join(t.proof(), 'manifest.json')), t.proof())
})

// ---------------------------------------------------------------- repair round 2: resume, identity, containment

test('a resumed round that repeats its number keeps the evidence of the cases it keeps; the proof report is written again', async () => {
  let paused = true
  const t = await setup({
    tester: (i, n) => (n === 1 ? { 'AC1#2': { status: 'fail', actual: 'blank' } } : {}),
    answer: (role, n) => (role === 'reviewer' && n === 1 ? { ok: false, error: 'usage limit reached' } : report(role)),
  })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'paused', JSON.stringify(first.blocked ?? first.notes))
  const kept = casesOf(t)[0].media[0].path
  assert.ok(existsSync(join(t.proof(), kept)))
  const out = await t.engine.execute(t.id, {}) // resume: the same round number again, AC1#2 runs again
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#2'])
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(casesOf(t)[0].media[0].path, kept, 'the kept case still points at its own evidence')
  assert.ok(existsSync(join(t.proof(), kept)), 'and the file is still there')
  assert.ok(casesOf(t).every((c) => existsSync(join(t.proof(), c.media[0].path))))
  assert.match(readFileSync(join(t.proof(), 'mr-section.md'), 'utf8'), /\| Show a \| 2 \| 0 \| 0 \|/)
  assert.equal(logged(out, /the proof report was not written/), false)
  assert.ok(paused)
})

test('media written as an absolute or ./tester path still counts as used: its evidence folder is not pruned', async () => {
  const t = await setup({
    manifest: (info, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.map((c, i) => ({ ...c, media: c.media.map((m) => ({ ...m, path: i ? `./${m.path}` : join(t.proof(), m.path) })) })) })) }),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(casesOf(t).length, 2)
  for (const c of casesOf(t)) assert.ok(existsSync(resolve(t.proof(), c.media[0].path)), `${c.media[0].path} is still there`)
  assert.match(readFileSync(join(t.proof(), 'mr-section.md'), 'utf8'), /\| Show a \| 2 \| 0 \| 0 \|/)
})

test('a kept case whose evidence file is gone runs again instead of breaking the proof report', async () => {
  const t = await later((a) => {
    rmSync(join(t.proof(), casesOf(t)[0].media[0].path))
    put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' })
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC1#2'])
  assert.ok(casesOf(t).every((c) => existsSync(join(t.proof(), c.media[0].path))))
})

test('a retry gets its own port, data folder, database and evidence folder: a leaked listener of the first try is not reused', async () => {
  const srv = createServer()
  const infos = []
  const t = await setup({
    tester: async (i, n) => { infos.push(i); if (n === 1) { await new Promise((r) => srv.listen(i.port, '127.0.0.1', r)); return { nofile: true } } return {} },
  })
  try {
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(infos.length, 2)
    for (const k of ['port', 'dataDir', 'db', 'evidence']) assert.notEqual(infos[0][k], infos[1][k], k)
    assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
    assert.equal(existsSync(infos[0].evidence), false, 'the failed try left no evidence folder behind')
  } finally { srv.close() }
})

test('database names: two run ids at the length limit that differ only in the disambiguator get different names', () => {
  const a = testDbName(`A-${'long-project-name-'.repeat(4)}-1`, 1, 'AbC123')
  const b = testDbName(`A-${'long-project-name-'.repeat(4)}-2`, 1, 'AbC123')
  assert.notEqual(a, b)
  for (const n of [a, b]) assert.match(n, /^ardhan_test_[a-z0-9_]+_r1_abc123$/)
  assert.ok(a.length <= 63 && testDbName('A-x-1', 123456, 'zzzzzz').length <= 63)
})

test('identity: a tester that omits the first of two AC1 cases: the second is kept as AC1#2, AC1#1 is not-run, and it is not asked again', async () => {
  const t = await setup({ manifest: (i, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.slice(1) })) }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('tester').length, 1, 'a partial answer is not asked again')
  assert.deepEqual(out.tester.cases['AC1#1'].status, 'not-run')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['not-run', 'pass'])
  assert.equal(casesOf(t)[0].reason, 'the tester did not report this case')
  assert.equal(casesOf(t)[1].input, 'open the page', 'the case it did report is AC1#2, matched by its input')
  assert.match(casesOf(t)[1].media[0].path, /shot-AC1-2\.png$/)
})

test('identity: a changed input keeps its status by order; an extra case is dropped with one log line; media in another folder still refuses the manifest', async () => {
  const t = await setup({ tester: () => ({ 'AC1#1': { status: 'not-run', reason: 'needs the main chat' } }), manifest: (i, flows) => {
    const cases = Object.values(flows)[0]
    cases[0].input = 'something else' // renamed: no equal input, so it pairs by order with AC1#1
    cases.push({ ...cases[0], input: 'extra one' }, { ...cases[0], input: 'extra two' })
    return { flows: Object.entries(flows).map(([n, cs]) => ({ name: n, cases: cs })) }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(t.of('tester').length, 1, 'not asked again')
  assert.deepEqual(casesOf(t).map((c) => [c.status, c.input]), [['not-run', 'something else'], ['pass', 'open the page']])
  assert.equal(casesOf(t)[0].reason, 'needs the main chat', 'the renamed case keeps its status and reason')
  assert.equal(out.notes.filter((n) => /the tester reported 2 extra cases/.test(n.text)).length, 1, 'one line for all extras')
  const u = await setup({ manifest: (i, flows) => {
    mkdirSync(join(u.proof(), 'other'), { recursive: true })
    writeFileSync(join(u.proof(), 'other', 'x.png'), PNG)
    Object.values(flows)[0][0].media = [{ path: 'other/x.png', caption: 'x' }]
    return { flows: Object.entries(flows).map(([n, cases]) => ({ name: n, cases })) }
  } })
  const out2 = await u.engine.execute(u.id, {})
  waits(out2)
  assert.ok(casesOf(u).every((c) => c.status === 'not-run' && /outside its own evidence folder/.test(c.reason)), JSON.stringify(casesOf(u)))
})

test('identity: one bad extra case (a status that is none, a missing media file, a null entry) is dropped; the manifest is not refused', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const cases = Object.values(flows)[0]
    cases.push({ ...cases[0], input: 'extra one', status: 'maybe' }, { ...cases[0], input: 'extra two', media: [{ path: `tester/${basename(i.evidence)}/gone.png` }] }, null, { ...cases[0], input: 'extra three', media: [{ caption: 'no path' }] })
    return { flows: [{ name: '', cases }, { name: 'second', cases: 'not a list' }, null] } // a flow with no name or no list is no reason either
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at the first ask')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(out.notes.filter((n) => /the tester reported 4 extra cases/.test(n.text)).length, 1)
})

test('identity: media of an extra case in another folder refuses the manifest too, though the extra case is dropped', async () => {
  const t = await setup({ manifest: (i, flows) => {
    mkdirSync(join(t.proof(), 'other'), { recursive: true })
    writeFileSync(join(t.proof(), 'other', 'x.png'), PNG)
    const cases = Object.values(flows)[0]
    cases.push({ ...cases[0], input: 'extra one', media: [{ path: 'other/x.png', caption: 'x' }] })
    return { flows: Object.entries(flows).map(([n, cs]) => ({ name: n, cases: cs })) }
  } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.ok(casesOf(t).every((c) => c.status === 'not-run' && /outside its own evidence folder/.test(c.reason)), JSON.stringify(casesOf(t)))
})

test('identity: a symlink in the attempt folder that points elsewhere in the proof folder does not count as its own evidence', needLink, async () => {
  const t = await setup({ manifest: (i, flows) => {
    mkdirSync(join(t.proof(), 'other'), { recursive: true })
    writeFileSync(join(t.proof(), 'other', 'x.png'), PNG)
    symlinkSync(join(t.proof(), 'other', 'x.png'), join(i.evidence, 'link.png'))
    Object.values(flows)[0][0].media = [{ path: `tester/${basename(i.evidence)}/link.png`, caption: 'x' }]
    return { flows: Object.entries(flows).map(([n, cs]) => ({ name: n, cases: cs })) }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.ok(casesOf(t).every((c) => c.status === 'not-run' && /outside its own evidence folder/.test(c.reason)), JSON.stringify(casesOf(t)))
})

test('identity: a media file named ..shot.png is inside the attempt folder, not outside it', async () => {
  const t = await setup({ manifest: (i, flows) => {
    writeFileSync(join(i.evidence, '..shot.png'), PNG)
    Object.values(flows)[0][0].media = [{ path: `tester/${basename(i.evidence)}/..shot.png`, caption: 'x' }]
    return { flows: Object.entries(flows).map(([n, cs]) => ({ name: n, cases: cs })) }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
})

test('identity: a matched case is stored under the asked AC id, and a docs-only repair reuses each case\'s own evidence', async () => {
  const pad = (i, flows) => { const cases = Object.values(flows)[0]; cases[0].criterion = ' ac1 '; return { flows: Object.entries(flows).map(([n, cs]) => ({ name: n, cases: cs })) } }
  const first = await setup({ manifest: pad })
  const out1 = await first.engine.execute(first.id, {})
  assert.equal(out1.stage, 'ready', JSON.stringify(out1.blocked ?? out1.notes))
  assert.deepEqual(casesOf(first).map((c) => c.criterion), ['AC1', 'AC1'])
  // an earlier manifest that still has the padded id (written before the id was stored canonical) is read the same way
  const t = await later((a) => {
    const file = join(t.proof(), 'manifest.json')
    writeFileSync(file, readFileSync(file, 'utf8').replace('"criterion": "AC1"', '"criterion": " ac1 "'))
    put(a.cwd, { 'docs/a.md': 'changed\n' })
  }, { manifest: pad })
  const out2 = await t.engine.execute(t.id, {})
  assert.equal(out2.stage, 'ready', JSON.stringify(out2.blocked ?? out2.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(casesOf(t).map((c) => c.media[0].path.replace(/^.*\//, '')), ['shot-AC1-1.png', 'shot-AC1-2.png'], 'each case keeps its own screenshot')
})

test('identity: a tester that copies the brief\'s case key (AC1#1) as its criterion is matched to AC1', async () => {
  // a real tester did this: the brief lists each case as `- AC1#1 · …`, and every case came back not-run
  const t = await setup({ manifest: (i, flows) => {
    Object.values(flows)[0].forEach((c, n) => { c.criterion = `AC1#${n + 1}` })
    return { flows: Object.entries(flows).map(([n, cs]) => ({ name: n, cases: cs })) }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'not asked again')
  assert.deepEqual(casesOf(t).map((c) => [c.criterion, c.status]), [['AC1', 'pass'], ['AC1', 'pass']])
})

test('identity: a tester that reports AC1#2 before AC1#1 with paraphrased inputs keeps each status on its own case', async () => {
  const t = await setup({ tester: () => ({ 'AC1#1': { status: 'not-run', reason: 'needs the main chat' } }), manifest: (i, flows) => {
    const cases = Object.values(flows)[0]
    cases.forEach((c, n) => { c.criterion = `AC1#${n + 1}`; c.input = `reworded ${n + 1}` })
    cases.reverse() // AC1#2 first
    return { flows: [{ name: 'Whatever', cases }] }
  } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('tester').length, 1, 'not asked again')
  assert.deepEqual(casesOf(t).map((c) => [c.criterion, c.status]), [['AC1', 'not-run'], ['AC1', 'pass']])
  assert.equal(casesOf(t)[0].reason, 'needs the main chat')
  assert.match(casesOf(t)[1].media[0].path, /shot-AC1-2\.png$/)
})

test('identity: cases are paired inside their own AC: a case under another AC id never takes a place', async () => {
  const spec = SPEC.replace('## Scope', '- [ ] AC2: b is 3\n## Scope').replace('- AC1 · browser', '- AC2 · browser')
  const both = (role) => ({ ...report(role), criteria: role === 'reviewer' || role === 'cross-check' ? ['AC1', 'AC2'].map((id) => ({ id, met: true, evidence: 'app.js:1', not_run: false })) : [] })
  const t = await setup({ spec, answer: both, manifest: (i, flows) => {
    const cases = Object.values(flows)[0]
    cases.reverse() // the tester reports AC2 first
    return { flows: [{ name: 'Whatever', cases }] }
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(casesOf(t).map((c) => [c.criterion, c.status]), [['AC1', 'pass'], ['AC2', 'pass']])
})

test('evidence: a pass with no media and no actual is not-run; with actual text it is kept; a window surface still needs its screenshot', async () => {
  const noMedia = (fix) => ({ manifest: (i, flows) => { for (const cases of Object.values(flows)) for (const c of cases) { c.media = []; fix(c) } return { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) } } })
  // no media, empty actual: the CLI case is `pass without evidence`, the browser case `without a screenshot`
  const t = await setup(noMedia((c) => { c.actual = '' }))
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('tester').length, 1, 'the manifest is fine, only the passes are not proven')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['not-run', 'not-run'])
  assert.equal(casesOf(t)[0].reason, 'pass without evidence')
  assert.match(casesOf(t)[1].reason, /pass without a screenshot/)
  assert.equal(t.of('repairer').length, 0)
  // no media, actual text: the CLI case stays a pass, the browser case still needs an image
  const u = await setup(noMedia((c) => { c.actual = 'printed 2' }))
  const out2 = await u.engine.execute(u.id, {})
  waits(out2)
  assert.deepEqual(casesOf(u).map((c) => c.status), ['pass', 'not-run'])
  assert.match(casesOf(u)[1].reason, /without a screenshot/)
})

// three web cases; `media(c, n)` names the files of the n-th one (all of them written into the evidence folder)
const THREE = SPEC.split('## Real test')[0] + `## Real test
### Show a
- AC1 · browser · input: open the menu · expected: it slides in
- AC1 · browser · input: send nothing · expected: the page shows an error
- AC1 · browser · input: reload · expected: the page shows 2
`
const WEBM = Buffer.from('1a45dfa3', 'hex')
const withMedia = (names) => (i, flows) => {
  Object.values(flows)[0].forEach((c, n) => {
    c.media = names[n].map((name) => { put(i.evidence, { [name]: name.startsWith('empty') ? '' : name.endsWith('.webm') ? WEBM : PNG }); return { path: `tester/${basename(i.evidence)}/${name}`, caption: name } })
  })
  return { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) }
}

test('evidence: a web case passes with a video alone or a screenshot alone; with neither it is not-run', async () => {
  const t = await setup({ spec: THREE, manifest: withMedia([['menu.webm'], ['error.png'], []]) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass', 'not-run'])
  assert.equal(casesOf(t)[2].reason, 'the tester reported a pass without a screenshot or a video')
})

test('evidence: an empty video or screenshot is no evidence for a web pass; one file with content beside it is', async () => {
  const t = await setup({ spec: THREE, manifest: withMedia([['empty.webm'], ['empty.png'], ['empty-too.webm', 'menu.png']]) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['not-run', 'not-run', 'pass'])
})

test('evidence: a link named .webm to a .json file in its own folder is not a video', needLink, async () => {
  const t = await setup({ spec: THREE, manifest: (i, flows) => {
    const out = withMedia([[], ['error.png'], ['two.png']])(i, flows)
    put(i.evidence, { 'output.json': '{"output":"ok"}' })
    symlinkSync('output.json', join(i.evidence, 'menu.webm'))
    out.flows[0].cases[0].media = [{ path: `tester/${basename(i.evidence)}/menu.webm`, caption: 'menu' }]
    return out
  } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['not-run', 'pass', 'pass'])
})

test('design reviewers: every image is listed once however many cases name it; a video is not listed', async () => {
  const t = await setup({ spec: THREE, files: { 'ui/Button.tsx': 'export const B = 1\n' }, manifest: withMedia([['menu.webm', 'menu.png'], ['shared.png'], ['shared.png']]) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const listed = t.of('ui-reviewer')[0].prompt.match(/^- .*\.(?:png|webm)$/gm).map((l) => basename(l))
  assert.deepEqual(listed, ['menu.png', 'shared.png'])
})

test('evidence: an actual that is not text (an object, a number, blank spaces) is no evidence for a pass', async () => {
  for (const actual of [{}, 2, '   ', null]) {
    const t = await setup({ manifest: (i, flows) => { const c = Object.values(flows)[0][0]; c.media = []; c.actual = actual; return { flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) } } })
    const out = await t.engine.execute(t.id, {})
    waits(out)
    assert.deepEqual([casesOf(t)[0].status, casesOf(t)[0].reason], ['not-run', 'pass without evidence'], JSON.stringify(actual))
  }
})

test('a tester that commits an edit has its commit undone, and the run goes on from the commit it had', async () => {
  let before
  const t = await setup({ tester: async (i, n, a) => {
    before ??= (await git(run, a.cwd, ['rev-parse', 'HEAD'])).stdout.trim()
    put(a.cwd, { 'app.js': 'export const a = 99\n' })
    await git(run, a.cwd, ['commit', '-q', '-am', 'tester edit'])
    return {}
  } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  const worktree = out.worktree.path
  assert.equal((await git(run, worktree, ['rev-parse', 'HEAD'])).stdout.trim(), before, 'HEAD is where it was')
  assert.equal(lf(readFileSync(join(worktree, 'app.js'), 'utf8')), 'export const a = 2\n')
  assert.equal(out.verified.head, before)
  assert.ok(casesOf(t).every((c) => c.status === 'not-run' && /changed the worktree/.test(c.reason)))
  assert.equal((await git(run, worktree, ['log', '--format=%s'])).stdout.includes('tester edit'), false)
})

test('the proof lock is waited for: a report that is still being written does not make the run go on without its proof', async () => {
  const t = await setup()
  const lock = takeLock(`${t.id}.proof`)
  setTimeout(() => releaseLock(lock), 600)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(existsSync(join(t.proof(), 'mr-section.md')))
})

test('a proof lock that stays held blocks the run (no READY, no counts) instead of leaving a stale report', async () => {
  const t = await setup()
  const lock = takeLock(`${t.id}.proof`)
  try {
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'blocked', JSON.stringify(out.notes))
    assert.equal(out.blocked.reason, 'proof_unavailable')
    assert.match(out.blocked.detail, /proof report was not written/)
    assert.equal(out.tester, undefined, 'no tester state is saved without a report')
    assert.equal(existsSync(join(t.proof(), 'index.html')), false)
    assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
  } finally { releaseLock(lock) }
})

test('later rounds: a routed .mdx page repair re-runs the browser case; a docs .mdx repair re-runs none', async () => {
  const seed = { 'app/guide/page.mdx': '# a\n', 'docs/guide.mdx': '# a\n' }
  const page = await later((a) => put(a.cwd, { 'app/guide/page.mdx': '# b\n' }), { files: { 'app.js': 'export const a = 2\n', 'ui/Button.tsx': 'export const B = 1\n', ...seed } })
  const out = await page.engine.execute(page.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(page, 1), ['AC1#2'])
  const docs = await later((a) => put(a.cwd, { 'docs/guide.mdx': '# b\n' }), { files: { 'app.js': 'export const a = 2\n', 'ui/Button.tsx': 'export const B = 1\n', ...seed } })
  const out2 = await docs.engine.execute(docs.id, {})
  assert.equal(out2.stage, 'ready', JSON.stringify(out2.blocked ?? out2.notes))
  assert.equal(docs.of('tester').length, 1)
})

test('a peer reviewer that throws stops the tester: its cases are not recorded not-run and no proof report is written', async () => {
  const t = await setup({
    answer: (role) => { if (role === 'reviewer') throw new Error('backend crashed'); return report(role) },
    tester: async (i, n, a) => { if (!a.signal.aborted) await new Promise((r) => a.signal.addEventListener('abort', r, { once: true })); return { ok: false, error: 'aborted' } },
  })
  const out = await t.engine.execute(t.id, {})
  assert.notEqual(out.stage, 'ready')
  assert.ok(t.of('tester').length <= 1, 'no second ask after the peer stopped it')
  assert.equal(logged(out, /its cases stay not-run/), false)
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
  assert.equal(out.tester, undefined)
})

test('later rounds: a tracked edit that is not committed (a check rewrote a file) counts as a change: a docs-only repair re-runs both cases', async () => {
  const t = await later((a) => put(a.cwd, { 'docs/a.md': 'changed\n' }), { seed: { 'check.mjs': `import { appendFileSync, readFileSync } from 'node:fs'\nif (readFileSync('docs/a.md', 'utf8') === 'changed\\n') appendFileSync('app.js', '// rewritten by a check\\n')\n` } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC1#2'])
})

test('the native engine backend (DSH subagents) starts the tester with its attempt environment', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const requests = []
  const subagents = { async startActivation(spec) {
    requests.push(spec.request)
    return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }), dispose: async () => {} }
  } }
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }))
  const dataDir = mkdtempSync(join(tmpdir(), 'ardhan-tester-'))
  const res = await engine.agent(r.id, 'tester', 'tester', { parent: {}, cwd: repo, prompt: 'x', dataDir, signal: new AbortController().signal })
  assert.equal(res.ok, true, res.error)
  const { env } = requests[0]
  assert.equal(env.CLOUDSDK_CONFIG, join(dataDir, 'no-cloud'))
  for (const k of ['KUBECONFIG', 'DOCKER_CONFIG', 'NETRC']) assert.ok(env[k].startsWith(join(dataDir, 'no-cloud') + sep), k)
})

// ---------------------------------------------------------------- repair round 2: matching, renaming and the extra cases

const refusedWith = (t, re) => assert.ok(casesOf(t).every((c) => c.status === 'not-run' && re.test(c.reason)), JSON.stringify(casesOf(t)))
const flowsOf = (flows, cases) => ({ flows: Object.keys(flows).map((name) => ({ name, cases })) })

test('identity: AC1#1 reported twice: the repeat fills no other place, by input or by order; AC1#2 stays not-run', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const [one, two] = Object.values(flows)[0]
    const cases = [{ ...one, criterion: 'AC1#1' }, { ...two, criterion: 'AC1#1' }] // the repeat even has the input of AC1#2
    return flowsOf(flows, cases)
  } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'not-run'])
  assert.equal(casesOf(t)[1].reason, 'the tester did not report this case')
  assert.equal(out.notes.filter((n) => /the tester reported 1 extra case /.test(n.text)).length, 1)
})

test('identity: an asked case reported as a pass and again as a fail refuses the manifest, never hides the fail', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const [one, two] = Object.values(flows)[0]
    return flowsOf(flows, [one, two, { ...one, status: 'fail' }])
  } })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  refusedWith(t, /reports AC1#1 more than once/)
})

test('identity: a case numbered AC1#9 (nobody asked) fills no place; its media still has to be in the evidence folder', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const [one] = Object.values(flows)[0]
    return flowsOf(flows, [{ ...one, criterion: 'AC1#1' }, { ...one, criterion: 'AC1#9', input: 'open the page' }])
  } })
  const out = await t.engine.execute(t.id, {})
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'not-run'])
  const outside = await setup({ manifest: (i, flows) => {
    mkdirSync(join(outside.proof(), 'other'), { recursive: true })
    writeFileSync(join(outside.proof(), 'other', 'x.png'), PNG)
    const [one] = Object.values(flows)[0]
    return flowsOf(flows, [{ ...one, criterion: 'AC1#1' }, { ...one, criterion: 'AC1#1', media: [{ path: 'other/x.png' }] }])
  } })
  await outside.engine.execute(outside.id, {})
  refusedWith(outside, /outside its own evidence folder/)
})

test('identity: an extra case whose criterion or input is no text (an object with no toString) is dropped, and the valid cases are kept', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const cases = Object.values(flows)[0]
    cases.push({ ...cases[0], criterion: { toString: null }, input: { toString: null } }, { ...cases[0], criterion: 'AC1', input: { toString: null } })
    return flowsOf(flows, cases)
  } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at the first ask')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(out.notes.filter((n) => /the tester reported 2 extra cases/.test(n.text)).length, 1)
})

test('identity: a matched pass whose media item has no path is refused, not made a quiet not-run', async () => {
  const t = await setup({ manifest: (i, flows) => {
    const cases = Object.values(flows)[0]
    cases[1].media = [{ caption: 'no path' }] // the browser case: no usable screenshot
    return flowsOf(flows, cases)
  } })
  await t.engine.execute(t.id, {})
  assert.equal(t.of('tester').length, 2, 'refused, asked once more')
  refusedWith(t, /its manifest is refused/)
})

test('identity: a missing extra attachment below an in-folder link to another folder is refused as outside; a link loop is not a missing file', async (c) => {
  const away = mkdtempSync(join(tmpdir(), 'ardhan-away-'))
  const t = await setup({ manifest: (i, flows) => {
    symlinkSync(away, join(i.evidence, 'link'), 'junction')
    const cases = Object.values(flows)[0]
    cases.push({ ...cases[0], input: 'extra one', media: [{ path: `tester/${basename(i.evidence)}/link/gone.png` }] })
    return flowsOf(flows, cases)
  } })
  await t.engine.execute(t.id, {})
  refusedWith(t, /outside its own evidence folder/)
  if (!CAN_LINK) return c.diagnostic('file symlink not allowed here (EPERM): link loop case not run')
  const loop = await setup({ manifest: (i, flows) => {
    symlinkSync('loop', join(i.evidence, 'loop'))
    const cases = Object.values(flows)[0]
    cases.push({ ...cases[0], input: 'extra one', media: [{ path: `tester/${basename(i.evidence)}/loop/x.png` }] })
    return flowsOf(flows, cases)
  } })
  await loop.engine.execute(loop.id, {})
  refusedWith(loop, /cannot be checked \(ELOOP\)/)
})

test('results: a file whose name holds a secret as its extension gets no extension; an attachment of the same attempt is kept', async () => {
  const t = await setup({ manifest: withFiles((i) => { writeFileSync(join(i.evidence, 'token=.abc1'), 'x'); writeFileSync(join(i.evidence, 'token=.zz.png'), PNG) }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const names = readdirSync(join(t.proof(), 'tester'), { recursive: true }).map((n) => n.replaceAll('\\', '/'))
  assert.ok(names.some((n) => /\/redacted-1$/.test(n)), names.join(' '))
  assert.ok(names.some((n) => /\/redacted-1\.png$/.test(n)), 'a real image extension stays')
  assert.deepEqual(names.filter((n) => /abc1|\.zz/.test(n)), [], 'no name keeps the value')
})

test('results: an in-folder link to an image whose name holds a secret: the manifest follows the link to the renamed image', needLink, async () => {
  const t = await setup({ manifest: withFiles((i, first) => {
    writeFileSync(join(i.evidence, 'token=example123.png'), PNG)
    symlinkSync('token=example123.png', join(i.evidence, 'shot.png'))
    first.media.push(attached(i, 'shot.png'))
  }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1, 'accepted at the first ask')
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  const named = casesOf(t)[0].media[1].path
  assert.match(named, /^tester\/r1-[A-Za-z0-9]{6}\/redacted-1\.png$/)
  assert.deepEqual(readFileSync(join(t.proof(), named)), PNG)
})


// ---------------------------------------------------------------- flow video: the tester's recording and timed steps reach the proof manifest

const flowDoc = (flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases })) })
/** A manifest whose one flow has `media(info)` added (it may write files): the name is written in other case and spacing than the spec's. */
const flowVideo = (media) => (i, flows) => { const doc = flowDoc(flows); Object.assign(doc.flows[0], media(i), { name: ` ${doc.flows[0].name.toUpperCase().replace(' ', '   ')} ` }); return doc }
/** A file of the attempt's evidence folder (nested folders are made): its path as the manifest writes it. */
const evidenceFile = (i, file, body = 'not a real video') => { mkdirSync(join(i.evidence, dirname(file)), { recursive: true }); writeFileSync(join(i.evidence, file), body); return `tester/${basename(i.evidence)}/${file}` }
const flowOf = (t) => merged(t).flows[0]

test('flow video: a recording and its steps land on the spec flow of the same name, found by case and spacing; the cases keep their statuses', async () => {
  const t = await setup({ manifest: flowVideo((i) => ({ recording: evidenceFile(i, 'video/flow.webm'), steps: [{ at: 0, caption: 'Open the page' }, { at: 1.5, caption: 'Save', image: evidenceFile(i, 'shots/save.png', PNG) }] })) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const f = flowOf(t)
  assert.equal(f.name, 'Show a')
  assert.match(f.recording, /^tester\/r1-[A-Za-z0-9]{6}\/video\/flow\.webm$/)
  assert.deepEqual(f.steps.map((s) => [s.at, s.caption]), [[0, 'Open the page'], [1.5, 'Save']])
  assert.match(f.steps[1].image, /^tester\/r1-[A-Za-z0-9]{6}\/shots\/save\.png$/)
  assert.ok(existsSync(join(t.proof(), f.recording)))
  assert.deepEqual(casesOf(t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(logged(out, /dropped/), false)
})

for (const c of [
  { name: 'a recording outside the evidence folder', media: (i, t) => { writeFileSync(join(t.proof(), 'elsewhere.webm'), 'x'); return { recording: 'elsewhere.webm' } }, why: /recording dropped, it is outside its evidence folder/ },
  { name: 'a recording that is not there', media: (i) => ({ recording: `tester/${basename(i.evidence)}/gone.webm` }), why: /recording dropped, its file is not there/ },
  { name: 'a recording of a type the report does not play', media: (i) => ({ recording: evidenceFile(i, 'flow.txt') }), why: /recording dropped, its file type is not accepted/ },
  { name: 'a recording that is no path', media: () => ({ recording: { path: 'x.webm' } }), why: /recording dropped, it names no file/ },
  { name: 'steps with no recording', media: () => ({ steps: [{ at: 0, caption: 'Open' }] }), why: /steps dropped, they need a recording/ },
]) {
  test(`flow video: ${c.name} is dropped with a note; the cases are still recorded`, async () => {
    const t = await setup({ manifest: (i, flows) => flowVideo((x) => c.media(x, t))(i, flows) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.ok(logged(out, c.why), JSON.stringify(out.notes))
    assert.equal(t.of('tester').length, 1, 'no second ask')
    assert.deepEqual([flowOf(t).recording, flowOf(t).steps], [undefined, undefined])
    assert.deepEqual(casesOf(t).map((x) => x.status), ['pass', 'pass'])
  })
}

test('flow video: a flow no spec flow has the name of is dropped with a note', async () => {
  const t = await setup({ manifest: (i, flows) => { const doc = flowDoc(flows); doc.flows.push({ name: 'Another flow', recording: evidenceFile(i, 'other.webm'), steps: [], cases: [] }); return doc } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(logged(out, /tester flow "Another flow": no flow of the spec has this name/))
  assert.equal(flowOf(t).recording, undefined)
})

test('flow video: a step with a bad at, out of order, a bad image or a missing file is dropped with its own note; the valid steps stay', async () => {
  const t = await setup({ manifest: flowVideo((i) => ({ recording: evidenceFile(i, 'flow.webm'), steps: [
    { at: -1, caption: 'negative' }, { at: 1, caption: 'A' }, { at: 1, caption: 'same time' }, { at: 2, caption: 'wrong type', image: evidenceFile(i, 'x.txt') },
    { at: 3, caption: 'C' }, { at: 2.5, caption: 'back' }, { at: 'soon', caption: 'text' }, { at: 4, caption: 'no file', image: `tester/${basename(i.evidence)}/gone.png` }, null,
  ] })) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(flowOf(t).steps, [{ at: 1, caption: 'A' }, { at: 3, caption: 'C' }])
  const dropped = out.notes.filter((n) => /step \d+ dropped/.test(n.text)).map((n) => /step (\d+) dropped: (.*)$/.exec(n.text).slice(1))
  assert.deepEqual(dropped.map((d) => d[0]), ['1', '3', '4', '6', '7', '8', '9'])
  assert.match(dropped[3][1], /later than the step before/)
  assert.match(dropped[2][1], /file type is not accepted/)
  assert.match(dropped[5][1], /its file is not there/)
})

/** Round 1 films the flow; round 2 (`second`: the manifest of the second ask, default: no video) runs after a repair. */
const filmed = (repair, second = (i, flows) => flowDoc(flows)) => {
  let asks = 0
  return later(repair, { manifest: (i, flows) => (++asks === 1 ? flowVideo((x) => ({ recording: evidenceFile(x, 'flow.webm'), steps: [{ at: 0, caption: 'Open' }] }))(i, flows) : second(i, flows)) })
}

test('flow video: a flow whose cases did not re-run keeps its recording and steps', async () => {
  const t = await filmed((a) => put(a.cwd, { 'docs/a.md': 'changed\n' }), undefined)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(flowOf(t).steps, [{ at: 0, caption: 'Open' }])
  assert.ok(existsSync(join(t.proof(), flowOf(t).recording)))
})

test('flow video: a flow whose cases all ran again, with no new recording, keeps the earlier one; its folder is not pruned', async () => {
  const t = await filmed(bump)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC1#2'])
  const f = flowOf(t)
  assert.match(f.recording, /^tester\/r1-/)
  assert.ok(existsSync(join(t.proof(), f.recording)), 'the folder holds nothing else any case points to')
  assert.match(f.cases[0].media[0].path, /^tester\/r2-/)
})

test('flow video: a new recording replaces the earlier one, and the folder of the old one goes', async () => {
  const t = await filmed(bump, flowVideo((i) => ({ recording: evidenceFile(i, 'second.webm'), steps: [{ at: 0, caption: 'Again' }] })))
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const f = flowOf(t)
  assert.match(f.recording, /^tester\/r2-[A-Za-z0-9]{6}\/second\.webm$/)
  assert.deepEqual(f.steps, [{ at: 0, caption: 'Again' }])
  assert.deepEqual(readdirSync(join(t.proof(), 'tester')).map((d) => d.slice(0, 2)), ['r2'])
})

test('flow video: a recording or step image of a folder or file whose name holds a secret follows its new name', async () => {
  const t = await setup({ manifest: flowVideo((i) => ({ recording: evidenceFile(i, 'password=hunter2abc/flow.webm'), steps: [{ at: 0, caption: 'Open', image: evidenceFile(i, 'token=example123.png', PNG) }] })) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const f = flowOf(t)
  assert.match(f.recording, /^tester\/r1-[A-Za-z0-9]{6}\/redacted-1\/flow\.webm$/)
  assert.match(f.steps[0].image, /^tester\/r1-[A-Za-z0-9]{6}\/redacted-1\.png$/)
  assert.deepEqual(leaksIn(t, /hunter2abc|example123/), [], 'no file name or text holds the value')
})

// ---------------------------------------------------------------- the app map

const MAP = 'Start: PORT=$PORT DATABASE_URL=<name> npm start\nSeed: npm run seed\nSign in: the /login form with the seeded user\nScreen /items: click New, selector [data-test=new]\n'
const savedMap = (repo) => join(process.env.ARDHAN_HOME, 'projects', `${basename(repo)}.app-map.md`)
const mapNotes = (out) => out.notes.filter((n) => /app map/.test(n.text))
/** A run whose tester writes `app-map.md` into its evidence folder as `write(evidenceDir, home)` does. */
const mapped = async (write, before) => {
  const t = await setup({ tester: (info) => { write(info.evidence); return {} } })
  before?.(t)
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  return { t, out }
}

test('app map: saved redacted to the projects folder and given to the next tester run', async () => {
  const { t, out } = await mapped((ev) => writeFileSync(join(ev, 'app-map.md'), `${MAP}Deploy key: API_TOKEN=abcd1234efgh5678ijkl9999\n`))
  const saved = readFileSync(savedMap(t.repo), 'utf8')
  assert.equal(saved, `${MAP}Deploy key: API_TOKEN=<REDACTED>`)
  assert.ok(!saved.includes('abcd1234efgh5678ijkl9999'))
  assert.deepEqual(mapNotes(out), [])
  assert.deepEqual(readdirSync(join(process.env.ARDHAN_HOME, 'projects')), [basename(savedMap(t.repo))]) // no tmp file left
  assert.equal((await git(run, t.repo, ['status', '--porcelain'])).stdout.trim(), '') // nothing in the repo
  assert.ok(!existsSync(join(out.worktree.path, 'app-map.md')))
  assert.doesNotMatch(t.of('tester')[0].prompt, /`+app-map\n/) // the first run had none to read

  // the next run of the same repo: its tester reads the saved text, fenced as possibly stale
  const r2 = t.store.save({ ...newRun(t.store, { sessionId: 's', repo: t.repo, goal: 'set a to 2' }), spec: { title: 'Set a', text: SPEC, sha256: sha256(SPEC) }, criteria: parseCriteria(SPEC) })
  const out2 = await t.engine.execute(r2.id, {})
  assert.equal(out2.stage, 'ready', JSON.stringify(out2.blocked ?? out2.notes))
  const [, second] = t.of('tester')
  assert.ok(second.prompt.includes(`app-map\n${MAP}Deploy key: API_TOKEN=<REDACTED>\n`), 'the redacted map reaches the next prompt')
  assert.match(second.prompt, /it may be stale: verify before relying on it/)
  assert.equal(readFileSync(savedMap(t.repo), 'utf8'), `${MAP}Deploy key: API_TOKEN=<REDACTED>`) // this tester wrote none: unchanged
  assert.deepEqual(mapNotes(out2), [])
})

test('app map: over cap keeps the old one; missing/empty/symlink writes nothing; a failed save is one log line', async () => {
  const OLD = 'Old map: npm start\n'
  const keepOld = (t) => { mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true }); writeFileSync(savedMap(t.repo), OLD) }

  // over 8000 characters: the old map stays byte-identical, one line says why
  const over = await mapped((ev) => writeFileSync(join(ev, 'app-map.md'), 'x'.repeat(8001)), keepOld)
  assert.equal(readFileSync(savedMap(over.t.repo), 'utf8'), OLD)
  assert.equal(mapNotes(over.out).length, 1)
  assert.match(mapNotes(over.out)[0].text, /app map not saved: its 8001 characters is over the 8000 character cap; the earlier map is kept/)
  const exact = await mapped((ev) => writeFileSync(join(ev, 'app-map.md'), `${'x'.repeat(7998)}\n\n`), keepOld) // trailing blanks do not count
  assert.equal(readFileSync(savedMap(exact.t.repo), 'utf8'), 'x'.repeat(7998))

  // a map within the cap whose redacted form is over it (a short secret becomes <REDACTED>): the old map stays, one line says why
  const grows = `${'a'.repeat(7985)}\npassword=abc`
  assert.ok(grows.length <= 8000)
  const expanded = await mapped((ev) => writeFileSync(join(ev, 'app-map.md'), grows), keepOld)
  assert.equal(readFileSync(savedMap(expanded.t.repo), 'utf8'), OLD)
  assert.equal(mapNotes(expanded.out).length, 1)
  assert.match(mapNotes(expanded.out)[0].text, /^app map not saved: its redacted form of \d+ characters is over the 8000 character cap; the earlier map is kept$/)
  const fits = await mapped((ev) => writeFileSync(join(ev, 'app-map.md'), `${'a'.repeat(7900)}\npassword=abc`)) // grows but stays within the cap
  assert.equal(readFileSync(savedMap(fits.t.repo), 'utf8'), `${'a'.repeat(7900)}\npassword=<REDACTED>`)

  // a map file swapped for a symlink while the engine reads it: the link is never followed, so the text outside never lands in the map
  const stolen = 'STOLEN-FROM-OUTSIDE'
  const secretFile = join(mkdtempSync(join(tmpdir(), 'ardhan-mapsrc-')), 'other.md')
  writeFileSync(secretFile, stolen)
  const SWAP = `
    const fs = require('node:fs'), [dir, target] = process.argv.slice(1), f = dir + '/app-map.md'
    for (let i = 0; ; i++) {
      const t = dir + '/swap-' + (i % 2)
      try { fs.rmSync(t, { force: true }); i % 2 ? fs.symlinkSync(target, t) : fs.writeFileSync(t, 'Start: npm start'); fs.renameSync(t, f) } catch {}
    }`
  for (let i = 0; i < 3; i++) {
    let child
    const raced = await mapped((ev) => { child = spawn(process.execPath, ['-e', SWAP, '--', ev, secretFile], { stdio: 'ignore' }) })
    child.kill()
    if (existsSync(savedMap(raced.t.repo))) assert.ok(!readFileSync(savedMap(raced.t.repo), 'utf8').includes(stolen), 'a swapped-in link is never read')
  }

  // no map, an empty one, a blank one, a symlink to a good file, a folder: nothing written, nothing logged
  const outside = join(mkdtempSync(join(tmpdir(), 'ardhan-mapsrc-')), 'real.md')
  writeFileSync(outside, MAP)
  const quiet = {
    none: () => {},
    empty: (ev) => writeFileSync(join(ev, 'app-map.md'), ''),
    blank: (ev) => writeFileSync(join(ev, 'app-map.md'), ' \n\t\n'),
    ...(CAN_LINK ? { symlink: (ev) => symlinkSync(outside, join(ev, 'app-map.md')) } : {}),
    folder: (ev) => mkdirSync(join(ev, 'app-map.md')),
  }
  for (const [name, write] of Object.entries(quiet)) {
    const first = await mapped(write)
    assert.ok(!existsSync(savedMap(first.t.repo)), name)
    assert.deepEqual(mapNotes(first.out), [], name)
    const again = await mapped(write, keepOld)
    assert.equal(readFileSync(savedMap(again.t.repo), 'utf8'), OLD, name) // an earlier map is left alone
    assert.deepEqual(mapNotes(again.out), [], name)
  }

  // a projects path that cannot be written: one line, the tester's cases are kept, the run goes on
  const failed = await mapped((ev) => writeFileSync(join(ev, 'app-map.md'), MAP), () => writeFileSync(join(process.env.ARDHAN_HOME, 'projects'), 'a file, not a folder'))
  assert.equal(mapNotes(failed.out).length, 1)
  assert.match(mapNotes(failed.out)[0].text, /^app map not saved \(\w+\); the tester's cases are kept$/)
  assert.deepEqual(casesOf(failed.t).map((c) => c.status), ['pass', 'pass'])
  assert.equal(failed.out.outcome, 'READY')
})

// ---------------------------------------------------------------- a tester that was cut off keeps its finished cases

const SPEC3 = `${SPEC}- AC1 · CLI (node app.js -v) · input: run it with -v · expected: prints v2
`
const ALL3 = ['AC1#1', 'AC1#2', 'AC1#3']
const STALL = { ok: false, error: 'tester stalled: no output for 10 min, stopped', stopReason: 'stalled' }
const LIMIT = { ok: false, error: 'usage limit reached', provider: 'claude' }
/** The first try finishes AC1#1 and AC1#2 and ends with `end`; a later try passes what it is asked. */
const cutOnce = (end = STALL) => (i, n) => (n === 1 ? { 'AC1#3': null, cut: end } : {})
const evidenceOf = (t, n) => basename(given(t.of('tester')[n].prompt).evidence)
const folderOf = (c) => c.media[0].path.split('/')[1]
const statusesOf = (t) => casesOf(t).map((c) => c.status)
const ready = (out) => assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))

test('cut off: a tester stopped by its time limit keeps its finished cases; the second try is asked for the rest only', async () => {
  const t = await setup({
    spec: SPEC3,
    config: { agentTimeoutMinutes: 0.02 },
    tester: (i, n) => {
      if (n > 1) return {}
      writeFileSync(join(i.evidence, 'manifest.tmp.json'), '{"flows": [') // cut in the middle of a replace
      writeFileSync(join(i.evidence, 'AC1-3-response.json'), '{"password": "hunter3abc') // cut in the middle of the unfinished case
      return { 'AC1#1': { status: 'pass', actual: 'password: hunter2abc' }, 'AC1#3': null, cut: (a) => new Promise((r) => {
        const alive = setInterval(() => {}, 100) // the engine's time limit timer does not keep the process alive by itself
        const stop = () => { clearInterval(alive); r({ ok: false, error: 'aborted', stopReason: 'cancelled' }) }
        if (a.signal.aborted) stop(); else a.signal.addEventListener('abort', stop, { once: true })
      }) }
    },
    // the cut try also has a recording of the whole flow
    manifest: (i, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => {
      if (cases.length !== 2) return { name, cases }
      writeFileSync(join(i.evidence, 'flow.webm'), 'x')
      return { name, cases, recording: `tester/${basename(i.evidence)}/flow.webm` }
    }) }),
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.equal(t.of('tester').length, 2)
  assert.deepEqual([keysOf(t, 0), keysOf(t, 1)], [ALL3, ['AC1#3']])
  assert.doesNotMatch(t.of('tester')[0].prompt, /already proven/)
  assert.match(t.of('tester')[1].prompt, /already proven/)
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'pass'])
  assert.deepEqual(casesOf(t).map(folderOf), [evidenceOf(t, 0), evidenceOf(t, 0), evidenceOf(t, 1)])
  assert.ok(casesOf(t).every((c) => existsSync(join(t.proof(), c.media[0].path))))
  assert.equal(merged(t).flows[0].recording, undefined, 'a cut try\'s recording of a flow can be incomplete')
  assert.equal(casesOf(t)[0].actual, 'password: <REDACTED>')
  assert.deepEqual(leaksIn(t, /hunter2abc/), [])
  assert.equal(existsSync(join(t.proof(), 'tester', evidenceOf(t, 0), 'manifest.tmp.json')), false)
  assert.equal(existsSync(join(t.proof(), 'tester', evidenceOf(t, 0), 'AC1-3-response.json')), false, 'broken JSON cannot be redacted')
  assert.deepEqual(leaksIn(t, /hunter3abc/), [])
  assert.ok(logged(out, /test AC1#1: finished before the tester was cut off, kept/))
})

test('cut off: a second try that is cut too keeps its finished cases; only the case with no result is not-run', async () => {
  const t = await setup({ spec: SPEC3, tester: (i, n) => (n === 1 ? { 'AC1#2': null, 'AC1#3': null, cut: STALL } : { 'AC1#3': null, cut: { ok: false, error: 'tester ran past its time limit, stopped', stopReason: 'timeout' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('tester').length, 2, 'no third try')
  assert.deepEqual(keysOf(t, 1), ['AC1#2', 'AC1#3'])
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'not-run'])
  assert.match(casesOf(t)[2].reason, /ran past its time limit/)
  assert.deepEqual(out.mainChat.cases, ['AC1#3'])
})

test('cut off: no second try when the cut try finished every case', async () => {
  const t = await setup({ spec: SPEC3, tester: () => ({ cut: STALL }) })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'pass'])
  assert.equal(logged(out, /asking it once more|stay not-run/), false)
  assert.equal(out.steps.find((s) => s.key === 'tester').state, 'done')
})

test('cut off: a case reported not-run, or passed without the screenshot its surface needs, is asked again', async () => {
  const t = await setup({
    spec: SPEC3,
    tester: (i, n) => (n === 1 ? { 'AC1#1': { status: 'not-run', reason: 'needs the main chat' }, cut: STALL } : {}),
    manifest: (i, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.map((c) => (cases.length === 3 && c.input === 'open the page' ? { ...c, media: [] } : c)) })) }),
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(keysOf(t, 1), ['AC1#1', 'AC1#2'])
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'pass'])
})

const changed = (i, flows, edit) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: cases.map(edit) })) })
for (const [name, first] of [
  ['it finished no case (no manifest)', () => STALL],
  ['its manifest is not JSON', () => ({ cut: STALL })],
  ['one case it reports is refused', () => ({ 'AC1#3': null, cut: STALL })],
  ['it changed a tracked file', (i, a) => { put(a.cwd, { 'app.js': 'export const a = 99\n' }); return { cut: STALL } }],
  ['it ran on another model', () => ({ cut: { ...STALL, model: 'claude-haiku-5-5' } })],
  ['it ran on another provider', () => ({ cut: { ...STALL, provider: 'codex' } })],
  ['its real route is unknown', () => ({ cut: { ...STALL, routeUnknown: true } })],
]) {
  test(`cut off: nothing of the try is kept when ${name}; every case is asked again`, async () => {
    const t = await setup({
      spec: SPEC3,
      tester: (i, n, a) => (n === 1 ? first(i, a) : STALL),
      manifest: /not JSON/.test(name) ? () => '{"flows": [' : /refused/.test(name) ? (i, flows) => changed(i, flows, (c) => (c.input === 'run it' ? { ...c, media: [{ path: `tester/${basename(i.evidence)}/gone.png` }] } : c)) : undefined,
    })
    const out = await t.engine.execute(t.id, {})
    waits(out)
    assert.deepEqual(keysOf(t, 1), ALL3)
    assert.deepEqual(statusesOf(t), ['not-run', 'not-run', 'not-run'])
    assert.deepEqual(readdirSync(join(t.proof(), 'tester')), [], 'no evidence folder is left')
    assert.equal(logged(out, /finished before the tester was cut off/), false)
  })
}

test('cut off: Hermes naming the provider of the role is the same route', async () => {
  const t = await setup({ spec: SPEC3, tester: cutOnce({ ...STALL, provider: 'anthropic' }) })
  ready(await t.engine.execute(t.id, {}))
  assert.deepEqual(keysOf(t, 1), ['AC1#3'])
})

test('cut off: a quota hit of a non-Claude tester pauses with its cases; no Claude tester takes over its evidence folder', async () => {
  const t = await setup({ spec: SPEC3, tester: cutOnce({ ok: false, error: 'usage limit reached' }) })
  t.engine.d.roles = () => ({ ...resolveRoles(catalog), tester: { provider: 'codex', model: 'gpt-x' } })
  const paused = await t.engine.execute(t.id, {})
  assert.equal(paused.stage, 'paused', JSON.stringify(paused.blocked ?? paused.notes))
  assert.equal(t.of('tester').length, 1)
  ready(await t.engine.execute(t.id, {}))
  assert.deepEqual(keysOf(t, 1), ['AC1#3'])
})

for (const [which, of] of [['the kept case', 0], ['the other case', 1]]) {
  test(`cut off: an unnumbered report with the input of a kept case fills no place, even with the expected text of ${which}`, async () => {
    const asked = []
    const t = await setup({
      spec: SPEC.replace(/- AC1 · browser[^\n]*/, '- AC1 · CLI (node app.js) · input: run it · expected: exits 0'),
      tester: (i, n) => (n === 1 ? { 'AC1#2': null, cut: STALL } : {}),
      manifest: (i, flows) => {
        const [flow, cases] = Object.entries(flows)[0]
        asked.push(cases[0])
        if (asked.length === 1) return { flows: [{ name: flow, cases }] }
        const { surface, input, expected } = asked[of]
        return { flows: [{ name: flow, cases: [{ ...cases[0], criterion: 'AC1', surface, input, expected }] }] }
      },
    })
    waits(await t.engine.execute(t.id, {}))
    assert.deepEqual(statusesOf(t), ['pass', 'not-run'])
  })
}

test('later rounds: an unnumbered repeat of a case kept from the earlier round does not prove the one asked again', async () => {
  const spec = SPEC.replace('open the page', 'run it')
  const t = await later((a) => put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }), {
    spec,
    manifest: (i, flows) => {
      const [flow, cases] = Object.entries(flows)[0]
      if (cases.length === 2) return { flows: [{ name: flow, cases }] }
      return { flows: [{ name: flow, cases: [{ ...cases[0], criterion: 'AC1', surface: 'CLI (node app.js)', expected: 'prints 2' }] }] }
    },
  })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(statusesOf(t), ['pass', 'not-run'])
})

test('cut off: a tester the backend refused for its model keeps nothing and is not asked again', async () => {
  const t = await setup({ spec: SPEC3, tester: () => ({ cut: { ok: false, mismatch: true, error: 'tester ran on model x, not y' } }) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('tester').length, 1)
  assert.deepEqual(statusesOf(t), ['not-run', 'not-run', 'not-run'])
})

test('cut off: a second try that reports a kept case again does not replace it, and its repeat fills no other place', async () => {
  const t = await setup({
    spec: SPEC3,
    tester: (i, n) => (n === 1 ? { 'AC1#2': null, 'AC1#3': null, cut: STALL } : {}),
    manifest: (i, flows) => {
      const [name, cases] = Object.entries(flows)[0]
      if (cases[0].input === 'run it') return { flows: [{ name, cases }] } // the first try
      const again = { criterion: 'AC1', surface: cases[0].surface, input: 'run it', expected: 'prints 2', actual: 'blank', status: 'fail' }
      return { flows: [{ name, cases: [{ ...cases[0], criterion: 'AC1#2' }, again, { ...again, criterion: 'AC1#1' }] }] }
    },
  })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'not-run'])
  assert.equal(folderOf(casesOf(t)[0]), evidenceOf(t, 0))
  assert.equal(t.of('repairer').length, 0)
})

test('cut off: a usage limit pauses the run; on resume only the unfinished case is asked', async () => {
  const t = await setup({ spec: SPEC3, tester: cutOnce(LIMIT) })
  const paused = await t.engine.execute(t.id, {})
  assert.equal(paused.stage, 'paused', JSON.stringify(paused.blocked ?? paused.notes))
  assert.equal(t.of('tester').length, 1)
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(keysOf(t, 1), ['AC1#3'])
  assert.match(t.of('tester')[1].prompt, /already proven/)
  assert.ok(logged(out, /test AC1#1: answered before the run stopped, kept/))
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'pass'])
  assert.deepEqual(casesOf(t).map(folderOf), [evidenceOf(t, 0), evidenceOf(t, 0), evidenceOf(t, 1)])
  assert.equal(out.testerPartial, undefined)
})

/** The first try is cut with two cases; the run is stopped while the second try works. */
const stoppedAfterCut = async () => {
  const t = await setup({
    spec: SPEC3,
    tester: (i, n) => {
      if (n === 1) return { 'AC1#3': null, cut: STALL }
      if (n > 2) return {}
      t.engine.cancel(t.id)
      return { 'AC1#3': null, cut: { ok: false, error: 'cancelled', stopReason: 'cancelled' } }
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
  return { t, stopped: out }
}

test('cut off: a run stopped after a cut goes on with the kept cases when it resumes', async () => {
  const { t } = await stoppedAfterCut()
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(keysOf(t, 2), ['AC1#3'])
  assert.deepEqual(statusesOf(t), ['pass', 'pass', 'pass'])
})

for (const [name, change] of [
  ['the head moved', async (t, stopped) => {
    put(stopped.worktree.path, { 'app.js': 'export const a = 4\n' })
    await git(run, stopped.worktree.path, ['commit', '-q', '-am', 'a human edit'])
  }],
  ['the user added a decision', (t) => t.store.update(t.id, (x) => { (x.corrections ??= []).push({ kind: 'note', text: 'show 2 in bold', stage: 'review', at: Date.now() }) })],
]) {
  test(`cut off: no kept case is used once ${name}`, async () => {
    const { t, stopped } = await stoppedAfterCut()
    await change(t, stopped)
    const out = await t.engine.execute(t.id, {})
    ready(out)
    assert.deepEqual(keysOf(t, 2), ALL3)
    assert.equal(logged(out, /answered before the run stopped, kept/), false)
  })
}

test('cut off: a kept fail is one repair item; the proof holds every case once, in the spec order', async () => {
  let atRepair
  const t = await setup({
    spec: SPEC3,
    tester: (i, n) => (n === 1 ? { 'AC1#1': { status: 'fail', actual: 'blank' }, 'AC1#3': null, cut: STALL } : {}),
    repair: (a) => { atRepair = casesOf(t).map((c) => [c.input, c.status]); bump(a) },
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(keysOf(t, 1), ['AC1#3'])
  assert.deepEqual(atRepair, [['run it', 'fail'], ['open the page', 'pass'], ['run it with -v', 'pass']])
  assert.deepEqual(out.history[0].items, ['test:AC1:1'])
})
