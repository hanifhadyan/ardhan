// The run review stage: the code reviewer (always), the security reviewer (risky diffs), the UI and UX reviewers (UI files) and
// the cross-check start together; their blocking findings make one repair round; later rounds re-run only what failed or what the
// repair touched, and every later review looks at the repair diff only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, renameSync, rmSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, reviewMode, sha256 } from '../src/engine.js'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { tasksOf } from '../src/team.js'
import { mrBody } from '../src/forge.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const SPEC = '# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n'
const SPECIALISTS = ['security-reviewer', 'ui-reviewer', 'ux-reviewer']
const REVIEWERS = ['reviewer', 'cross-check', ...SPECIALISTS]
const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text) } }
const logged = (out, re) => out.notes.some((n) => re.test(n.text))
const FULL = /Later review rounds look only at the repair, so report every CRITICAL and MAJOR problem you can find now/

async function makeRepo(config = {}, seed) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-spec-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  put(dir, { 'check.mjs': 'process.exit(0)', 'app.js': 'export const a = 1\n', ...seed })
  put(dir, { '.ardhan/project.json': JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'off', ...config }) })
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

const major = (title, file = 'app.js') => ({ severity: 'MAJOR', title, file, line: 1, detail: `${title} detail` })
const minor = (title, file = 'ui/Button.tsx') => ({ severity: 'MINOR', title, file, line: 1, detail: `${title} detail` })
/** A reviewer's answer: the code reviewer and the cross-check answer the criterion, a specialist leaves criteria empty. */
const report = (role, findings = []) => ({ ready: !findings.some((f) => f.severity !== 'MINOR'), summary: `${role} said`, criteria: role === 'reviewer' || role === 'cross-check' ? [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }] : [], findings })

/**
 * A run on a fresh repo with a fake `runAgent` (the pattern of engine.test.mjs). The implementer writes `files`, the repairer is
 * `repair(args, n, run)`, a reviewer answers `answer(role, n)` (n counts that role's calls). `expect`: the roles of the first review
 * round; every one of their answers is held until all of them have started, so a serial engine fails with `held`.
 */
async function setup({ config, seed, files = { 'app.js': 'export const a = 2\n' }, implement, repair, answer = (role) => report(role), expect, spec = SPEC } = {}) {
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
    calls.push({ role: a.role, n, prompt: a.prompt, cwd: a.cwd, model: a.route.model, effort: a.effort })
    if (a.role === 'implementer') { put(a.cwd, files); implement?.(a); return { ok: true, text: 'done', model: a.route.model } }
    if (a.role === 'repairer') return { ok: true, text: (await repair?.(a, n, store.get(id))) ?? 'done', model: a.route.model }
    events.push(`start:${a.role}`)
    if (expect) {
      seen.add(a.role)
      if (expect.every((r) => seen.has(r))) release()
      if (n === 1 && !(await Promise.race([allStarted.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000).unref())]))) held = true
    }
    events.push(`answer:${a.role}`)
    const res = await answer(a.role, n, a)
    return res?.ok === false ? res : { ok: true, text: '', structured: res, model: a.route.model }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }), spec: { title: 'Set a', text: spec, sha256: sha256(spec) }, criteria: parseCriteria(spec) })
  id = r.id
  const roles = () => calls.map((c) => c.role)
  const of = (role) => calls.filter((c) => c.role === role)
  return { repo, store, engine, calls, events, id, roles, of, held: () => held }
}

const bump = (a) => put(a.cwd, { 'app.js': 'export const a = 3\n' })
const specialistsOf = (roles) => roles.filter((r) => SPECIALISTS.includes(r)).sort()

// ---------------------------------------------------------------- AC1 gates and parallel start

for (const c of [
  { name: 'a backend-only diff: the code reviewer only', files: { 'app.js': 'export const a = 2\n' }, want: ['reviewer'] },
  { name: 'a risky diff: code + security', files: { 'auth/login.js': 'export const ok = 1\n' }, want: ['reviewer', 'security-reviewer'] },
  { name: 'a .tsx diff: code + UI + UX', files: { 'ui/Button.tsx': 'export const B = 1\n' }, want: ['reviewer', 'ui-reviewer', 'ux-reviewer'] },
  { name: 'a file under components/ that is not a backend file: UI', files: { 'components/nav.js': 'export const n = 1\n' }, want: ['reviewer', 'ui-reviewer', 'ux-reviewer'] },
  { name: 'a backend file under app/: not UI', files: { 'app/models.py': 'a = 1\n' }, want: ['reviewer'] },
  { name: 'a UI file in a risky path: all four reviewers', files: { 'auth/Login.tsx': 'export const L = 1\n' }, want: ['reviewer', 'security-reviewer', 'ui-reviewer', 'ux-reviewer'] },
  { name: 'all four plus the cross-check', config: { crossCheck: 'always' }, files: { 'auth/Login.tsx': 'export const L = 1\n' }, want: REVIEWERS },
]) {
  test(`gates and parallel start: ${c.name}`, async () => {
    const t = await setup({ config: c.config, files: c.files, expect: c.want })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(t.held(), false, 'an answer came before every reviewer had started')
    assert.deepEqual([...t.roles().filter((r) => REVIEWERS.includes(r))].sort(), [...c.want].sort())
    // every start comes before the first answer
    const firstAnswer = t.events.findIndex((e) => e.startsWith('answer:'))
    assert.deepEqual(t.events.slice(0, firstAnswer).sort(), c.want.map((r) => `start:${r}`).sort())
  })
}

test('gates: a rename out of a risky path or out of a UI file still selects its specialist (the source counts)', async () => {
  for (const c of [
    { seed: { 'auth/login.js': 'export const ok = 1\n' }, from: 'auth/login.js', to: 'lib/login.js', want: ['security-reviewer'] },
    { seed: { 'src/Card.tsx': 'export const Card = 1\n' }, from: 'src/Card.tsx', to: 'src/card.js', want: ['ui-reviewer', 'ux-reviewer'] },
  ]) {
    const t = await setup({ seed: c.seed, files: {}, implement: (a) => { mkdirSync(join(a.cwd, c.to, '..'), { recursive: true }); renameSync(join(a.cwd, c.from), join(a.cwd, c.to)) } })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.deepEqual(specialistsOf(t.roles()), c.want, c.from)
  }
})

test('gates: a tracked file a passing check rewrites counts (the reviewers read the working tree), for the gate and the skills', async () => {
  const rewrite = (to) => `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(to)}, 'export const x = 9\\n')\n`
  for (const c of [
    { to: 'auth/login.js', seed: { 'auth/login.js': 'export const ok = 1\n' }, want: ['security-reviewer'] },
    { to: 'ui/Button.tsx', seed: { 'ui/Button.tsx': 'export const B = 1\n' }, want: ['ui-reviewer', 'ux-reviewer'] },
  ]) {
    const t = await setup({ seed: { ...c.seed, 'check.mjs': rewrite(c.to) }, files: { 'app.js': 'export const a = 2\n' } })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.deepEqual(specialistsOf(t.roles()), c.want, c.to)
    if (c.want.includes('ui-reviewer')) assert.match(t.of('ui-reviewer')[0].prompt, /design\/match-existing-ui/)
  }
})

test('gates: the models and efforts are Opus for security and Sonnet for UI and UX, all high', async () => {
  const t = await setup({ files: { 'auth/Login.tsx': 'export const L = 1\n' } })
  await t.engine.execute(t.id, {})
  const got = Object.fromEntries(SPECIALISTS.map((r) => [r, [t.of(r)[0].model, t.of(r)[0].effort]]))
  assert.deepEqual(got, { 'security-reviewer': ['claude-opus-5-5', 'high'], 'ui-reviewer': ['claude-sonnet-5-5', 'high'], 'ux-reviewer': ['claude-sonnet-5-5', 'high'] })
})

test('the steps carry one key per specialist, each with a round', async () => {
  const t = await setup({ files: { 'auth/Login.tsx': 'export const L = 1\n' } })
  const out = await t.engine.execute(t.id, {})
  const steps = Object.fromEntries(out.steps.filter((s) => s.key.startsWith('review-')).map((s) => [s.key, s.label]))
  assert.deepEqual(steps, { 'review-security': 'Security review', 'review-ui': 'UI review', 'review-ux': 'UX review' })
})

test('gates: a team task unit keeps the single task reviewer; the specialists run on the whole branch only', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const calls = []
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      const text = spec.request.prompt[0].text
      calls.push({ role, cwd: spec.request.cwd, prompt: text })
      const task = /Your task: (T\d+)/.exec(text)?.[1]
      if (role === 'implementer') put(spec.request.cwd, task === 'T1' ? { 'src/Card.tsx': 'export const C = 1\n' } : { 'src/auth/b.js': 'export const b = 1\n' })
      const structured = role === 'implementer' || role === 'repairer' ? undefined : report(/review ONLY task/.test(text) ? 'task' : role)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], structured }), dispose: async () => {} }
    },
  }
  const text = '# Team plan\n## Goal\nBuild.\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Tasks\n### T1: Card\n- Files: src/Card.tsx\n- Done when: it exists\n### T2: Auth\n- Files: src/auth/b.js\n- Done when: it exists\n'
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team plan', text, sha256: 'x' }, criteria: parseCriteria(text), tasks: tasksOf(text) })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  const inTasks = calls.filter((c) => c.cwd !== wt && REVIEWERS.includes(c.role))
  assert.deepEqual(inTasks.map((c) => c.role), ['reviewer', 'reviewer']) // the task reviewers
  assert.ok(inTasks.every((c) => /review ONLY task/.test(c.prompt)))
  assert.deepEqual(calls.filter((c) => c.cwd === wt && REVIEWERS.includes(c.role)).map((c) => c.role).sort(), ['reviewer', 'security-reviewer', 'ui-reviewer', 'ux-reviewer'])
})

// ---------------------------------------------------------------- AC2 one combined repair round

test('one repair round: CRITICAL and MAJOR findings of every reviewer are items with their prefix; no MINOR is; specialist criteria never are', async () => {
  const t = await setup({
    config: { crossCheck: 'always' },
    files: { 'auth/Login.tsx': 'export const L = 1\n' },
    repair: (a) => bump(a),
    answer: (role, n) => {
      if (n > 1) return report(role)
      const by = { reviewer: [major('code bug', 'app.js'), minor('code nit', 'app.js')], 'cross-check': [major('cross bug', 'app.js')], 'security-reviewer': [{ ...major('sec hole', 'auth/Login.tsx'), severity: 'CRITICAL' }], 'ui-reviewer': [major('ui broken')], 'ux-reviewer': [major('ux confusing'), minor('ux polish')] }
      const r = report(role, by[role])
      // a specialist's criteria must be ignored: this one claims AC1 is unmet
      return SPECIALISTS.includes(role) ? { ...r, criteria: [{ id: 'AC1', met: false, evidence: 'specialist guess' }] } : r
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const first = out.history[0]
  assert.deepEqual(first.items.map((fp) => fp.split(':')[0]).sort(), ['cross', 'review', 'sec', 'ui', 'ux'])
  assert.equal(t.of('repairer').length, 1, 'one combined repair round')
  assert.ok(!first.items.some((fp) => fp.startsWith('ac:')), 'no specialist criterion made an ac: item')
  assert.match(t.of('repairer')[0].prompt, /\[CRITICAL\] sec hole[\s\S]*\[MAJOR\] ui broken[\s\S]*\[MAJOR\] ux confusing/)
  const [numbered, minorList] = t.of('repairer')[0].prompt.split('````open-minor')
  assert.doesNotMatch(numbered, /code nit|ux polish/)
  assert.match(minorList.split('\n````')[0], /\[MINOR\] code nit[\s\S]*\[MINOR\] ux polish/)
  assert.equal(out.criteria[0].status, 'done') // the specialist's "met: false" never reached markCriteria
  assert.deepEqual(first.findings.map((f) => f.title).sort(), ['code bug', 'code nit', 'cross bug', 'sec hole', 'ui broken', 'ux confusing', 'ux polish'])
})

// ---------------------------------------------------------------- AC3 the re-run rule

/** A UI run: round 1 the code reviewer raises a MAJOR, the specialists pass (the UI reviewer with a MINOR). */
const uiRun = (extra = {}) => setup({
  files: { 'ui/Button.tsx': 'export const B = 1\n' },
  answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : role === 'ui-reviewer' ? [minor('cramped')] : []),
  ...extra,
})
const head10 = (t, kind) => t.store.get(t.id).specialists[kind].head.slice(0, 10)

test('re-run: a passed specialist whose area the repair did not touch is skipped, and the log says so; only the code reviewer runs again', async () => {
  const t = await uiRun({ repair: (a) => bump(a) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('reviewer').length, 2)
  assert.equal(t.of('ui-reviewer').length, 1)
  assert.equal(t.of('ux-reviewer').length, 1)
  const head = out.specialists.ui.head
  assert.equal(out.specialists.ui.head, out.specialists.ux.head)
  assert.ok(logged(out, new RegExp(`^ui: passed at ${head.slice(0, 10)}, unchanged$`)), JSON.stringify(out.notes.map((n) => n.text)))
  assert.ok(logged(out, new RegExp(`^ux: passed at ${head.slice(0, 10)}, unchanged$`)))
  assert.deepEqual(out.specialists.ui.findings.map((f) => f.title), ['cramped']) // kept for the MR polish list
  assert.deepEqual(out.history.at(-1).findings.map((f) => f.title), ['cramped']) // and in the round's history
})

test('re-run: a repair that touches a UI file re-runs UI and UX as a follow-up of the repair diff', async () => {
  let head
  const t = await uiRun({ repair: (a, n, state) => { head = state.specialists.ui.head; put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }) } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  for (const role of ['ui-reviewer', 'ux-reviewer']) {
    const [first, again] = t.of(role).map((c) => c.prompt)
    assert.equal(t.of(role).length, 2, role)
    assert.ok(first.includes('git diff ') && FULL.test(first) && !/FOLLOW-UP/.test(first), role)
    assert.ok(again.includes(`git diff ${head}..HEAD`) && /FOLLOW-UP/.test(again) && !FULL.test(again), role)
  }
  assert.match(t.of('ui-reviewer')[1].prompt, /````open-items\n\(none\)\n````/) // it had no blocking item open
  assert.ok(!logged(out, /passed at/))
})

test('re-run: a specialist with an open item re-runs even when the repair did not touch its area', async () => {
  const t = await setup({
    files: { 'ui/Button.tsx': 'export const B = 1\n' },
    repair: (a) => bump(a),
    answer: (role, n) => report(role, role === 'ui-reviewer' && n === 1 ? [major('ui broken')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('ui-reviewer').length, 2)
  assert.equal(t.of('ux-reviewer').length, 1) // passed and untouched: skipped
  assert.match(t.of('ui-reviewer')[1].prompt, /````open-items\n- \[MAJOR\] ui broken \(app\.js:1\)\. ui broken detail\n````/)
  assert.ok(logged(out, /^ux: passed at \w{10}, unchanged$/) && !logged(out, /^ui: passed at/))
})

test('re-run: a UI follow-up is told its earlier MINORs (also a file-less one); the MINORs it reports replace them', async () => {
  const t = await setup({
    files: { 'ui/A.tsx': 'export const A = 1\n', 'ui/B.tsx': 'export const B = 1\n' },
    repair: (a) => put(a.cwd, { 'ui/B.tsx': 'export const B = 2\n' }),
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : role === 'ui-reviewer' && n === 1 ? [minor('cramped', 'ui/A.tsx'), minor('old b nit', 'ui/B.tsx'), minor('no file nit', null)] : role === 'ui-reviewer' ? [minor('cramped', 'ui/A.tsx')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('ui-reviewer').length, 2) // B.tsx is UI: UI re-ran as a follow-up
  const again = t.of('ui-reviewer')[1].prompt
  for (const title of ['cramped', 'old b nit', 'no file nit']) assert.ok(again.includes(`[MINOR] ${title} (`) && /````open-minor/.test(again), title)
  assert.deepEqual(out.specialists.ui.findings.map((f) => f.title), ['cramped']) // its list replaces the earlier MINORs: the fixed ones are gone
  assert.match(out.specialists.ui.findings[0].text, /^\[MINOR\] cramped \(ui\/A\.tsx:1\)\. cramped detail$/) // findings now keep their text
  assert.match(mrBody(out, { final: true }), /- cramped \(`ui\/A\.tsx`\)/)
  assert.ok(!/old b nit|no file nit/.test(mrBody(out, { final: true })))
})

test('re-run: a UI follow-up that reports nothing leaves no MINOR open', async () => {
  const t = await setup({
    files: { 'ui/A.tsx': 'export const A = 1\n' },
    repair: (a) => put(a.cwd, { 'ui/A.tsx': 'export const A = 2\n' }),
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : role === 'ui-reviewer' && n === 1 ? [minor('cramped', 'ui/A.tsx')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.specialists.ui.findings, [])
})

test('re-run: a full UI re-run keeps the earlier MINORs it did not report again, file-less ones and files the repair touched included', async () => {
  const t = await setup({
    files: { 'ui/A.tsx': 'export const A = 1\n', 'ui/B.tsx': 'export const B = 1\n' },
    repair: (a) => { put(a.cwd, { 'ui/B.tsx': 'export const B = 2\n' }); t.store.update(t.id, (x) => { x.specialists.ui.head = 'f'.repeat(40) }) }, // the earlier head is lost: full review
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : role === 'ui-reviewer' && n === 1 ? [minor('cramped', 'ui/A.tsx'), minor('old b nit', 'ui/B.tsx'), minor('no file nit', null)] : role === 'ui-reviewer' ? [minor('cramped', 'ui/A.tsx'), minor('new nit', 'ui/B.tsx')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const again = t.of('ui-reviewer')[1].prompt
  assert.ok(FULL.test(again) && !/open-minor/.test(again)) // a full review is not told the earlier MINORs
  assert.deepEqual(out.specialists.ui.findings.map((f) => f.title).sort(), ['cramped', 'new nit', 'no file nit', 'old b nit'])
})

test('re-run: a repair that is risky by levelOf re-runs the security reviewer on the repair diff, not a full review', async () => {
  let head
  const t = await setup({
    files: { 'auth/login.js': 'export const ok = 1\n' },
    repair: (a, n, state) => { head = state.specialists.security.head; put(a.cwd, { 'auth/login.js': 'export const ok = 2\n' }) },
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const [first, again] = t.of('security-reviewer').map((c) => c.prompt)
  assert.ok(FULL.test(first) && !/FOLLOW-UP/.test(first))
  assert.ok(again.includes(`git diff ${head}..HEAD`) && !FULL.test(again))
  assert.ok(!logged(out, /full review: the repair touches a risky path/))
})

test('re-run: a repair that leaves the risky area alone skips the security reviewer', async () => {
  const t = await setup({
    files: { 'auth/login.js': 'export const ok = 1\n' },
    repair: (a) => bump(a),
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('security-reviewer').length, 1)
  assert.ok(logged(out, /^security: passed at \w{10}, unchanged$/))
})

test('re-run: an unrelated tracked edit by a check does not wake a passed specialist', async () => {
  const stamp = "import { writeFileSync } from 'node:fs'\nwriteFileSync('gen.txt', String(Math.random()))\n"
  const t = await uiRun({ seed: { 'check.mjs': stamp, 'gen.txt': 'x\n' }, repair: (a) => bump(a) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('reviewer').length, 2)
  assert.equal(t.of('ui-reviewer').length, 1)
  assert.equal(t.of('ux-reviewer').length, 1)
  assert.ok(logged(out, /^ui: passed at \w{10}, unchanged$/) && logged(out, /^ux: passed at \w{10}, unchanged$/))
})

test('re-run: a repair that deletes the last UI file re-runs UI as a follow-up that still carries the design skill', async () => {
  const t = await setup({
    files: { 'ui/Button.tsx': 'export const B = 1\n' },
    repair: (a) => { rmSync(join(a.cwd, 'ui/Button.tsx')); bump(a) },
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const again = t.of('ui-reviewer')[1].prompt
  assert.ok(/FOLLOW-UP/.test(again) && /design\/match-existing-ui/.test(again))
})

test('re-run: a full UI re-run after the last UI file was deleted still carries the design skill', async () => {
  const stamp = "import { writeFileSync } from 'node:fs'\nwriteFileSync('gen.txt', String(Math.random()))\n" // a check that rewrites a tracked file: the repair is not only commits, so the review is full
  const t = await setup({
    seed: { 'check.mjs': stamp, 'gen.txt': 'x\n' },
    files: { 'ui/Button.tsx': 'export const B = 1\n' },
    repair: (a) => { rmSync(join(a.cwd, 'ui/Button.tsx')); bump(a) },
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const again = t.of('ui-reviewer')[1].prompt
  assert.ok(FULL.test(again) && !/FOLLOW-UP/.test(again), 'a full review')
  assert.ok(/design\/match-existing-ui/.test(again))
})

test('re-run: the first UI file a repair adds gets a full UI and UX review, not a follow-up', async () => {
  const t = await setup({
    repair: (a) => put(a.cwd, { 'ui/New.tsx': 'export const N = 1\n' }),
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(t.of('reviewer').length, 2)
  for (const role of ['ui-reviewer', 'ux-reviewer']) {
    const [only] = t.of(role)
    assert.equal(t.of(role).length, 1, role)
    assert.ok(only.prompt.includes(`git diff ${out.worktree.baseCommit}`) && FULL.test(only.prompt) && !/FOLLOW-UP/.test(only.prompt), role)
  }
  assert.ok(logged(out, /^full review: first review$/))
})

test('re-run: a big repair is a follow-up of the repair diff for the code reviewer and the specialists, with no "repair is big" note', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `export const b${i} = ${i}`).join('\n')
  let head
  const t = await setup({
    config: { bigDiffLines: 5, crossCheck: 'always' },
    files: { 'auth/Login.tsx': 'export const L = 1\n' },
    repair: (a, n, state) => { head = state.reviewedHead; put(a.cwd, { 'auth/Login.tsx': `${lines}\n` }) },
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : role === 'cross-check' && n === 1 ? [major('cross says no')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  for (const role of ['reviewer', 'security-reviewer', 'ui-reviewer', 'ux-reviewer']) {
    const again = t.of(role).at(-1).prompt
    assert.equal(t.of(role).length, 2, role)
    assert.ok(again.includes(`git diff ${head}..HEAD`) && !FULL.test(again), role)
  }
  assert.equal(t.of('cross-check').length, 1) // a cross-check is not repeated by a repair round (unchanged); its open item is rechecked by a second look
  assert.ok(logged(out, new RegExp(`^follow-up review: repair since ${head.slice(0, 10)} \\(\\d+ lines\\)$`)))
  assert.ok(!out.notes.some((n) => /the repair is big|full review: the repair touches a risky path/.test(n.text)))
})

test('reviewMode: a full review only for a first review, a lost ancestor or uncommitted tracked edits', () => {
  const sha = 'a'.repeat(40)
  const big = { level: 2, risky: ['auth/x.js'], lines: 5000 }
  assert.deepEqual(reviewMode({ reviewedHead: sha, ancestor: true, repair: big }), { followUp: true, lines: 5000 })
  assert.deepEqual(reviewMode({ reviewedHead: sha, ancestor: true, repair: { risky: [] } }), { followUp: true, lines: 0 })
  assert.equal(reviewMode({ ancestor: false }).reason, 'first review')
  assert.match(reviewMode({ reviewedHead: sha, ancestor: false }).reason, /^the earlier review at aaaaaaaaaa is not in this branch/)
  assert.match(reviewMode({ reviewedHead: sha, ancestor: true, repair: big, dirty: ['gen.txt'] }).reason, /^tracked edits are not committed \(gen\.txt\)/)
})

test('a specialist with no model blocks the run before any reviewer starts', async () => {
  const t = await setup({ files: { 'ui/Button.tsx': 'export const B = 1\n' } })
  t.engine.d.roles = () => ({ ...resolveRoles(catalog), ui_reviewer: { error: 'unknown model' } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.deepEqual(t.roles().filter((r) => REVIEWERS.includes(r)), [])
})

test('a reviewer that throws stops its peers, and the run waits for them before it is blocked', async () => {
  const t = await setup({ files: { 'ui/Button.tsx': 'export const B = 1\n' } })
  const inner = t.engine.d.runAgent
  const live = new Set()
  const saw = new Set() // the peers the fake was started for (the thrower aside); the engine never starts one after the abort
  let cancelled = 0
  let holder = null // the first peer to see the abort holds its cleanup until the test lets it go
  let seesAbort
  const abortSeen = new Promise((r) => { seesAbort = r })
  let letGo
  const cleanedUp = new Promise((r) => { letGo = r })
  let peerStarted
  const peerSeen = new Promise((r) => { peerStarted = r }) // the thrower waits for the first peer: a throw before it aborts the round, and the engine starts no peer after that
  t.engine.d.runAgent = async (a) => {
    if (!REVIEWERS.includes(a.role)) return inner(a)
    if (a.role === 'ux-reviewer') { await peerSeen; throw new Error('backend crashed') }
    saw.add(a.role)
    peerStarted()
    live.add(a.role)
    // A peer can start after the crash already aborted the round; a listener added then never fires.
    if (!a.signal.aborted) await new Promise((r) => a.signal.addEventListener('abort', r, { once: true }))
    holder ??= a.role
    if (holder === a.role) { seesAbort(); await cleanedUp }
    cancelled++
    live.delete(a.role)
    return { ok: false, error: 'cancelled' }
  }
  let settled = false
  const running = t.engine.execute(t.id, {}).finally(() => { settled = true })
  try {
    await Promise.race([abortSeen, new Promise((r, no) => setTimeout(() => no(new Error('no peer was started and stopped')), 10_000).unref())]) // a peer has been stopped and is still cleaning up
    await new Promise((r) => setTimeout(r, 150))
    assert.deepEqual([...live], [holder], 'the held peer is still running')
    assert.equal(settled, false, 'the run does not finish while a peer is still cleaning up')
    assert.notEqual(t.store.get(t.id).stage, 'blocked', 'the run is not blocked before the peer is done')
  } finally { letGo() } // a failed assertion must not leave the run pending
  const out = await running
  assert.equal(out.stage, 'blocked')
  assert.equal(cancelled, saw.size, 'every peer the fake saw was cancelled')
  assert.equal(live.size, 0, 'none is left running when the run ends')
  const unseen = out.agents.filter((a) => REVIEWERS.includes(a.role) && a.role !== 'ux-reviewer' && !saw.has(a.role))
  assert.ok(unseen.every((a) => a.status === 'cancelled'), `a reviewer the fake never saw is recorded cancelled: ${JSON.stringify(unseen)}`)
})

test('an agent whose signal is aborted before launch is never started and is recorded cancelled', async () => {
  const t = await setup()
  let started = 0
  t.engine.d.runAgent = async () => { started++; return { ok: true, text: 'x' } }
  const res = await t.engine.agent(t.id, 'reviewer', 'reviewer', { prompt: 'p', signal: AbortSignal.abort() })
  assert.equal(started, 0)
  assert.deepEqual([res.ok, res.error, res.stopReason], [false, 'cancelled', 'cancelled'])
  assert.deepEqual(t.store.get(t.id).agents.map((a) => a.status), ['cancelled'])
  const seen = t.store.events.filter((e) => e.type === 'agent').map((e) => e.status)
  assert.ok(seen.length > 0 && !seen.includes('running'), `a job that never launched is never emitted as running: ${seen}`)
})

test('an agent that never launches is not checked against the worktree: its cancelled result stays', async () => {
  const t = await setup()
  const ctl = new AbortController()
  t.engine.d.runAgent = async () => { throw new Error('must not start') }
  const wt = join(t.repo, 'wt')
  mkdirSync(wt)
  await git(run, wt, ['init', '-q'])
  await git(run, wt, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  t.store.update(t.id, (r) => { r.worktree = { path: wt } })
  // the baseline's fingerprint is done: the job is stopped and the user saves a file, so the tree differs from the baseline, but no agent ran
  const base = t.engine.d.run
  let injected = false
  t.engine.d.run = async (argv, o) => {
    const r = await base(argv, o)
    if (!injected && argv.includes('ls-files')) { injected = true; ctl.abort(); put(wt, { 'stray.txt': 'x' }) }
    return r
  }
  const p = t.engine.agent(t.id, 'reviewer', 'reviewer', { prompt: 'p', cwd: wt, signal: ctl.signal })
  const res = await p
  assert.equal(injected, true)
  assert.deepEqual([res.ok, res.stopReason], [false, 'cancelled'])
  assert.deepEqual(t.store.get(t.id).agents.map((a) => a.status), ['cancelled'])
  assert.equal(existsSync(join(wt, 'stray.txt')), true, 'no agent ran: the file is the user\'s and stays')
  assert.equal((await git(run, wt, ['stash', 'list'])).stdout.trim(), '')
})

test('a quota error after a peer aborted the batch does not start the Claude fallback', async () => {
  const t = await setup()
  const ctl = new AbortController()
  const routes = []
  t.engine.d.runAgent = async (a) => { routes.push(a.route.provider); ctl.abort(); return { ok: false, error: 'usage limit reached' } }
  const res = await t.engine.agent(t.id, 'cross-check', resolveRoles(catalog).cross_check, { prompt: 'p', signal: ctl.signal })
  assert.deepEqual(routes, ['codex'], 'only the first launch reached the backend')
  assert.deepEqual([res.ok, res.stopReason], [false, 'cancelled'])
  assert.deepEqual(t.store.get(t.id).agents.map((a) => a.status), ['cancelled'])
})

// ---------------------------------------------------------------- failure paths: a specialist is handled like the code reviewer

test('a specialist that gives no answer once is asked again; the round goes on', async () => {
  const t = await setup({ files: { 'auth/login.js': 'export const ok = 1\n' }, answer: (role, n) => (role === 'security-reviewer' && n === 1 ? { ok: false, error: 'flaky read' } : report(role)) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('security-reviewer').length, 2)
  assert.ok(logged(out, /the security reviewer did not answer \(flaky read\); asking it once more/))
})

test('a specialist that never answers blocks the run as unverified (never a silent skip)', async () => {
  const t = await setup({ files: { 'ui/Button.tsx': 'export const B = 1\n' }, answer: (role) => (role === 'ux-reviewer' ? { ok: false, error: 'no answer' } : report(role)) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'unverified')
  assert.match(out.blocked.detail, /the UX reviewer did not answer: no answer/)
  assert.equal(t.of('ux-reviewer').length, 2)
  assert.equal(t.of('repairer').length, 0)
})

test('a specialist that hits a usage limit pauses the run, with no retry', async () => {
  const t = await setup({ files: { 'ui/Button.tsx': 'export const B = 1\n' }, answer: (role) => (role === 'ui-reviewer' ? { ok: false, error: 'usage limit reached' } : report(role)) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'paused', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('ui-reviewer').length, 1)
})

// ---------------------------------------------------------------- re-runs and open MINORs follow what the repair changed

/** A passing check that writes `text` (a JS expression) to the tracked file `to` every round. */
const writes = (to, text = "'export const x = 9\\n'") => `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(to)}, ${text})\n`
/** Round 1: the code reviewer raises a MAJOR, so there is one repair round; every specialist passes. */
const oneRepair = (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : [])

for (const c of [
  { name: 'UI and UX', file: 'ui/gen.tsx', kinds: ['ui', 'ux'] },
  { name: 'security', file: 'auth/gen.js', kinds: ['security'] },
]) {
  test(`re-run: a check edit that ${c.name} already reviewed, committed with the repair, does not wake it`, async () => {
    let reviewed
    const t = await setup({
      seed: { 'check.mjs': writes(c.file), [c.file]: 'x\n' },
      repair: (a, n, state) => { reviewed = state.reviewedHead; bump(a) },
      answer: oneRepair,
    })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const repaired = await git(run, out.worktree.path, ['diff', '--name-only', reviewed, 'HEAD'])
    assert.deepEqual(repaired.stdout.split('\n').filter(Boolean).sort(), ['app.js', c.file].sort())
    for (const kind of c.kinds) {
      assert.equal(t.of(`${kind}-reviewer`).length, 1, kind)
      assert.ok(logged(out, new RegExp(`^${kind}: passed at ${reviewed.slice(0, 10)}, unchanged$`)), JSON.stringify(out.notes.map((n) => n.text)))
    }
  })
}

/** A generator: it writes `ui/gen.tsx` only while the file is the seeded one, so a repair's edit of it stays. */
const generates = "import { readFileSync, writeFileSync } from 'node:fs'\nif (readFileSync('ui/gen.tsx', 'utf8') === 'x\\n') writeFileSync('ui/gen.tsx', 'export const x = 9\\n')\n"
for (const c of [
  { name: 'the repair edits the generated file', check: generates, edit: { 'ui/gen.tsx': 'export const x = 10\n' } },
  { name: 'the repair edits another file in the area', check: writes('ui/gen.tsx'), edit: { 'ui/other.tsx': 'export const o = 1\n' } },
  { name: 'the check writes other content this round', check: writes('ui/gen.tsx', 'String(Math.random())'), edit: { 'app.js': 'export const a = 3\n' } },
]) {
  test(`re-run: a passed specialist runs again on content it did not review: ${c.name}`, async () => {
    const t = await setup({ seed: { 'check.mjs': c.check, 'ui/gen.tsx': 'x\n' }, repair: (a) => put(a.cwd, c.edit), answer: oneRepair })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(t.of('ui-reviewer').length, 2)
    assert.equal(t.of('ux-reviewer').length, 2)
  })
}

// the check retargets the tracked link once, the repair retargets it again: what the link reads as must not decide
for (const c of [
  { name: 'folders', seed: { 'ui/d0/k': '0', 'ui/d1/k': '1', 'ui/d2/k': '2' } },
  { name: 'files with the same bytes', seed: { 'ui/d0': 'x\n', 'ui/d1': 'x\n', 'ui/d2': 'x\n' } },
  { name: 'no target at all', seed: {} },
]) {
  test(`re-run: a retargeted link never counts as already reviewed: ${c.name}`, { skip: process.platform === 'win32' }, async () => {
    const relink = "import { readlinkSync, rmSync, symlinkSync } from 'node:fs'\nif (readlinkSync('ui/link.tsx') === 'd0') { rmSync('ui/link.tsx'); symlinkSync('d1', 'ui/link.tsx') }\n"
    const link = (dir, to) => { mkdirSync(join(dir, 'ui'), { recursive: true }); rmSync(join(dir, 'ui/link.tsx'), { force: true }); symlinkSync(to, join(dir, 'ui/link.tsx')) }
    const t = await setup({ seed: { 'check.mjs': relink, ...c.seed }, implement: (a) => link(a.cwd, 'd0'), repair: (a) => link(a.cwd, 'd2'), answer: oneRepair })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(t.of('ui-reviewer').length, 2)
    assert.equal(t.of('ux-reviewer').length, 2)
  })
}

for (const c of [
  { name: 'alone', line: 1 },
  { name: 'with another line of the file', line: 2 }, // lib.js is in the repair diff, the restored call is not
]) {
  test(`re-run: a risky call the reviewer did not see, restored by the repair ${c.name}, wakes security with a full review`, async () => {
    const lib = (n) => `export const v = (jwt, t, k) => jwt.verify(t, k)\nexport const n = ${n}\n`
    // the check takes the committed call out only before the repair
    const strip = "import { readFileSync, writeFileSync } from 'node:fs'\nif (readFileSync('app.js', 'utf8').includes('a = 2')) writeFileSync('lib.js', 'export const v = 0\\n')\n"
    const t = await setup({
      seed: { 'check.mjs': strip, 'lib.js': 'export const v = 1\n' },
      files: { 'app.js': 'export const a = 2\n', 'auth/login.js': 'export const ok = 1\n', 'lib.js': lib(1) },
      repair: (a) => { bump(a); put(a.cwd, { 'lib.js': lib(c.line) }) },
      answer: oneRepair,
    })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(t.of('security-reviewer').length, 2)
    assert.doesNotMatch(t.of('security-reviewer')[1].prompt, /FOLLOW-UP/) // the repair diff does not show the call
  })
}

test('re-run: a record with no stored content hashes follows the old rule', async () => {
  let t
  t = await setup({
    seed: { 'check.mjs': writes('ui/gen.tsx'), 'ui/gen.tsx': 'x\n' },
    repair: (a) => { bump(a); t.store.update(t.id, (x) => { delete x.specialists.ui.seen; delete x.reviewedSeen }) },
    answer: oneRepair,
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('ui-reviewer').length, 2) // the check's edit is in the diff since its review: it runs, as before
  assert.equal(t.of('ux-reviewer').length, 1) // its record has the hashes
})

/** Round 1: the code reviewer raises a MAJOR and `role` reports `first`; after the repair `role` reports `again`. */
const nits = (role, first, again = []) => (r, n) => report(r, [
  ...(r === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  ...(r === role ? (n === 1 ? first : again) : []),
])

test('open MINORs: a UI follow-up that does not report one again keeps it while its file is unchanged', async () => {
  const t = await setup({
    seed: { 'check.mjs': writes('ui/gen.tsx'), 'ui/gen.tsx': 'x\n' },
    files: { 'ui/A.tsx': 'export const A = 1\n', 'ui/B.tsx': 'export const B = 1\n' },
    repair: (a) => put(a.cwd, { 'ui/B.tsx': 'export const B = 2\n' }),
    answer: nits('ui-reviewer', [minor('cramped', 'ui/A.tsx'), minor('generated nit', 'ui/gen.tsx')]),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.of('ui-reviewer').length, 2)
  assert.deepEqual(out.specialists.ui.findings.map((f) => f.title), ['cramped', 'generated nit'])
  assert.match(mrBody(out, { final: true }), /- cramped \(`ui\/A\.tsx`\)/)
})

test('open MINORs: a code follow-up that does not report one again keeps it while its file is unchanged', async () => {
  const t = await setup({
    seed: { 'check.mjs': writes('gen.js'), 'gen.js': 'x\n', 'lib.js': 'export const l = 1\n' },
    repair: (a) => bump(a),
    answer: nits('reviewer', [minor('lib nit', 'lib.js'), minor('generated nit', 'gen.js'), minor('app nit', 'app.js')]),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.match(t.of('reviewer')[1].prompt, /FOLLOW-UP/)
  assert.deepEqual(out.reviewedMinor.map((f) => f.title), ['lib nit', 'generated nit']) // app.js was repaired
})

test('open MINORs: one reported again on its file in other words is listed once', async () => {
  const t = await setup({
    files: { 'ui/A.tsx': 'export const A = 1\n', 'ui/B.tsx': 'export const B = 1\n' },
    repair: (a) => put(a.cwd, { 'ui/B.tsx': 'export const B = 2\n' }),
    answer: nits('ui-reviewer', [minor('the sr-only label is missing', 'ui/./A.tsx')], [minor('add an sr-only text to the button', 'ui/A.tsx')]),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.specialists.ui.findings.map((f) => f.title), ['add an sr-only text to the button'])
})

test('open MINORs: a follow-up drops one whose path, however spelled, the repair touched, and one that names a folder or leaves the tree', async () => {
  const t = await setup({
    files: { 'ui/A.tsx': 'export const A = 1\n', 'ui/B.tsx': 'export const B = 1\n' },
    repair: (a) => put(a.cwd, { 'ui/B.tsx': 'export const B = 2\n' }),
    answer: nits('ui-reviewer', [
      minor('kept', './ui/A.tsx'), minor('touched', './ui/B.tsx'), minor('folder', 'ui'),
      minor('dot segment', 'ui/./B.tsx'), minor('parent segment', 'ui/x/../B.tsx'), minor('outside', `${'../'.repeat(30)}etc/hosts`),
    ]),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.specialists.ui.findings.map((f) => f.title), ['kept'])
})

test('a specialist head that is no longer in the branch: a full review', async () => {
  const t = await setup({
    files: { 'ui/Button.tsx': 'export const B = 1\n' },
    repair: (a, n, state) => { put(a.cwd, { 'ui/Button.tsx': 'export const B = 2\n' }); t.store.update(t.id, (x) => { x.specialists.ui.head = 'f'.repeat(40) }) },
    answer: (role, n) => report(role, role === 'reviewer' && n === 1 ? [major('wrong value')] : []),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const again = t.of('ui-reviewer')[1].prompt
  assert.ok(again.includes(`git diff ${out.worktree.baseCommit}`) && FULL.test(again) && !/FOLLOW-UP/.test(again))
})
