// Repair round for `ardhan run`: a stop beats a late plan, a re-plan replaces the tasks and keeps the earlier spec as
// context, the planner's earlier-runs list is this repo's. Engine tests with a fake planner; real git repo on disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const clear = { structured: { ready: true, summary: 'looks right', criteria: [], findings: [] } }

const SINGLE = '# Rename a\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: works\n## Scope\n- In: app.js\n- Out: the rest\n## Assumptions\nnone\n## Open questions\nnone\n## Approach\n- a\n## Risks\nnone\n'
const TEAM = `${SINGLE}## Tasks\n### T1: change a\n- Files: app.js\n- Done when: a is 2\n`

async function setup({ script }) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-rr-'))
  await git(real, dir, ['init', '-q', '-b', 'main'])
  await git(real, dir, ['config', 'user.email', 't@t'])
  await git(real, dir, ['config', 'user.name', 't'])
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(real, dir, ['add', '-A'])
  await git(real, dir, ['commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-rrhome-'))
  const store = new Store()
  const subagents = { async startActivation(spec) {
    const role = spec.label.replace('ardhan ', '')
    const answer = await script(role, spec.request)
    return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
  } }
  const engine = new Engine({ run: real, store, subagents, roles: () => resolveRoles(catalog), notify: () => {} })
  const r = store.save(newRun(store, { sessionId: 's', repo: dir, goal: 'change a' }))
  return { dir, store, engine, id: r.id, get: () => store.get(r.id) }
}

const stop = (t) => t.store.update(t.id, (x) => { x.stage = 'cancelled' }) // what `ardhan stop` writes for a run with no executor

test('engine.plan: a stop while the planner works wins; the late plan is dropped and the run stays cancelled', async () => {
  let release
  const gate = new Promise((res) => { release = res })
  let started
  const seen = new Promise((res) => { started = res })
  const t = await setup({ script: async (role) => { if (role === 'planner') { started(); await gate; return { text: SINGLE } } return clear } })
  const planning = t.engine.plan(t.id, null, undefined)
  await seen
  stop(t)
  release()
  await assert.rejects(planning, /was stopped while it was planned/)
  assert.equal(t.get().stage, 'cancelled')
  assert.equal(t.get().spec, null)
  await assert.rejects(t.engine.plan(t.id, null, undefined), /was stopped: nothing is planned/)
  assert.throws(() => t.engine.approveSpec(t.id, { sha256: 'x' }), /nothing to approve/)
})

test('engine.plan: a stop while an answer is re-planned keeps the earlier spec and the stop', async () => {
  let release
  const gate = new Promise((res) => { release = res })
  let started
  const seen = new Promise((res) => { started = res })
  let calls = 0
  const t = await setup({ script: async (role) => { if (role === 'planner') { if (++calls === 2) { started(); await gate } return { text: SINGLE } } return clear } })
  const first = await t.engine.plan(t.id, null, undefined)
  const again = t.engine.plan(t.id, null, undefined)
  await seen
  stop(t)
  release()
  await assert.rejects(again, /was stopped while it was planned/)
  assert.equal(t.get().stage, 'cancelled')
  assert.equal(t.get().spec.sha256, first.spec.sha256)
})

test('engine.plan: a re-plan whose spec has no tasks clears the old tasks, and the run is implemented by one agent', async () => {
  let reply = TEAM
  const briefs = []
  const t = await setup({ script: async (role, req) => {
    if (role === 'planner') return { text: reply }
    if (role === 'implementer') { briefs.push(req.prompt[0].text); writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    return clear
  } })
  const team = await t.engine.plan(t.id, null, undefined)
  assert.equal(team.tasks.length, 1)
  reply = SINGLE
  const single = await t.engine.plan(t.id, null, undefined)
  assert.equal(single.tasks, undefined)
  t.engine.approveSpec(t.id, { sha256: single.spec.sha256, quote: 'yes', at: 1 })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(briefs.length, 1, 'the implementer ran')
  assert.match(briefs[0], /Implement this approved spec/)
  assert.doesNotMatch(briefs[0], /Your task: T1/)
})

test('engine.plan: a re-plan gets the earlier spec as revision context; the first plan does not', async () => {
  const briefs = []
  const t = await setup({ script: async (role, req) => { if (role === 'planner') { briefs.push(req.prompt[0].text); return { text: SINGLE } } return clear } })
  await t.engine.plan(t.id, null, undefined)
  assert.doesNotMatch(briefs[0], /previous-spec/)
  await t.engine.plan(t.id, null, undefined)
  assert.match(briefs[1], /keep every requirement, acceptance criterion, scope limit, Base or Branch line and task it states/)
  assert.match(briefs[1], /````previous-spec\n# Rename a\n## Goal/)
})

test('engine.plan: earlier runs are this repo\'s, even when 500 newer runs belong to other repos', async () => {
  let brief
  const t = await setup({ script: async (role, req) => { if (role === 'planner') { brief = req.prompt[0].text; return { text: SINGLE } } return clear } })
  t.store.save({ ...newRun(t.store, { sessionId: 's', repo: t.dir, goal: 'g', name: 'mine' }), createdAt: 1, spec: { title: 'Mine', text: '# x', sha256: 'x' }, stage: 'done' })
  for (let i = 0; i < 505; i++) t.store.save({ ...newRun(t.store, { sessionId: 's', repo: '/elsewhere', goal: 'g', name: `o-${i}` }), createdAt: 10_000 + i })
  await t.engine.plan(t.id, null, undefined)
  assert.match(brief, /- A-mine \| Mine \| done \| no MR \|/)
})
