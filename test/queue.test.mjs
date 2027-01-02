// The queue: which runs a tick starts, and that a stop is never taken for a crash.
import test from 'node:test'
import assert from 'node:assert/strict'
import { QUEUE_SLOTS, canQueue, isQueued, queuePlan, queueTask } from '../src/queue.js'
import { board, decisionOf } from '../src/board.js'

const NOW = 10_000_000_000
const H = 3_600_000
const spec = { text: 't', sha256: 'x' }
const run = (id, over = {}) => ({ id, repo: `/${id}`, goal: id, stage: 'approve', spec, approval: { sha256: 'x' }, queue: { at: Number(id.slice(1)) }, createdAt: 1, updatedAt: 1, usage: {}, steps: [], agents: [], history: [], criteria: [], notes: [], ...over })
const live = (id, over) => run(id, { stage: 'implement', executor: { pid: 7, at: NOW - 1000 }, ...over })
const dead = (id, over) => run(id, { stage: 'implement', executor: { pid: 8, at: NOW - 1000 }, ...over })
const limit = (id, resetAt, over) => run(id, { stage: 'paused', paused: { reason: 'usage_limit', provider: 'claude', resetAt, at: NOW - 2 * H }, executor: { pid: 8, endedAt: 1 }, ...over })
const plan = (runs) => { const p = queuePlan(runs, { now: NOW, bootAt: NOW - H, alive: (pid) => pid === 7, provider: 'claude' }); return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.map((r) => r.id)])) }

test('queue: two at once, one per repo, oldest first; runs started by hand count too', () => {
  assert.equal(QUEUE_SLOTS, 2)
  assert.deepEqual(plan([run('A3'), run('A1'), run('A2')]).start, ['A1', 'A2'])
  assert.deepEqual(plan([run('A1', { repo: '/r' }), run('A2', { repo: '/r' }), run('A3')]).start, ['A1', 'A3'])
  assert.deepEqual(plan([live('A9', { queue: undefined, repo: '/r' }), run('A1', { repo: '/r' }), run('A2'), run('A3')]).start, ['A2'])
  assert.deepEqual(plan([live('A8', { queue: undefined }), live('A9', { queue: undefined }), run('A1')]).start, [])
})

test('queue: only an approved run that has not started, or one paused by a limit; an unapproved or changed spec never starts', () => {
  for (const over of [{ approval: null }, { approval: { sha256: 'old' } }, { kind: 'review' }, { stage: 'ready' }, { stage: 'cancelled' }, { stage: 'blocked' }, { stage: 'paused', paused: { reason: 'remote_diverged' } }]) {
    assert.equal(canQueue(run('A1', over)), false)
    assert.deepEqual(plan([run('A1', over)]), { start: [], interrupted: [], drop: ['A1'] })
  }
  assert.deepEqual(plan([run('A1', { queue: undefined })]).start, [])
})

test('queue: a usage limit holds everything until it resets, then the paused run goes on; no reset time: after an hour', () => {
  assert.deepEqual(plan([limit('A1', NOW + 1), run('A2')]).start, [])
  assert.deepEqual(plan([limit('A1', NOW - 1), run('A2')]).start, ['A1', 'A2'])
  assert.deepEqual(plan([limit('A1', undefined)]).start, ['A1'])
  assert.deepEqual(plan([limit('A1', NOW + 1, { queue: undefined }), run('A2')]).start, []) // a run outside the queue met the same limit
  assert.deepEqual(plan([limit('A1', NOW + 1, { paused: { reason: 'usage_limit', provider: 'codex', resetAt: NOW + 1, at: NOW } }), run('A2')]).start, ['A2'])
})

test('queue: a dead engine is started again, twice at most; one from before the last boot is dead even when its pid is in use', () => {
  assert.deepEqual(plan([dead('A1')]), { start: ['A1'], interrupted: ['A1'], drop: [] })
  assert.deepEqual(plan([live('A1', { executor: { pid: 7, at: NOW - 2 * H } })]).interrupted, ['A1'])
  assert.deepEqual(plan([dead('A1', { queue: { at: 1, restarts: 2 } })]), { start: [], interrupted: [], drop: ['A1'] })
  assert.deepEqual(plan([dead('A1', { queue: undefined })]), { start: [], interrupted: [], drop: [] }) // stopped by the user, or never queued
  assert.deepEqual(plan([live('A1')]), { start: [], interrupted: [], drop: [] })
})

test('board: a queued run is not something the user has to act on', () => {
  const store = { list: () => [run('A1'), run('A2', { queue: undefined, approval: null })] }
  const b = board(store, { now: NOW })
  assert.deepEqual(b.needsYou.map((r) => r.id), ['A2'])
  const q = b.runs.find((r) => r.id === 'A1')
  assert.deepEqual([q.wait, q.live, q.you], [undefined, 'Queued', 'You: nothing, it starts by itself'])
  assert.equal(isQueued(run('A1', { queue: undefined })), false)
})

test('queueTask: quotes survive in the task, a refusal is told, other systems get a cron line', async () => {
  const calls = []
  const t = queueTask(async (argv) => { calls.push(argv); return { code: 0, stdout: '', stderr: '' } }, "C:/it's here/ardhan.mjs", 'win32')
  await t.on()
  assert.match(calls[0].at(-1), /-Argument '--headless node "C:\/it''s here\/ardhan\.mjs" queue tick'/)
  assert.match(calls[0].at(-1), /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/)
  assert.equal(await t.isOn(), true)
  await assert.rejects(queueTask(async () => ({ code: 1, stdout: '', stderr: 'Access is denied.\nmore' }), 'x', 'win32').on(), /refused: Access is denied\.$/)
  await assert.rejects(queueTask(null, '/x/ardhan.mjs', 'linux').on(), /\* \* \* \* \* .*ardhan\.mjs queue tick/)
  assert.equal(await queueTask(null, 'x', 'linux').isOn(), false)
})

test('board: a working run can be paused, any unfinished one cancelled; a resume is offered only with an approved spec and on a run a click can take on', () => {
  const alive = { alive: (pid) => pid === 7 }
  const of = (r) => board({ list: () => [r] }, { now: NOW, readers: alive }).runs[0]
  assert.deepEqual([of(live('A1')).can, of(run('A1')).can, of(dead('A1', { queue: undefined })).can, of(live('A1', { kind: 'review' })).can], [['pause', 'cancel'], ['cancel'], ['cancel'], ['cancel']])
  assert.deepEqual(of(run('A1', { stage: 'done' })).can, [])
  const paused = (reason) => run('A1', { queue: undefined, stage: 'paused', paused: { reason, at: 1 } })
  assert.equal(of(paused('user')).why, 'Paused by you')
  const resume = { action: 'resume', run: 'A1' }
  for (const { sha, ...d } of [of(paused('user')).wait.decision, of(dead('A1', { queue: undefined })).wait.decision]) assert.deepEqual([d, /^[0-9a-f]{64}$/.test(sha)], [resume, true])
  assert.equal(decisionOf(run('A1', { queue: undefined, stage: 'blocked', blocked: { reason: 'needs_info' } })).note, true) // the question needs words
  assert.equal(decisionOf(run('A1')), null) // queued: it starts by itself, so a late click must not take it again
  for (const r of [paused('remote_diverged'), { ...paused('user'), approval: null }, { ...paused('user'), kind: 'review' }, live('A1'), run('A1', { stage: 'cancelled' })]) assert.notEqual(decisionOf(r)?.action, 'resume')
})
