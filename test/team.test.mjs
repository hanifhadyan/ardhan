import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTasks, validateTasks, pathsOverlap, ownsPath, nextTasks, teamStatus, tasksOf, taskLine } from '../src/team.js'
import { plannerBrief } from '../src/briefs.js'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { main } from '../bin/ardhan.mjs'
import { clearHostEnv, NO_HERMES } from './host-env.mjs'

const SPEC = `# Big change
## Goal
Do a lot.
## Acceptance criteria
- [ ] AC1: it works
## Tasks
### T1: Core
- Files: src/core.js, test/core.test.mjs
- Done when: core tests pass

###  T2:   Cli   side
*  files:  \`bin/x.mjs\` ,  src/cli/**
* DEPENDS: t1
- Done when: x runs
- Done when: x prints help
## Risks
none
`

const T = (id, files, depends = []) => ({ id, title: id, files, depends, done: ['x'] })

test('parseTasks reads tasks in spec order and tolerates whitespace, * bullets, lower-case keys', () => {
  assert.deepEqual(parseTasks(SPEC), [
    { id: 'T1', title: 'Core', files: ['src/core.js', 'test/core.test.mjs'], depends: [], done: ['core tests pass'] },
    { id: 'T2', title: 'Cli   side', files: ['bin/x.mjs', 'src/cli/**'], depends: ['T1'], done: ['x runs', 'x prints help'] },
  ])
})

test('parseTasks: no section → []; stops at the next ## section', () => {
  assert.deepEqual(parseTasks('# t\n## Acceptance criteria\n- [ ] AC1: a\n'), [])
  assert.deepEqual(parseTasks(undefined), [])
  assert.equal(parseTasks(SPEC).length, 2) // "## Risks" after the tasks is not part of T2
  assert.deepEqual(parseTasks('## Tasks\n### T1: a\n- Files: a.js\n- Depends: none\n')[0].depends, [])
})

// valid Markdown heading whitespace: extra spaces/tabs after the #s, up to 3 spaces of indent
const SPACED = SPEC.replace('## Tasks', '  ##  Tasks').replace('### T1: Core', '  ### T1: Core').replace('###  T2:', '   ### T2:').replace('## Risks', ' ##\tRisks')

test('parseTasks: indented headings and extra spaces after ## / ### still yield the tasks', () => {
  assert.deepEqual(parseTasks(SPACED), parseTasks(SPEC))
  assert.equal(parseTasks(SPACED).length, 2) // the indented "## Risks" still ends the section
  assert.equal(parseTasks('##\tTasks\n###\tT1: a\n- Files: a.js\n').length, 1)
  assert.equal(parseTasks('    ## Tasks\n### T1: a\n- Files: a.js\n').length, 0) // 4 spaces = code block, not a heading
})

test('pathsOverlap: equal, directory prefix, glob', () => {
  assert.ok(pathsOverlap('src/x.js', 'src/x.js'))
  assert.ok(pathsOverlap('./src/x.js', 'src/x.js'))
  assert.ok(pathsOverlap('src/', 'src/x.js'))
  assert.ok(pathsOverlap('src/x.js', 'src/'))
  assert.ok(pathsOverlap('src', 'src/a/b.js'))
  assert.ok(pathsOverlap('src/*.js', 'src/x.js'))
  assert.ok(pathsOverlap('src/**', 'src/a/b.js'))
  assert.ok(pathsOverlap('src/**/*.test.*', 'src/a.test.ts')) // `**/` matches no directory too
  assert.ok(pathsOverlap('src/**/*.test.*', 'src/a/b.test.ts'))
  assert.ok(!pathsOverlap('src/**/*.test.*', 'srcx/a.test.ts'))
  assert.ok(pathsOverlap('test/a.test.mjs', 'test/*.mjs'))
  assert.ok(!pathsOverlap('src/*.js', 'src/a/x.js')) // * stops at a slash
  assert.ok(!pathsOverlap('src/a.js', 'src/ab.js'))
  assert.ok(!pathsOverlap('src', 'srcs/x.js'))
  assert.ok(!pathsOverlap('src/*.js', 'src/x.mjs'))
  assert.ok(!pathsOverlap('a.js', 'axjs')) // . is literal in a glob
  assert.ok(!pathsOverlap('a*.js', 'axjs'))
})

test('pathsOverlap: two globs overlap when their fixed prefixes do', () => {
  assert.ok(pathsOverlap('src/*.js', 'src/a*'))
  assert.ok(pathsOverlap('src/a*', 'src/*.js'))
  assert.ok(pathsOverlap('src/**', 'src/lib/*.js'))
  assert.ok(!pathsOverlap('src/*.js', 'test/*.js'))
  assert.ok(!pathsOverlap('src/a*', 'src/b*'))
})

test('ownsPath: all pathsOverlap accepts, plus a sibling test with the same base name', () => {
  assert.ok(ownsPath(['src/x.js'], 'src/x.js'))
  assert.ok(ownsPath(['src/'], 'src/a/b.js'))
  assert.ok(ownsPath(['docs/', 'src/x.js'], 'src/x.js'))
  assert.ok(!ownsPath([], 'src/x.js'))
  assert.ok(ownsPath(['src/*.js'], 'src/x.js'))
  assert.ok(ownsPath(['tools/x.mjs'], 'tools/x.test.mjs'))
  assert.ok(ownsPath(['./tools/x.mjs'], 'tools/x.spec.ts'))
  assert.ok(ownsPath(['a/select.test.tsx'], 'a/select.test.ts'))
  assert.ok(ownsPath(['a/select.test.tsx'], 'a/select.spec.tsx'))
  assert.ok(!ownsPath(['tools/x.mjs'], 'tools/xy.test.mjs'))
  assert.ok(!ownsPath(['tools/x.mjs'], 'test/x.test.mjs'))
  assert.ok(!ownsPath(['tools/x.mjs'], 'tools/sub/x.test.mjs'))
  assert.ok(!ownsPath(['tools/x.mjs'], 'tools/x.mjs.bak'))
  assert.ok(!ownsPath(['tools/*.mjs'], 'tools/x.test.ts')) // a glob gets no extra siblings
  assert.ok(!ownsPath(['tools/'], 'other/x.test.mjs'))
  assert.ok(!ownsPath(['.eslintrc'], '.test.js')) // no base name, no siblings
})

test('validateTasks and nextTasks: a task and the sibling test another task owns clash', () => {
  const t = [T('T1', ['src/a.js']), T('T2', ['src/a.test.ts'])]
  assert.deepEqual(validateTasks(t), ['T1 (src/a.js) and T2 (src/a.test.ts) own overlapping paths and neither depends on the other'])
  assert.deepEqual(validateTasks([t[0], T('T2', ['src/a.test.ts'], ['T1'])]), [])
  assert.deepEqual(nextTasks(t, {}), ['T1'])
  assert.deepEqual(nextTasks(t, { T1: 'running' }), [])
  assert.deepEqual(nextTasks([t[1], t[0]], { T2: 'running' }), [])
  assert.deepEqual(nextTasks([t[0], T('T2', ['src/b.test.ts'])], {}), ['T1', 'T2'])
})

test('validateTasks: the siblings of a path do not clash with an unrelated glob', () => {
  assert.deepEqual(validateTasks([T('T1', ['src/a.js']), T('T2', ['src/**/*.md'])]), [])
})

test('validateTasks: valid list → []', () => {
  assert.deepEqual(validateTasks(parseTasks(SPEC)), [])
  assert.deepEqual(validateTasks([]), [])
  // overlap is fine when one task (transitively) depends on the other
  assert.deepEqual(validateTasks([T('T1', ['src/']), T('T2', ['src/a.js'], ['T1'])]), [])
  assert.deepEqual(validateTasks([T('T1', ['src/']), T('T2', ['lib/'], ['T1']), T('T3', ['src/a.js'], ['T2'])]), [])
})

test('validateTasks names every kind of problem', () => {
  assert.deepEqual(validateTasks([T('T1', ['a']), T('T1', ['b'])]), ['duplicate task id T1'])
  assert.deepEqual(validateTasks([T('T1', ['a'], ['T9'])]), ['T1 depends on T9, which does not exist'])
  assert.deepEqual(validateTasks([T('T1', [])]), ['T1 has no Files'])
  assert.deepEqual(validateTasks([T('T1', ['a'], ['T2']), T('T2', ['b'], ['T1'])]), ['dependency cycle T1 -> T2 -> T1'])
  assert.deepEqual(validateTasks([T('T1', ['a'], ['T1'])]), ['dependency cycle T1 -> T1'])
  const many = Array.from({ length: 7 }, (_, i) => T(`T${i + 1}`, [`f${i}`]))
  assert.deepEqual(validateTasks(many), ['7 tasks, at most 6 allowed'])
  assert.deepEqual(validateTasks(many, { maxTasks: 7 }), [])
  assert.deepEqual(validateTasks([T('T1', ['src/']), T('T2', ['src/x.js'])]),
    ['T1 (src/) and T2 (src/x.js) own overlapping paths and neither depends on the other'])
  // T2 and T3 both depend on T1 but not on each other
  assert.equal(validateTasks([T('T1', ['a']), T('T2', ['src/'], ['T1']), T('T3', ['src/**'], ['T1'])]).length, 1)
})

const diamond = [T('T1', ['a.js']), T('T2', ['b.js'], ['T1']), T('T3', ['c.js'], ['T1']), T('T4', ['d.js'], ['T2', 'T3'])]

test('nextTasks: diamond graph', () => {
  assert.deepEqual(nextTasks(diamond, {}), ['T1'])
  assert.deepEqual(nextTasks(diamond, { T1: 'running' }), [])
  assert.deepEqual(nextTasks(diamond, { T1: 'ready' }), []) // ready is not merged yet
  assert.deepEqual(nextTasks(diamond, { T1: 'merged' }), ['T2', 'T3'])
  assert.deepEqual(nextTasks(diamond, { T1: 'merged', T2: 'merged' }), ['T3'])
  assert.deepEqual(nextTasks(diamond, { T1: 'merged', T2: 'merged', T3: 'running' }), [])
  assert.deepEqual(nextTasks(diamond, { T1: 'merged', T2: 'merged', T3: 'merged' }), ['T4'])
  assert.deepEqual(nextTasks(diamond, { T1: 'merged', T2: 'merged', T3: 'merged', T4: 'merged' }), [])
})

test('nextTasks: running tasks count against maxParallel; spec order breaks ties', () => {
  const flat = [T('T1', ['a']), T('T2', ['b']), T('T3', ['c']), T('T4', ['d'])]
  assert.deepEqual(nextTasks(flat, {}), ['T1', 'T2', 'T3'])
  assert.deepEqual(nextTasks(flat, {}, { maxParallel: 2 }), ['T1', 'T2'])
  assert.deepEqual(nextTasks(flat, { T1: 'running' }, { maxParallel: 2 }), ['T2'])
  assert.deepEqual(nextTasks(flat, { T1: 'running', T2: 'running', T3: 'running' }), [])
  assert.deepEqual(nextTasks(flat, { T4: 'running' }), ['T1', 'T2'])
})

test('nextTasks: a running task that owns an overlapping path holds the other back', () => {
  const t = [T('T1', ['src/a.js']), T('T2', ['src/'], []), T('T3', ['lib/x.js'])]
  assert.deepEqual(nextTasks(t, { T1: 'running' }), ['T3'])
  assert.deepEqual(nextTasks(t, {}), ['T1', 'T3']) // T2 clashes with T1 picked in this same pass
  assert.deepEqual(nextTasks(t, { T1: 'merged' }), ['T2', 'T3'])
})

test('nextTasks: a blocked task blocks its dependents forever', () => {
  assert.deepEqual(nextTasks(diamond, { T1: 'blocked' }), [])
  assert.deepEqual(nextTasks(diamond, { T1: 'merged', T2: 'blocked' }), ['T3'])
  assert.deepEqual(nextTasks(diamond, { T1: 'merged', T2: 'blocked', T3: 'merged' }), [])
})

test('teamStatus: done and stuck', () => {
  assert.deepEqual(teamStatus(diamond, {}), { done: false, stuck: [] })
  assert.deepEqual(teamStatus(diamond, { T1: 'merged', T2: 'merged', T3: 'merged', T4: 'merged' }), { done: true, stuck: [] })
  assert.deepEqual(teamStatus(diamond, { T1: 'merged', T2: 'blocked' }), { done: false, stuck: ['T4'] })
  assert.deepEqual(teamStatus(diamond, { T1: 'blocked' }), { done: false, stuck: ['T2', 'T3', 'T4'] }) // T4 waits on blocked work through T2/T3
  assert.deepEqual(teamStatus(diamond, { T1: 'merged', T2: 'blocked', T3: 'running' }), { done: false, stuck: ['T4'] })
})

test('tasksOf: pending state, one error listing every problem, plain spec → []', () => {
  const tasks = tasksOf(SPEC)
  assert.deepEqual(tasks.map((t) => t.state), ['pending', 'pending'])
  assert.equal(taskLine(tasks[0]), 'T1 [src/core.js, test/core.test.mjs]')
  assert.equal(taskLine(tasks[1]), 'T2 [bin/x.mjs, src/cli/**] after T1')
  assert.throws(() => tasksOf('## Tasks\n### T1: a\n- Files: x\n- Depends: T7\n### T2: b\n- Done when: y\n'), /T2 has no Files[^]*T1 depends on T7/)
  assert.deepEqual(tasksOf('# t\n## Acceptance criteria\n- [ ] AC1: a\n'), [])
})

test('plannerBrief asks for ## Tasks only for a goal that needs more than one session', () => {
  const b = plannerBrief({ goal: 'g', repo: '/r' })
  assert.match(b, /## Tasks/)
  assert.match(b, /ONLY when the goal needs more than one engineer session/)
  assert.match(b, /leave the section out/)
  assert.match(b, /at most 6 tasks/)
  assert.match(b, /disjoint files unless it depends on the task that owns them/)
  assert.match(b, /tests for a file belong to the task that owns that file/)
  assert.match(b, /- Files: .*\n- Depends: .*\n- Done when:/)
  assert.match(b, /## Acceptance criteria[^]*## Scope[^]*## Approach[^]*## Risks/) // the existing shape is still there
})

// ------------------------------------------------------------------ engine.plan and the CLI

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-team-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node -e 0' } }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function engineWith(plan) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = {
    async startActivation() {
      return { childId: 'c1', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: plan }] }), dispose: async () => {} }
    },
  }
  return { store, engine: new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) }) }
}

test('Engine.plan stores run.tasks with state pending', async () => {
  const repo = await makeRepo()
  const { store, engine } = engineWith(SPEC)
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'big' }))
  const out = await engine.plan(r.id, null, undefined)
  assert.equal(out.stage, 'approve')
  assert.deepEqual(out.tasks.map((t) => [t.id, t.state, t.depends]), [['T1', 'pending', []], ['T2', 'pending', ['T1']]])
})

test('Engine.plan: tasks under whitespace-variant headings are stored and validated', async () => {
  const repo = await makeRepo()
  const ok = engineWith(SPACED)
  const r1 = ok.store.save(newRun(ok.store, { sessionId: 's', repo, goal: 'big' }))
  assert.deepEqual((await ok.engine.plan(r1.id, null, undefined)).tasks.map((t) => t.id), ['T1', 'T2'])
  const bad = engineWith(SPACED.replace('* DEPENDS: t1\n', '* DEPENDS: T9\n'))
  const r2 = bad.store.save(newRun(bad.store, { sessionId: 's', repo, goal: 'big' }))
  await assert.rejects(bad.engine.plan(r2.id, null, undefined), /T2 depends on T9, which does not exist/)
})

test('Engine.plan: a spec without tasks has no run.tasks; a bad one is rejected with the problems', async () => {
  const repo = await makeRepo()
  const plain = engineWith('# t\n## Goal\ng\n## Acceptance criteria\n- [ ] AC1: a\n')
  const r1 = plain.store.save(newRun(plain.store, { sessionId: 's', repo, goal: 'small' }))
  const out = await plain.engine.plan(r1.id, null, undefined)
  assert.equal(out.stage, 'approve')
  assert.ok(!('tasks' in out))

  const bad = engineWith(`${SPEC.replace('src/cli/**', 'src/core.js')}`.replace('* DEPENDS: t1\n', ''))
  const r2 = bad.store.save(newRun(bad.store, { sessionId: 's', repo, goal: 'big' }))
  await assert.rejects(bad.engine.plan(r2.id, null, undefined), /not valid[^]*T1 \(src\/core\.js\) and T2 \(src\/core\.js\) own overlapping paths/)
  assert.equal(bad.store.get(r2.id).stage, 'cancelled') // a failed plan ends the run
})

test('ardhan plan --spec-file prints one line per task and rejects an invalid task list', async () => {
  const repo = await makeRepo()
  clearHostEnv()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-clihome-'))
  writeFileSync(join(process.env.ARDHAN_HOME, 'config.json'), JSON.stringify({ host: 'terminal', catalog, exe: { hermes: NO_HERMES } }))
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-spec-'))
  const good = join(dir, 'good.md')
  writeFileSync(good, SPEC)
  const lines = []
  assert.equal(await main(['plan', '--repo', repo, '--spec-file', good, 'big goal'], (s) => lines.push(s)), 0)
  assert.match(lines.join('\n'), /T1 \[src\/core\.js, test\/core\.test\.mjs\]\nT2 \[bin\/x\.mjs, src\/cli\/\*\*\] after T1$/)

  const bad = join(dir, 'bad.md')
  writeFileSync(bad, SPEC.replace('* DEPENDS: t1\n', '* DEPENDS: T9\n'))
  await assert.rejects(main(['plan', '--repo', repo, '--spec-file', bad, 'big goal'], () => {}), /T2 depends on T9, which does not exist/)
})

test('ardhan plan --spec-file validates tasks under whitespace-variant headings', async () => {
  const repo = await makeRepo()
  clearHostEnv()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-clihome-'))
  writeFileSync(join(process.env.ARDHAN_HOME, 'config.json'), JSON.stringify({ host: 'terminal', catalog, exe: { hermes: NO_HERMES } }))
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-spec-'))
  const good = join(dir, 'good.md')
  writeFileSync(good, SPACED)
  const lines = []
  assert.equal(await main(['plan', '--repo', repo, '--spec-file', good, 'big goal'], (s) => lines.push(s)), 0)
  assert.match(lines.join('\n'), /T1 \[src\/core\.js, test\/core\.test\.mjs\]\nT2 \[bin\/x\.mjs, src\/cli\/\*\*\] after T1$/)
  const bad = join(dir, 'bad.md')
  writeFileSync(bad, SPACED.replace('* DEPENDS: t1\n', '* DEPENDS: T9\n'))
  await assert.rejects(main(['plan', '--repo', repo, '--spec-file', bad, 'big goal'], () => {}), /T2 depends on T9, which does not exist/)
})

test('a task may also change the files of the tasks it depends on (they are merged before it starts)', async () => {
  const { ownedFiles } = await import('../src/team.js')
  const tasks = [
    { id: 'T1', files: ['src/a.js', 'test/a.test.mjs'], depends: [] },
    { id: 'T2', files: ['src/b.js'], depends: ['T1'] },
    { id: 'T3', files: ['bin/cli.mjs'], depends: ['T2'] },
    { id: 'T4', files: ['src/c.js'], depends: [] },
  ]
  assert.deepEqual(ownedFiles(tasks, 'T1'), ['src/a.js', 'test/a.test.mjs'])
  assert.deepEqual(ownedFiles(tasks, 'T3').sort(), ['bin/cli.mjs', 'src/a.js', 'src/b.js', 'test/a.test.mjs'])
  assert.deepEqual(ownedFiles(tasks, 'T4'), ['src/c.js']) // never a parallel task's files
})
