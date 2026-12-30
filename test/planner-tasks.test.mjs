// Example specs in the shape the planner brief asks for, scheduled by the real scheduler with the run's engineer cap.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tasksOf, nextTasks } from '../src/team.js'
import { RUN_DEFAULTS } from '../src/engine.js'

const cap = { maxParallel: RUN_DEFAULTS.maxEngineers }
const task = (id, files, depends) => `### ${id}: ${id} work\n- Files: ${files}\n${depends ? `- Depends: ${depends}\n` : ''}- Done when: its criteria and tests pass\n`
const spec = (...tasks) => `# Export\n## Approach\n- split by ownership\n## Risks\nnone\n## Tasks\n${tasks.join('')}## Real test\n### Export\n- AC1 · CLI · input: export · expected: a file\n`

test('planner example: independent parts start together', () => {
  const tasks = tasksOf(spec(task('T1', 'src/web.js, test/web.test.mjs'), task('T2', 'src/cli.js, test/cli.test.mjs')))
  assert.deepEqual(nextTasks(tasks, {}, cap), ['T1', 'T2'])
})

test('planner example: a shared prerequisite runs alone, and its users start together only once it is merged', () => {
  const tasks = tasksOf(spec(task('T1', 'src/format.js'), task('T2', 'src/web.js', 'T1'), task('T3', 'src/cli.js', 'T1')))
  assert.deepEqual(nextTasks(tasks, {}, cap), ['T1'])
  for (const state of ['running', 'ready', 'blocked']) assert.deepEqual(nextTasks(tasks, { T1: state }, cap), [], state)
  assert.deepEqual(nextTasks(tasks, { T1: 'merged' }, cap), ['T2', 'T3'])
})

test('planner example: more independent parts than the engineer cap leave the rest waiting', () => {
  const tasks = tasksOf(spec(...[1, 2, 3, 4].map((n) => task(`T${n}`, `src/p${n}.js`))))
  assert.deepEqual(nextTasks(tasks, {}, cap), ['T1', 'T2', 'T3'])
})

test('planner example: a small or coupled goal has no ## Tasks, so it stays a single build', () => {
  assert.deepEqual(tasksOf('# Label\n## Approach\n- one part: stays single\n## Risks\nnone\n'), [])
})

test('planner example: coupled parts split over a shared file with no Depends are refused, never run together', () => {
  assert.throws(() => tasksOf(spec(task('T1', 'src/format.js, src/web.js'), task('T2', 'src/format.js, src/cli.js'))), /own overlapping paths/)
})
