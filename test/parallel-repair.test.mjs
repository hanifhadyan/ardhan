// Parallel repair in a team run's combined verification round: the split rule, then the real engine with real git
// worktrees and scripted agents.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun, parseCriteria, BLOCKED } from '../src/store.js'
import { timelineOf } from '../src/timeline.js'
import { resolveRoles } from '../src/models.js'
import { tasksOf } from '../src/team.js'
import { repairLanes } from '../src/parallel-repair.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const write = (dir, file, text) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text) }

const spec = (tasks) => `# Team plan
## Goal
Build the files.
## Acceptance criteria
- [ ] AC1: every file exists
## Tasks
${tasks.map(([id, files, depends, done]) => `### ${id}: Build ${id}\n- Files: ${files}\n${depends ? `- Depends: ${depends}\n` : ''}- Done when: ${done ?? `${files} is built`}\n`).join('')}`

// ---------------------------------------------------------------- the split rule

const PLAN = tasksOf(spec([['T1', 'src/a.js'], ['T2', 'src/b.js'], ['T3', 'src/c.js'], ['T4', 'src/a.js, src/d.js', 'T1']]))
const item = (file, extra = '') => ({ fp: `review:${file}:x`, file, text: `[MAJOR] x (${file}:3). wrong ${extra}` })
const ids = (lanes) => lanes?.map((l) => [l.id, l.items.map((i) => i.file)])

test('words that only look like paths, and the finding\'s own bare name, do not stop a split', () => {
  const lanes = repairLanes([item('src/b.js', 'read/write in b.js, e.g. this.value'), item('src/c.js')], PLAN)
  assert.deepEqual(ids(lanes), [['T2', ['src/b.js']], ['T3', ['src/c.js']]])
})

test('findings of two independent tasks split, one lane each, with that task\'s files only', () => {
  const lanes = repairLanes([item('src/b.js'), item('src/c.js')], PLAN)
  assert.deepEqual(ids(lanes), [['T2', ['src/b.js']], ['T3', ['src/c.js']]])
  assert.deepEqual(lanes.map((l) => l.files), [['src/b.js'], ['src/c.js']])
})

test('three independent owners still make two lanes', () => {
  const plan = tasksOf(spec([['T1', 'src/a.js'], ['T2', 'src/b.js'], ['T3', 'src/c.js']]))
  const lanes = repairLanes([item('src/a.js'), item('src/b.js'), item('src/c.js')], plan)
  assert.deepEqual(lanes.map((l) => l.files), [['src/a.js', 'src/c.js'], ['src/b.js']])
})

test('anything shared, unowned, dependent or unattributed keeps one repairer', () => {
  const no = (items) => assert.equal(repairLanes(items, PLAN), null, items.map((i) => i.text).join(' | '))
  no([item('src/b.js'), item('src/b.js')]) // one owner
  no([item('src/b.js'), item('src/glue.js')]) // unowned
  no([item('src/a.js'), item('src/c.js')]) // src/a.js is T1's and T4's
  no([item('src/d.js'), item('src/b.js'), { ...item('src/b.js'), file: '' }]) // no file
  no([item('src/b.js', 'and src/c.js.'), item('src/c.js')]) // the text names the peer's file
  no([item('src/b.js', 'and c.js.'), item('src/c.js')]) // the same, by its bare name
  no([item('src/b.js', 'and src/glue.js.'), item('src/c.js')]) // the text names a file no task owns
  no([item('src/b.js'), item('src/c.js'), { fp: 'ac:AC1', text: 'AC1 is not met. Reviewer: no' }])
  no([item('src/b.js'), item('src/c.js'), { fp: 'note:1', text: 'The user says: also this' }])
  no([item('src/b.js'), item('src/c.js'), { fp: 'check:unit', text: 'check unit fails' }])
  const chain = tasksOf(spec([['T1', 'src/a.js'], ['T2', 'src/b.js', 'T1']]))
  assert.equal(repairLanes([item('src/a.js'), item('src/b.js')], chain), null)
})

test('under folder ownership a bare name of the peer\'s file, or of one nobody has made, keeps one repairer', () => {
  for (const [a, b] of [['src/a/', 'src/b/'], ['src/a/**', 'src/b/**'], ['src/a', 'src/b']]) {
    const plan = tasksOf(spec([['T1', a], ['T2', b]]))
    const known = ['src/a/a.js', 'src/b/b.js', 'package.json']
    const split = (one, two) => repairLanes([item('src/a/a.js', one), item('src/b/b.js', two)], plan, known)
    assert.equal(split('also change b.js', 'see a.js'), null, a)
    assert.equal(split('also add helper.js', ''), null, a)
    assert.equal(split('bump package.json', ''), null, a)
    assert.deepEqual(ids(split('a.js, e.g. this.value', 'b.js')), [['T1', ['src/a/a.js']], ['T2', ['src/b/b.js']]], a)
  }
})

// an unmet criterion: whose is it?

/** Two independent tasks; `one` and `two` are their Done-when lines. */
const owned = (one = 'built', two = 'built') => tasksOf(spec([['T1', 'src/a.js', '', one], ['T2', 'src/b.js', '', two]]))
const tied = (file, ...affects) => ({ ...item(file), affects })
const unmet = (id = 'AC1', why = 'no') => ({ fp: `ac:${id}`, text: `${id} is not met. Reviewer: ${why}` })
const fps = (lanes) => lanes?.map((l) => [l.id, l.items.map((i) => i.fp.replace(/^review:(.*):x$/, '$1'))])

test('an unmet criterion goes with the findings that name it', () => {
  const lanes = repairLanes([unmet(), tied('src/a.js', 'AC1'), item('src/b.js')], owned())
  assert.deepEqual(fps(lanes), [['T1', ['src/a.js', 'ac:AC1']], ['T2', ['src/b.js']]])
})

test('an unmet criterion goes to the one task whose Done when names it, also when the findings agree', () => {
  const want = [['T1', ['src/a.js']], ['T2', ['src/b.js', 'ac:AC1']]]
  assert.deepEqual(fps(repairLanes([item('src/a.js'), item('src/b.js'), unmet()], owned('built', 'AC1 holds'))), want)
  assert.deepEqual(fps(repairLanes([item('src/a.js'), tied('src/b.js', 'ac1 '), unmet()], owned('built', 'AC1 holds'))), want)
})

test('a range that does not cover the unmet criterion leaves its one owner', () => {
  const lanes = repairLanes([item('src/a.js'), item('src/b.js'), unmet('AC4')], owned('AC1-AC3 are proven', 'AC4 is logged'))
  assert.deepEqual(fps(lanes), [['T1', ['src/a.js']], ['T2', ['src/b.js', 'ac:AC4']]])
})

test('two unmet criteria with one owner each split with no finding', () => {
  const lanes = repairLanes([unmet('AC1'), unmet('AC2')], owned('AC1 holds', 'proves AC2.'))
  assert.deepEqual(fps(lanes), [['T1', ['ac:AC1']], ['T2', ['ac:AC2']]])
})

test('an unmet criterion that no one task clearly owns keeps one repairer', () => {
  const two = [item('src/a.js'), item('src/b.js')]
  const no = (why, items, plan = owned()) => assert.equal(repairLanes(items, plan), null, why)
  no('no task named', [...two, unmet()])
  no('the finding and the Done when disagree', [tied('src/a.js', 'ac1'), item('src/b.js'), unmet()], owned('built', 'AC1 holds'))
  no('findings of two tasks name it', [tied('src/a.js', 'AC1'), tied('src/b.js', 'AC1'), unmet()])
  no('two tasks could own it', [...two, unmet()], owned('AC1 holds', 'AC1 is documented'))
  no('two tasks could own it, a finding picks one', [tied('src/a.js', 'AC1'), item('src/b.js'), unmet()], owned('AC1 holds', 'AC1 is documented'))
  for (const range of ['AC1-AC3', 'AC1–3', 'AC1 — AC3', 'AC1 to AC3', 'AC1 through 3', 'AC1..AC3', 'ACs 1-3', '`AC1`-`AC3`']) {
    no(`${range} covers AC2 too`, [...two, unmet('AC2')], owned(`${range} are proven`, 'AC2 is logged'))
  }
  for (const list of ['AC1/2', 'AC1, 2', 'AC1 and 2', 'AC1, and 2', 'ACs 1 & 2', '`AC1`/`2`']) {
    no(`${list} also names AC2`, [...two, unmet('AC2')], owned(`${list} hold`, 'AC2 is logged'))
  }
  no('a task with nothing on its Done when line', [...two, unmet('AC2')], owned('', 'AC2 is logged'))
  for (const affects of ['AC1, AC2', ['AC1, AC2'], ['AC1-AC3'], [['AC1']], [1]]) {
    no(`affects ${JSON.stringify(affects)} is not a list of ids`, [{ ...item('src/a.js'), affects }, item('src/b.js'), unmet()], owned('built', 'AC1 holds'))
  }
  no('AC10 is not AC1', [...two, unmet()], owned('AC10 holds'))
  no('not a criterion id', [...two, unmet('AC.')], owned('AC1 holds'))
  no('its evidence names the peer\'s file', [...two, unmet('AC1', 'src/b.js:3 is wrong')], owned('AC1 holds'))
  no('its evidence names a file no task owns', [...two, unmet('AC1', 'see src/glue.js')], owned('AC1 holds'))
  no('one owner for everything', [item('src/a.js'), unmet()], owned('AC1 holds'))
  for (const fp of ['check:unit', 'test:AC1:1', 'note:1', 'agent:stalled']) no(fp, [...two, unmet(), { fp, text: 'x' }], owned('AC1 holds'))
})

// ---------------------------------------------------------------- the engine

const finding = (file) => ({ severity: 'MAJOR', title: `${file} is wrong`, file, line: 1, detail: 'the value is wrong', fix: 'export 2' })
const verdict = (files) => ({ structured: { ready: !files.length, summary: 's', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: files.map(finding) } })
const taskOf = (req) => /Your task: (T\d+)/.exec(req.prompt[0].text)?.[1]
const fileOf = { T1: 'src/a.js', T2: 'src/b.js' }

/**
 * A two-task team run, executed for real. The tasks build their files; the first review of the merged branch reports `found`,
 * later ones nothing. `repair(taskId | null, req, t)` answers a repairer (null: the one on the run worktree).
 * `first`: the whole answer of that first review, instead of the one built from `found`.
 */
async function team(found, repair, { plan = [['T1', 'src/a.js'], ['T2', 'src/b.js']], extra, before, first } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-prepair-'))
  await git(run, repo, ['init', '-q', '-b', 'main'])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  await git(run, repo, ['config', 'core.autocrlf', 'false']) // files are compared byte for byte
  write(repo, '.ardhan/project.json', JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, ...extra }))
  write(repo, 'check.mjs', '')
  write(repo, 'app.js', 'export const app = 1\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const t = { repo, repairs: [], reviews: 0, get: () => store.get(t.id) }
  const answer = async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, fileOf[id], 'export const v = 1\n'); return {} }
    if (role === 'repairer') {
      t.repairs.push({ id: id ?? null, cwd: req.cwd, prompt: req.prompt[0].text })
      return repair(id ?? null, req, t)
    }
    if (role !== 'reviewer' || /review ONLY task/.test(req.prompt[0].text)) return { structured: { ready: true, summary: 'ok', criteria: [], findings: [] } }
    return t.reviews++ ? verdict([]) : first ?? verdict(found)
  }
  const subagents = {
    async startActivation(s) {
      const a = await answer(s.label.replace('ardhan ', ''), s.request)
      return { childId: 'c', result: Promise.resolve({ stopReason: a.stopReason ?? 'completed', diagnostic: a.error, output: [{ type: 'text', text: a.text ?? 'done' }], structured: a.structured }), dispose: async () => {} }
    },
  }
  t.engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const text = spec(plan)
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team plan', text, sha256: 'x' }, criteria: parseCriteria(text), tasks: tasksOf(text) })
  t.id = r.id
  before?.(t)
  t.out = await t.engine.execute(t.id, {})
  return t
}

/** A repairer that fixes its own file, after both lanes have started (5 s at most: a serial engine then fails the overlap). */
function together(fix = (id, req) => write(req.cwd, fileOf[id], 'export const v = 2\n')) {
  const seen = { running: 0, max: 0, started: new Set() }
  const repair = async (id, req, t) => {
    seen.max = Math.max(seen.max, ++seen.running)
    seen.started.add(id)
    for (let i = 0; i < 500 && seen.started.size < 2; i++) await sleep(10)
    const answer = await fix(id, req, t)
    seen.running--
    return answer ?? { text: `fixed ${id}` }
  }
  return { seen, repair }
}

const read = (t, file) => readFileSync(join(t.out.worktree.path, file), 'utf8')
const show = async (t, ref, file) => (await git(run, t.repo, ['show', `${ref}:${file}`])).stdout
const notes = (t) => t.out.notes.map((n) => n.text).join('\n')
const revs = async (dir, range) => (await git(run, dir, ['rev-list', range])).stdout.split('\n').filter(Boolean)
const both = ['src/a.js', 'src/b.js']

test('two owned findings: two repairers at once from one head, merged, then checked and reviewed together', async () => {
  const { seen, repair } = together()
  const starts = []
  let current
  const t = await team(both, async (id, req, ctx) => {
    starts.push((await git(run, req.cwd, ['rev-parse', 'HEAD'])).stdout.trim())
    current = ctx.get().steps.filter((s) => s.state === 'running' && !s.task).map((s) => s.key)
    return repair(id, req, ctx)
  })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(seen.max, 2)
  assert.equal(starts.length, 2)
  assert.equal(starts[0], starts[1])
  assert.deepEqual(t.repairs.map((r) => r.id).sort(), ['T1', 'T2'])
  assert.deepEqual(t.repairs.map((r) => r.cwd).sort(), t.out.tasks.map((x) => x.worktree.path).sort())
  assert.match(t.repairs.find((r) => r.id === 'T2').prompt, /Files you own: src\/b\.js[\s\S]*src\/b\.js is wrong/)
  assert.doesNotMatch(t.repairs.find((r) => r.id === 'T2').prompt, /src\/a\.js is wrong/)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
  assert.equal(t.reviews, 2) // the integrated tree got its own review
  assert.equal(t.out.ready.head, (await git(run, t.out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.equal(t.out.verified.head, t.out.ready.head)
  const agents = t.out.agents.filter((a) => a.role === 'repairer')
  assert.deepEqual(agents.map((a) => [a.task, a.status]).sort(), [['T1', 'done'], ['T2', 'done']])
  // the views read only steps with no task: the round still shows its repair, while it runs and after
  assert.deepEqual(current, ['repair'])
  const second = timelineOf(t.out).find((c) => c.title.startsWith('Round 2'))
  assert.deepEqual(second.events.filter((e) => e.label === 'Repair').map((e) => e.state), ['pass'])
})

test('a usage limit on one lane pauses the run; the peer\'s fix is merged and nothing is verified beyond the checked head', async () => {
  const { repair } = together((id, req) => {
    if (id === 'T2') return { stopReason: 'error', error: 'usage limit reached' }
    write(req.cwd, 'src/a.js', 'export const v = 2\n')
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'paused', JSON.stringify(t.out.blocked))
  assert.equal(t.repairs.length, 2)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 1\n'])
  assert.equal(t.out.ready, null)
  assert.notEqual(t.out.verified.head, (await git(run, t.out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
})

test('lanes stopped after they committed: a resume sets that work aside and a no-op answer never merges it', async () => {
  const { repair } = together(async (id, req, ctx) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    await git(run, req.cwd, ['commit', '-q', '-a', '-m', 'fix'])
    ctx.engine.cancel(ctx.id)
    return { stopReason: 'cancelled', error: 'stopped' }
  })
  let resumed = false
  const starts = []
  const t = await team(both, async (id, req, ctx) => {
    if (!resumed) return repair(id, req, ctx)
    starts.push((await git(run, req.cwd, ['rev-parse', 'HEAD'])).stdout.trim())
    if (id) return { text: 'already fixed' }
    for (const f of both) write(req.cwd, f, 'export const v = 3\n')
    return { text: 'fixed' }
  })
  assert.equal(t.out.stage, 'cancelled')
  const before = (await git(run, t.out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim()
  resumed = true
  t.engine.d.store.update(t.id, (x) => { x.outcome = null; delete x.blocked })
  t.out = await t.engine.execute(t.id, {})
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(starts.slice(0, 2), [before, before]) // both lanes start from the run's head
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 3\n', 'export const v = 3\n'])
  assert.match(notes(t), /repair lane T1 not merged: it changed nothing/)
  for (const x of t.out.tasks) assert.equal(await show(t, `${x.worktree.branch}-kept-r2`, fileOf[x.id]), 'export const v = 2\n')
})

/** A first review that leaves AC1 unmet beside a finding on each file; `affects`: the criteria a file's finding names. */
const unmetReview = (affects = {}, evidence = 'the value is not there') => ({ structured: {
  ready: false, summary: 's', criteria: [{ id: 'AC1', met: false, evidence, not_run: false }],
  findings: both.map((file) => ({ ...finding(file), ...(affects[file] && { affects: affects[file] }) })),
} })
const planDone = (one, two) => [['T1', 'src/a.js', '', one], ['T2', 'src/b.js', '', two]]

for (const [name, owner, options] of [
  ['the finding that names it', 'T1', { first: unmetReview({ 'src/a.js': ['AC1'] }) }],
  ['the one Done when that names it', 'T2', { first: unmetReview(), plan: planDone('built', 'AC1 holds') }],
]) {
  test(`an unmet criterion owned through ${name}: two repairers, ${owner} gets it, verified once merged`, async () => {
    const { seen, repair } = together()
    const t = await team(both, repair, options)
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.equal(seen.max, 2)
    assert.deepEqual(t.repairs.map((r) => [r.id, r.prompt.includes('AC1 is not met')]).sort(), [['T1', owner === 'T1'], ['T2', owner === 'T2']])
    assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
    assert.equal(t.reviews, 2)
    assert.equal(t.out.verified.head, t.out.ready.head)
  })
}

for (const [name, found, options] of [
  ['an unmet criterion no task names', both, { first: unmetReview() }],
  ['a finding and a Done when that disagree', both, { first: unmetReview({ 'src/a.js': ['AC1'] }), plan: planDone('built', 'AC1 holds') }],
  ['findings of two tasks naming the criterion', both, { first: unmetReview({ 'src/a.js': ['AC1'], 'src/b.js': ['AC1'] }) }],
  ['two tasks whose Done when names the criterion', both, { first: unmetReview(), plan: planDone('AC1 holds', 'AC1 is documented') }],
  ['a Done when range that covers the criterion', both, { first: unmetReview(), plan: planDone('AC1-AC3 are proven', 'built') }],
  ['an unmet criterion whose evidence names the peer\'s file', both, { first: unmetReview({}, 'src/b.js:1 is still wrong'), plan: planDone('AC1 holds', 'built') }],
  ['a finding on a file no task owns', ['src/a.js', 'app.js'], {}],
  ['findings of dependent tasks', both, { plan: [['T1', 'src/a.js'], ['T2', 'src/b.js', 'T1']] }],
  ['maxEngineers 1', both, { extra: { maxEngineers: 1 } }],
]) {
  test(`${name}: one repairer on the run worktree`, async () => {
    const t = await team(found, async (id, req) => { for (const f of found) write(req.cwd, f, 'export const v = 2\n'); return { text: 'fixed' } }, options)
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.deepEqual(t.repairs.map((r) => [r.id, r.cwd]), [[null, t.out.worktree.path]])
  })
}

test('task worktrees with uncommitted work (a killed engine): nothing is dispatched, one repairer, each branch keeps it', async () => {
  const t = await team(both, async (id, req) => { for (const f of both) write(req.cwd, f, 'export const v = 2\n'); return { text: 'fixed' } }, { before: (ctx) => {
    const real = ctx.engine.parallelRepair.bind(ctx.engine)
    ctx.engine.parallelRepair = (runId, args) => { for (const x of ctx.get().tasks) write(x.worktree.path, fileOf[x.id], 'half done\n'); return real(runId, args) }
  } })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.repairs.map((r) => [r.id, r.cwd]), [[null, t.out.worktree.path]])
  assert.match(notes(t), /one repairer, no separate worktrees \(.*held uncommitted work, now committed on \S+-kept-r2\)/)
  // ship force-removes the task trees: every branch has to hold what was found, not only the first lane's
  for (const x of t.out.tasks) assert.equal(await show(t, `${x.worktree.branch}-kept-r2`, fileOf[x.id]), 'half done\n')
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
})

test('a lane that edits its peer\'s file is not merged; its findings go to one repairer, the peer\'s fix stays', async () => {
  const { repair } = together((id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') write(req.cwd, 'src/a.js', 'export const v = 666\n')
  })
  const t = await team(both, (id, req, ctx) => {
    if (id) return repair(id, req, ctx)
    write(req.cwd, 'src/b.js', 'export const v = 3\n')
    return { text: 'fixed b' }
  })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 3\n'])
  const last = t.repairs.at(-1)
  assert.equal(last.cwd, t.out.worktree.path)
  assert.match(last.prompt, /src\/b\.js is wrong/)
  assert.doesNotMatch(last.prompt, /src\/a\.js is wrong/)
  assert.match(notes(t), /repair lane T2 not merged: it changed files it does not own: src\/a\.js/)
  // the refused work is kept on its task branch and is in no commit of the run branch
  const t2 = t.out.tasks[1].worktree
  assert.equal(await show(t, `${t2.branch}-kept-r2`, 'src/a.js'), 'export const v = 666\n')
  assert.ok((await revs(t.repo, `${t.out.worktree.branch}..${t2.branch}-kept-r2`)).length > 0)
  // the task branch holds nothing the run lacks, so a later phase can use it again
  assert.deepEqual(await revs(t.repo, `${t.out.worktree.branch}..${t2.branch}`), [])
})

test('a lane that answers BLOCKED or fails leaves its findings to one repairer', async () => {
  for (const answer of [{ text: 'BLOCKED: I need app.js' }, { stopReason: 'error', error: 'backend died' }]) {
    const { repair } = together((id, req) => {
      if (id !== 'T2') return write(req.cwd, 'src/a.js', 'export const v = 2\n')
      write(req.cwd, 'src/b.js', 'export const v = 9\n') // left uncommitted
      return answer
    })
    const t = await team(both, (id, req, ctx) => {
      if (id) return repair(id, req, ctx)
      write(req.cwd, 'src/b.js', 'export const v = 2\n')
      return { text: 'fixed b' }
    })
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.equal(t.repairs.length, 3)
    assert.equal(read(t, 'src/b.js'), 'export const v = 2\n')
    assert.match(notes(t), /repair lane T2 not merged/)
    assert.ok(t.out.agents.every((a) => a.status !== 'running'))
    // ship force-removes the task trees: the branch has to hold the refused work
    assert.equal(await show(t, `${t.out.tasks[1].worktree.branch}-kept-r2`, 'src/b.js'), 'export const v = 9\n')
  }
})

test('agent tools\' folders a lane leaves do not count as files it does not own', async () => {
  const { repair } = together((id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    write(req.cwd, `.serena/${id}.md`, 'memo\n')
    write(req.cwd, `.claude/${id}.json`, '{}\n')
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(t.repairs.length, 2, notes(t))
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
})

test('a lane that renames its peer\'s file onto one of its own is not merged', async () => {
  const { repair } = together(async (id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') await git(run, req.cwd, ['mv', 'src/a.js', 'src/b2.js'])
  })
  const t = await team(both, (id, req, ctx) => {
    if (id) return repair(id, req, ctx)
    write(req.cwd, 'src/b.js', 'export const v = 2\n')
    return { text: 'fixed b' }
  }, { plan: [['T1', 'src/a.js'], ['T2', 'src/b.js, src/b2.js']] })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.match(notes(t), /repair lane T2 not merged: it changed files it does not own: src\/a\.js/)
  assert.equal(read(t, 'src/a.js'), 'export const v = 2\n')
  assert.ok(!existsSync(join(t.out.worktree.path, 'src/b2.js')))
})

test('one repairer throws: its peer still settles, nothing is merged and both keep their work', async () => {
  let peerDone = false
  const { repair } = together(async (id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') return
    await sleep(200)
    peerDone = true
  })
  // a backend that rejects is answered {ok:false}; only the engine's own agent call can throw
  const t = await team(both, repair, { before: (ctx) => {
    const real = ctx.engine.agent.bind(ctx.engine)
    ctx.engine.agent = async (runId, role, route, args, task) => {
      const res = await real(runId, role, route, args, task)
      if (role === 'repairer' && task === 'T2') throw new Error('backend exploded')
      return res
    }
  } })
  assert.ok(peerDone)
  assert.equal(t.out.stage, 'blocked', JSON.stringify(t.out.blocked))
  assert.match(JSON.stringify(t.out.blocked), /backend exploded/)
  assert.equal(t.repairs.length, 2)
  assert.equal(t.out.ready, null)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 1\n', 'export const v = 1\n'])
  assert.ok(t.out.agents.every((a) => a.status !== 'running'))
  await setAside(t, 'export const v = 2\n')
})

test('a merge conflict on one lane leaves the run branch clean and sends that lane to one repairer', async () => {
  const { repair } = together()
  const t = await team(both, (id, req, ctx) => {
    if (id) return repair(id, req, ctx)
    write(req.cwd, 'src/b.js', 'export const v = 3\n')
    return { text: 'fixed b' }
  }, { before: (ctx) => {
    const real = ctx.engine.mergeTask.bind(ctx.engine)
    let repairing = false
    ctx.engine.mergeTask = (runId, id, at) => {
      repairing = ctx.repairs.length > 0
      return repairing && id === 'T2' ? { merged: false, conflicts: ['src/b.js'] } : real(runId, id, at)
    }
  } })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.match(notes(t), /repair lane T2 not merged: merge conflict in src\/b\.js/)
  assert.equal(read(t, 'src/b.js'), 'export const v = 3\n')
})

test('the run branch changed while the repairers worked: nothing is merged, the run blocks', async () => {
  const { repair } = together(async (id, req, ctx) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') write(ctx.get().worktree.path, 'stray.js', 'export const s = 1\n')
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'blocked')
  assert.equal(t.out.blocked.reason, 'repair_base_changed')
  assert.ok(BLOCKED.repair_base_changed) // else the board and the phone show the raw code
  assert.equal(t.out.ready, null)
  assert.equal(read(t, 'src/a.js'), 'export const v = 1\n')
  assert.ok(existsSync(join(t.out.worktree.path, 'stray.js'))) // not ours to delete
})

test('a stop while the repairers work: cancelled, nothing merged, no agent left running, their work kept', async () => {
  const { repair } = together((id, req, ctx) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    ctx.engine.cancel(ctx.id)
    return { stopReason: 'cancelled', error: 'stopped' }
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'cancelled', JSON.stringify(t.out.blocked))
  assert.equal(t.repairs.length, 2)
  assert.ok(t.out.agents.every((a) => a.status !== 'running'))
  assert.equal(read(t, 'src/a.js'), 'export const v = 1\n')
  await setAside(t, 'export const v = 2\n')
})

/** Each lane's work is on a kept branch and its task branch holds nothing the run lacks. */
async function setAside(t, text) {
  for (const x of t.out.tasks) {
    assert.equal(await show(t, `${x.worktree.branch}-kept-r2`, fileOf[x.id]), text)
    assert.deepEqual(await revs(t.repo, `${t.out.worktree.branch}..${x.worktree.branch}`), [])
  }
}

// a stop releases the lanes at once; a killed engine cannot, so the next execution does
for (const how of ['stopped', 'killed']) {
  test(`a ${how} repair round, then one repairer: the lane work is kept and a later phase can use the task branches`, async () => {
    let resumed = false
    const { repair } = together(async (id, req, ctx) => {
      write(req.cwd, fileOf[id], 'export const v = 2\n')
      if (id === 'T1') await git(run, req.cwd, ['commit', '-q', '-a', '-m', 'fix']) // T2's edit stays uncommitted
      ctx.engine.cancel(ctx.id)
      return { stopReason: 'cancelled', error: 'stopped' }
    })
    let release
    const t = await team(both, (id, req, ctx) => (resumed ? fixBoth(id, req) : repair(id, req, ctx)), { before: (ctx) => {
      if (how !== 'killed') return
      release = ctx.engine.releaseLanes
      ctx.engine.releaseLanes = async () => ({})
    } })
    assert.equal(t.out.stage, 'cancelled', JSON.stringify(t.out.blocked))
    if (release) t.engine.releaseLanes = release
    else await setAside(t, 'export const v = 2\n')
    write(t.repo, '.ardhan/project.json', JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, maxEngineers: 1 }))
    resumed = true
    t.engine.d.store.update(t.id, (x) => { x.outcome = null; delete x.blocked })
    t.out = await t.engine.execute(t.id, {})
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.equal(t.repairs.at(-1).id, null) // the serial recovery
    await setAside(t, 'export const v = 2\n')
    // a continued run has no record of the task worktrees: it finds only the branches
    assert.equal(await t.engine.dropTaskWorktrees(t.id), true)
    t.engine.d.store.update(t.id, (x) => { for (const u of x.tasks) delete u.worktree })
    const again = await t.engine.taskWorktree(t.id, 'T1', await sha(t.out.worktree.path))
    assert.equal(await sha(again.path), await sha(t.out.worktree.path))
    // work that is not a lane's stays refused and is never reset
    await commit(again.path, 'src/a.js', 'export const v = "mine"\n')
    const mine = await sha(again.path)
    await git(run, t.repo, ['worktree', 'remove', '--force', again.path])
    t.engine.d.store.update(t.id, (x) => { delete x.tasks[0].worktree })
    await t.engine.releaseLanes(t.id)
    await assert.rejects(t.engine.taskWorktree(t.id, 'T1', await sha(t.out.worktree.path)), /commits not on the run branch/)
    assert.equal(await sha(t.repo, again.branch), mine)
  })
}

test('a commit-msg hook that wants conventional subjects accepts the repair merges, each of its checked commit', async () => {
  const { repair } = together()
  const t = await team(both, repair, atRepair((ctx) => {
    const hook = join(ctx.repo, '.git', 'hooks', 'commit-msg')
    writeFileSync(hook, '#!/bin/sh\nhead -n 1 "$1" | grep -Eq "^(chore|fix|feat)(\\([a-z]+\\))?: "\n', { mode: 0o755 })
  }))
  assert.equal(t.out.stage, 'ready', notes(t))
  assert.equal(t.repairs.length, 2, notes(t))
  const merges = (await git(run, t.out.worktree.path, ['log', '--merges', '--grep', '^chore(repair)', '--format=%s|%P'])).stdout
  for (const id of ['T1', 'T2']) {
    const lane = await sha(t.repo, t.out.tasks.find((x) => x.id === id).worktree.branch)
    assert.match(merges, new RegExp(`chore\\(repair\\): merge the ${id} repair\\|\\S+ ${lane}`))
  }
})

const sha = async (dir, ref = 'HEAD') => (await git(run, dir, ['rev-parse', ref])).stdout.trim()
const commit = async (dir, file, text) => { write(dir, file, text); await git(run, dir, ['add', '-A']); await git(run, dir, ['commit', '-q', '-m', 'x']) }
/** Runs `before(ctx)` once, when the parallel round is about to start. */
const atRepair = (fn) => ({ before: (ctx) => {
  const real = ctx.engine.parallelRepair.bind(ctx.engine)
  ctx.engine.parallelRepair = async (runId, args) => { await fn(ctx); return real(runId, args) }
} })
const fixBoth = (id, req) => { for (const f of both) write(req.cwd, f, 'export const v = 2\n'); return { text: 'fixed' } }

test('a lane whose commit a hook rejects: nothing is merged, the run blocks and cleanup keeps the edits until they are committed or discarded', async () => {
  const { repair } = together()
  const t = await team(both, repair, atRepair((ctx) => {
    const hook = join(ctx.repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\ngit symbolic-ref --short HEAD | grep -q -- -t2 && exit 1\nexit 0\n', { mode: 0o755 })
  }))
  assert.equal(t.out.stage, 'blocked', notes(t))
  assert.equal(t.out.blocked.reason, 'repair_unsaved')
  assert.ok(BLOCKED.repair_unsaved)
  assert.equal(t.out.ready, null)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 1\n', 'export const v = 1\n'])
  const tree = t.out.tasks[1].worktree.path
  assert.equal(await t.engine.dropTaskWorktrees(t.id), false)
  assert.equal(readFileSync(join(tree, 'src/b.js'), 'utf8'), 'export const v = 2\n')
  assert.equal(existsSync(t.out.tasks[0].worktree.path), false) // the saved lane's tree goes
  await git(run, tree, ['reset', '-q', '--hard']) // discarded: the refused commit left the edit staged
  assert.equal(await t.engine.dropTaskWorktrees(t.id), true)
  assert.equal(existsSync(tree), false)
})

test('a task branch ahead of the run: its commits are set aside and both lanes start at the run\'s head', async () => {
  const { repair } = together()
  const starts = []
  const t = await team(both, async (id, req, ctx) => {
    starts.push([await sha(req.cwd), await sha(ctx.get().worktree.path)])
    return repair(id, req, ctx)
  }, atRepair((ctx) => commit(ctx.get().tasks[0].worktree.path, 'src/a.js', 'export const v = 77\n')))
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(starts.length, 2)
  for (const [lane, runHead] of starts) assert.equal(lane, runHead)
  assert.equal(await show(t, `${t.out.tasks[0].worktree.branch}-kept-r2`, 'src/a.js'), 'export const v = 77\n')
  assert.equal(read(t, 'src/a.js'), 'export const v = 2\n')
})

test('a task worktree on another branch: that branch is not moved, nothing runs there, one repairer', async () => {
  let was
  const t = await team(both, fixBoth, atRepair(async (ctx) => {
    const tree = ctx.get().tasks[1].worktree.path
    await git(run, tree, ['checkout', '-q', '-b', 'mine'])
    was = await sha(tree)
  }))
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.repairs.map((r) => [r.id, r.cwd]), [[null, t.out.worktree.path]])
  assert.equal(await sha(t.repo, 'mine'), was)
  assert.match(notes(t), /is not on its task branch/)
})

test('a commit added to a lane after its scope check is not merged', async () => {
  const { repair } = together()
  const t = await team(both, repair, { before: (ctx) => {
    const real = ctx.engine.mergeTask.bind(ctx.engine)
    ctx.engine.mergeTask = async (runId, id, at) => {
      if (at && id === 'T1') await commit(ctx.get().tasks[1].worktree.path, 'app.js', 'export const app = 666\n')
      return real(runId, id, at)
    }
  } })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual([read(t, 'src/b.js'), read(t, 'app.js')], ['export const v = 2\n', 'export const app = 1\n'])
})

test('a commit on the run branch between two merges: the second is not merged, the run blocks', async () => {
  const { repair } = together()
  const t = await team(both, repair, { before: (ctx) => {
    const real = ctx.engine.mergeTask.bind(ctx.engine)
    ctx.engine.mergeTask = async (runId, id, at) => {
      if (at && id === 'T2') await commit(ctx.get().worktree.path, 'stray.js', 'export const s = 1\n')
      return real(runId, id, at)
    }
  } })
  assert.equal(t.out.stage, 'blocked', notes(t))
  assert.equal(t.out.blocked.reason, 'repair_base_changed')
  assert.match(t.out.blocked.detail, /only T1 was merged\. Their work stays on \S+-t2-kept-r2$/)
  assert.doesNotMatch(BLOCKED.repair_base_changed, /nothing/) // one lane was merged
  assert.equal(read(t, 'src/b.js'), 'export const v = 1\n')
})

test('the Build chapter does not count an integration repair as the task\'s build', () => {
  const step = (key, startedAt, endedAt, more) => ({ key, task: 'T1', state: 'done', startedAt, endedAt, ...more })
  const [build] = timelineOf({ stage: 'ready', tasks: [{ id: 'T1', title: 'Build a', state: 'merged' }], steps: [step('implement', 10, 20), step('repair', 500, 900, { integration: true })] })
  assert.deepEqual([build.title, build.startedAt, build.endedAt, build.events[0].endedAt], ['Build', 10, 20, 20])
})

for (const stopReason of ['stalled', 'timeout']) {
  test(`a ${stopReason} lane is a failed attempt: the peer's fix stays, the next round has one repairer`, async () => {
    const { repair } = together((id, req) => {
      if (id === 'T2') return { stopReason, error: `repairer ${stopReason}` }
      write(req.cwd, 'src/a.js', 'export const v = 2\n')
    })
    const t = await team(both, (id, req, ctx) => (id ? repair(id, req, ctx) : fixBoth(id, req)))
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    const second = t.out.history.find((h) => h.round === 2)
    assert.deepEqual(second.items, [`agent:${stopReason}`])
    assert.equal(second[stopReason], true)
    assert.equal(t.repairs.length, 3)
    assert.match(t.repairs[2].prompt, /src\/b\.js is wrong/)
    assert.doesNotMatch(t.repairs[2].prompt, /src\/a\.js is wrong/)
  })

  test(`repairers that are always ${stopReason} stop at the configured limit, with no extra attempt`, async () => {
    const t = await team(both, async () => ({ stopReason, error: `repairer ${stopReason}` }), { extra: { maxRounds: 3 } })
    assert.equal(t.out.stage, 'blocked', notes(t))
    assert.equal(t.out.blocked.reason, 'agent_stalled')
    // round 2: the two lanes; rounds 3 and 4: one repairer each
    assert.deepEqual(t.repairs.map((r) => r.id && 'lane'), ['lane', 'lane', null, null])
  })
}

/** Both lanes change their file but the review still finds the same, so the next rung is the debugger's. */
const stillWrong = async (debug, repairer) => {
  const { repair } = together((id, req) => write(req.cwd, fileOf[id], 'export const v = 2\n'))
  return team(both, (id, req, ctx) => (id && ctx.repairs.length <= 2 ? repair(id, req, ctx) : repairer(id, req, ctx)), { before: (ctx) => {
    const real = ctx.engine.agent.bind(ctx.engine)
    ctx.engine.agent = async (runId, role, route, args, task) => {
      if (role === 'debugger') return debug()
      if (role === 'reviewer' && !task && ctx.reviews === 1) { ctx.reviews = 2; return { ok: true, ...verdict(both) } }
      return real(runId, role, route, args, task)
    }
  } })
}

test('the debugger rung stays with one repairer when the debugger fails', async () => {
  const t = await stillWrong(() => ({ ok: false, error: 'no answer' }), fixBoth)
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.repairs.map((r) => r.id && 'lane'), ['lane', 'lane', null])
})

test('the debugger rung stays with one repairer after a resume', async () => {
  let limited = true
  const t = await stillWrong(() => ({ ok: true, text: 'look here' }), (id, req) => {
    if (limited) { limited = false; return { stopReason: 'error', error: 'usage limit reached' } }
    return fixBoth(id, req)
  })
  assert.equal(t.out.stage, 'paused', JSON.stringify(t.out.blocked))
  t.out = await t.engine.execute(t.id, {})
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.repairs.map((r) => r.id && 'lane'), ['lane', 'lane', null, null])
})

test('a real conflict in a repair merge is aborted: index, MERGE_HEAD and both branches stay as they were', async () => {
  const t = await team([], fixBoth)
  const wt = t.out.worktree.path
  const task = t.out.tasks[0].worktree
  await git(run, task.path, ['reset', '-q', '--hard', await sha(wt)])
  await commit(task.path, 'src/a.js', 'export const v = "lane"\n')
  await commit(wt, 'src/a.js', 'export const v = "run"\n')
  const [into, lane] = [await sha(wt), await sha(task.path)]
  const m = await t.engine.mergeTask(t.id, 'T1', { sha: lane, into })
  assert.deepEqual(m, { merged: false, conflicts: ['src/a.js'] })
  assert.equal(await sha(wt), into)
  assert.equal((await git(run, wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code, 1)
  assert.equal((await git(run, wt, ['status', '--porcelain'])).stdout, '')
  assert.equal(await sha(task.path), lane)
})
