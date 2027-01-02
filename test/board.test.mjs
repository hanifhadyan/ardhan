// The run board: recorded run shapes for every stage → the three lists, newest first, no secrets (AC1); the CLI prints
// the same JSON (AC2).
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { bandOf, board, safeActivity } from '../src/board.js'
import { statusView } from '../src/status.js'
import { selfGoal } from '../src/self.js'
import { isApproval, isNamedYes } from '../src/approval.js'
import { main } from '../bin/ardhan.mjs'

const NOW = 1_800_000_000_000
const S = 1000
const MIN = 60 * S
const SECRET = 'SECRET-BODY-xyz'
const step = (key, label, state, ago, took, extra = {}) => ({ key, label, state, startedAt: NOW - ago * S, ...(took === undefined ? {} : { endedAt: NOW - (ago - took) * S }), ...extra })
const agent = (over = {}) => ({ id: 'implementer-x', role: 'implementer', model: 'claude-sonnet-5-5', effort: 'high', status: 'running', startedAt: NOW - 89 * S, ...over })
const run = (id, over = {}) => ({
  id, goal: `goal of ${id}\n${SECRET} goal body`, repo: '/home/u/Project/shop', stage: 'implement', createdAt: NOW - 3600 * S, execStartedAt: NOW - 600 * S,
  steps: [], agents: [], notes: [{ at: NOW, text: `${SECRET} note` }], history: [], usage: { input: 41_000, output: 500, cacheRead: 40_000 }, spec: { title: `Title ${id}`, text: `## Goal\n${SECRET} spec text`, sha256: 'a'.repeat(64) },
  prompt: `${SECRET} prompt`, ...over,
})
function storeWith(runs) {
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-board-')))
  for (const r of runs) {
    const updatedAt = r.updatedAt ?? NOW - S
    writeFileSync(store.path(r.id), JSON.stringify({ ...store.save(r), updatedAt })) // save() stamps the clock: put it back
  }
  return store
}

test('an empty store: three empty lists and the clock', () => {
  assert.deepEqual(board(new Store(mkdtempSync(join(tmpdir(), 'ardhan-board-'))), { now: NOW }), { at: NOW, needsYou: [], running: [], recent: [], runs: [], plans: [{ name: 'Claude Max', provider: 'claude', new: 0, runs: 0, models: [] }, { name: 'ChatGPT Plus', provider: 'codex', new: 0, runs: 0, models: [] }] })
})

test('needsYou: approve, ready, ship, blocked and paused runs, each with its You: line and why', () => {
  const store = storeWith([
    run('A-1', { stage: 'approve', execStartedAt: undefined, createdAt: NOW - 50 * S, stageAt: NOW - 40 * S }),
    run('A-2', { stage: 'ready', ready: { head: 'h', at: NOW - 5 * S }, mr: { url: 'https://example.test/mr/2' }, ticket: { kind: 'github', ref: '#12', url: 'https://example.test/12' } }),
    run('A-3', { stage: 'ship', stageAt: NOW - 4 * S, execStartedAt: NOW - 700 * S }),
    run('A-4', { stage: 'blocked', blocked: { reason: 'no_change', detail: `${SECRET} agent output` }, execStartedAt: NOW - 800 * S }),
    run('A-5', { stage: 'paused', paused: { reason: 'usage_limit', provider: 'claude', resetAt: NOW + 30 * MIN, at: NOW - 3 * S }, execStartedAt: NOW - 900 * S }),
    run('A-6', { stage: 'paused', paused: { reason: 'remote_diverged', detail: `${SECRET} detail`, at: NOW - 2 * S }, worktree: { path: '/wt/x' }, execStartedAt: NOW - 1000 * S }),
  ])
  const b = board(store, { now: NOW, limit: 10 })
  assert.deepEqual(b.running, [])
  assert.deepEqual(b.recent, [])
  assert.deepEqual(b.needsYou.map((r) => r.id), ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6']) // newest start first
  const by = Object.fromEntries(b.needsYou.map((r) => [r.id, r]))
  assert.equal(by['A-1'].you, 'You: approve the spec')
  assert.equal(by['A-1'].why, 'Spec ready for your yes')
  assert.equal(by['A-1'].at, NOW - 40 * S)
  assert.equal(by['A-2'].you, 'You: approve marking the MR ready')
  assert.equal(by['A-2'].at, NOW - 5 * S)
  assert.equal(by['A-3'].you, 'You: approve marking the MR ready')
  assert.equal(by['A-3'].why, 'Ship preview ready')
  assert.equal(by['A-4'].you, 'You: decide on the block')
  assert.equal(by['A-4'].why, 'Blocked: no_change')
  assert.equal(by['A-5'].you, 'You: resume after ' + new Date(NOW + 30 * MIN).toTimeString().slice(0, 5))
  assert.equal(by['A-5'].why, 'claude usage limit')
  assert.equal(by['A-5'].resetAt, NOW + 30 * MIN)
  assert.equal(by['A-6'].you, 'You: merge or rebase in /wt/x, then /ardhan resume')
  assert.equal(by['A-6'].why, 'Remote branch changed')
})

test('every entry has the base fields: repo is the folder name, mr and ticket only when set', () => {
  const store = storeWith([
    run('A-1', { stage: 'ready', ready: { at: NOW - S }, mr: { url: 'https://example.test/mr/2' }, ticket: { ref: '#12' } }),
    run('A-2', { stage: 'approve' }),
    run('A-3', { stage: 'implement', steps: [step('implement', 'Implement', 'running', 30)], agents: [agent()] }),
    run('A-4', { stage: 'done', mr: { url: 'https://example.test/mr/4' } }),
  ])
  const b = board(store, { now: NOW })
  for (const e of [...b.needsYou, ...b.running, ...b.recent]) {
    assert.equal(e.repo, 'shop')
    assert.equal(typeof e.title, 'string')
    assert.equal(typeof e.stage, 'string')
    assert.equal(typeof e.startedAt, 'number')
    assert.equal(typeof e.updatedAt, 'number')
  }
  const ready = b.needsYou.find((e) => e.id === 'A-1')
  assert.equal(ready.mr, 'https://example.test/mr/2')
  assert.equal(ready.ticket, '#12')
  assert.equal(ready.title, 'Title A-1')
  assert.ok(!('mr' in b.needsYou.find((e) => e.id === 'A-2')))
  assert.ok(!('ticket' in b.running[0]))
})

test('running: a solo run has the NOW line, step N of M, time left and no tasks', () => {
  const store = storeWith([
    run('A-1', { steps: [step('worktree', 'Worktree + deps', 'done', 120, 5), step('implement', 'Implement', 'running', 90)], agents: [agent({ activity: 'Edit src/engine.js' })], execStartedAt: NOW - 120 * S }),
  ])
  const [r] = board(store, { now: NOW }).running
  assert.equal(r.now, 'Implement · Sonnet 5.5 · high · 1m30s · Edit src/engine.js')
  assert.equal(r.step, 'step 2 of 5')
  assert.equal(r.spent, '2m00s')
  assert.equal(r.left, 'time left unknown')
  assert.deepEqual(r.tasks, [])
  assert.equal(r.stage, 'implement')
  assert.equal(r.startedAt, NOW - 120 * S)
})

test('running: checks, review, repair and plan stages count as live; a repair shows in the step text', () => {
  const store = storeWith([
    run('A-1', { stage: 'plan', execStartedAt: undefined, createdAt: NOW - 10 * S, stageAt: NOW - 10 * S }),
    run('A-2', { stage: 'checks', execStartedAt: NOW - 100 * S, stageAt: NOW - 3 * S, steps: [step('check:unit', 'unit', 'running', 3)] }),
    run('A-3', { stage: 'review', execStartedAt: NOW - 200 * S, steps: [step('review', 'Review', 'running', 20)], agents: [agent({ id: 'reviewer-x', role: 'reviewer', startedAt: NOW - 19 * S })] }),
    run('A-4', { stage: 'repair', execStartedAt: NOW - 300 * S, round: 2, history: [{ round: 1 }], steps: [step('repair', 'Repair round 2', 'running', 20)], agents: [agent({ id: 'repairer-x', role: 'repairer', startedAt: NOW - 19 * S })], ladder: { rung: 'debug' } }),
  ])
  const b = board(store, { now: NOW })
  assert.deepEqual(b.running.map((r) => r.id), ['A-1', 'A-2', 'A-3', 'A-4']) // newest start first
  const by = Object.fromEntries(b.running.map((r) => [r.id, r]))
  assert.equal(by['A-1'].now, 'Planning · 10s')
  assert.equal(by['A-2'].now, 'unit · 3s · running')
  assert.match(by['A-3'].now, /^Review · Sonnet 5\.5 · high · 20s$/)
  assert.match(by['A-4'].step, /^step 1 of \d+ \(\+1 repair\)$/)
})

test('running: a team run lists its tasks with id, state and title', () => {
  const store = storeWith([
    run('A-1', {
      steps: [step('implement', 'Implement', 'running', 30, undefined, { task: 'T2' })],
      tasks: [{ id: 'T1', title: 'Board read model', state: 'merged' }, { id: 'T2', title: 'Local page', state: 'running', stage: 'implement', agents: ['implementer-x'] }, { id: 'T3', title: 'Dashboard' }],
      agents: [agent({ task: 'T2', startedAt: NOW - 29 * S })],
    }),
  ])
  const [r] = board(store, { now: NOW }).running
  assert.deepEqual(r.tasks, [
    { id: 'T1', state: 'merged', title: 'Board read model' },
    { id: 'T2', state: 'running', title: 'Local page' },
    { id: 'T3', state: 'pending', title: 'Dashboard' },
  ])
  assert.match(r.now, /^T2 Implement · Sonnet 5\.5 · high/)
})

test('time left comes from finished runs', () => {
  const fin = (id, impl) => run(id, { stage: 'done', steps: [step('implement', 'Implement', 'done', 0, impl * 60), step('check:unit', 'unit', 'done', 0, 60), step('review', 'Review', 'done', 0, 120)] })
  const store = storeWith([
    fin('A-H1', 3), fin('A-H2', 5),
    run('A-1', { steps: [step('implement', 'Implement', 'running', 90)], agents: [agent()], execStartedAt: NOW - 120 * S }),
  ])
  assert.equal(board(store, { now: NOW }).running[0].left, '~3–9m left')
})

test('recent: done and stopped runs with outcome, time spent, tokens and MR; the last 5 only', () => {
  const finished = Array.from({ length: 6 }, (_, i) => run(`A-${i + 1}`, { stage: i === 1 ? 'cancelled' : 'done', execStartedAt: NOW - (100 - i) * MIN, ready: { at: NOW - (100 - i) * MIN + 18 * MIN }, updatedAt: NOW - (100 - i) * MIN + 18 * MIN, mr: { url: `https://example.test/mr/${i + 1}` } }))
  const b = board(storeWith(finished), { now: NOW })
  assert.deepEqual(b.recent.map((r) => r.id), ['A-6', 'A-5', 'A-4', 'A-3', 'A-2']) // newest first, A-1 cut
  assert.equal(b.recent[0].outcome, 'done')
  assert.equal(b.recent[4].outcome, 'stopped')
  assert.equal(b.recent[0].spentMs, 18 * MIN)
  assert.equal(b.recent[0].tokens, 1500) // new: input - cacheRead + output
  assert.equal(b.recent[0].cached, 40_000)
  assert.equal(b.recent[0].mr, 'https://example.test/mr/6')
  assert.deepEqual([b.needsYou.length, b.running.length], [0, 0])
  assert.equal(board(storeWith(finished), { now: NOW, limit: 2 }).recent.length, 2)
})

test('an old run that waits on you stays on the board behind 200+ newer finished runs', () => {
  const newer = Array.from({ length: 201 }, (_, i) => run(`A-F${i}`, { stage: 'done', createdAt: NOW - (1000 - i) * S, execStartedAt: undefined }))
  const old = run('A-OLD', { stage: 'blocked', blocked: { reason: 'no_change' }, createdAt: NOW - 90_000 * S })
  const b = board(storeWith([old, ...newer]), { now: NOW })
  assert.deepEqual(b.needsYou.map((r) => r.id), ['A-OLD'])
  assert.equal(b.recent.length, 5)
})

test('recent is the last 5 to finish, whatever order they started in', () => {
  // started: A-F1 oldest … A-F7 newest; finished: A-F1 (long run) last of all, then a scrambled order for the rest
  const finishedAt = { 'A-F1': NOW - 1 * S, 'A-F2': NOW - 60 * S, 'A-F3': NOW - 50 * S, 'A-F4': NOW - 40 * S, 'A-F5': NOW - 30 * S, 'A-F6': NOW - 20 * S, 'A-F7': NOW - 70 * S }
  const runs = Object.entries(finishedAt).map(([id, at], i) => run(id, { stage: 'done', createdAt: NOW - (1000 - i) * S, execStartedAt: NOW - (1000 - i) * S, updatedAt: at }))
  assert.deepEqual(board(storeWith(runs), { now: NOW }).recent.map((r) => r.id), ['A-F1', 'A-F6', 'A-F5', 'A-F4', 'A-F3'])
})

test('a credential in a command never reaches the board; file tools keep their path', () => {
  const bearer = 'Bearer sk-live-DEADBEEF'
  const store = storeWith([
    run('A-1', { steps: [step('implement', 'Implement', 'running', 90)], agents: [agent({ activity: `Bash curl -H "Authorization: ${bearer}" https://x.test` })] }),
    run('A-2', { steps: [step('implement', 'Implement', 'running', 90)], agents: [agent({ activity: 'Grep password=hunter2' })], createdAt: NOW - 10 * S, execStartedAt: NOW - 10 * S }),
    run('A-3', { steps: [step('implement', 'Implement', 'running', 90)], agents: [agent({ activity: 'Edit src/engine.js' })], createdAt: NOW - 5 * S, execStartedAt: NOW - 5 * S }),
  ])
  const b = board(store, { now: NOW })
  const text = JSON.stringify(b)
  assert.ok(!text.includes('DEADBEEF') && !text.includes('hunter2') && !text.includes('Authorization'), text)
  const by = Object.fromEntries(b.running.map((r) => [r.id, r.now]))
  assert.match(by['A-1'], /· Bash$/) // the tool name, as before this board had Now rows
  assert.match(by['A-3'], /· Edit src\/engine\.js$/)
})

test('a run that never started has no time spent', () => {
  const [r] = board(storeWith([run('A-1', { stage: 'cancelled', execStartedAt: undefined })]), { now: NOW }).recent
  assert.equal(r.spentMs, null)
  assert.equal(r.startedAt, NOW - 3600 * S) // createdAt
})

test('no prompt, spec text, goal body, agent output or note leaves the board', () => {
  const store = storeWith([
    run('A-1', { stage: 'blocked', blocked: { reason: 'no_change', detail: `${SECRET} agent output` } }),
    run('A-2', { steps: [step('implement', 'Implement', 'running', 30)], agents: [agent({ output: `${SECRET} output` })] }),
    run('A-3', { stage: 'done' }),
  ])
  const { runs, ...lists } = board(store, { now: NOW })
  const text = JSON.stringify(lists)
  assert.ok(!text.includes(SECRET), text)
  for (const s of ['goal body', 'note', 'spec text', 'prompt', 'agent output' /* of a running agent: `output` */]) assert.ok(!JSON.stringify(runs.filter((r) => r.id !== 'A-1')).includes(`${SECRET} ${s}`), s)
  assert.match(runs.find((r) => r.id === 'A-1').wait.detail, /agent output/) // the local page says why a run is blocked
  assert.ok(!text.includes('prompt'))
})

test('ardhan board --json prints board(store) as JSON (AC2)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ardhan-boardcli-'))
  process.env.ARDHAN_HOME = home
  const store = new Store(home)
  store.save(run('A-1', { stage: 'approve', execStartedAt: undefined }))
  const lines = []
  const code = await main(['board', '--json'], (s) => lines.push(s))
  assert.equal(code, 0)
  assert.equal(lines.length, 1)
  const out = JSON.parse(lines[0])
  assert.deepEqual(Object.keys(out), ['at', 'needsYou', 'running', 'recent']) // runs[] (planner questions, MR body) and plans[] are for the loopback page only: the Hermes dashboard forwards this JSON whole
  assert.deepEqual(out.needsYou.map((r) => [r.id, r.you]), [['A-1', 'You: approve the spec']])
  const { runs, plans, ...shared } = JSON.parse(JSON.stringify(board(store)))
  assert.equal(runs.length, 1)
  assert.deepEqual({ ...out, at: 0 }, { ...shared, at: 0 })
})

test('a review run: kind, MR link, verdict and counts on the board; its You: line is to read the draft; no finding text', () => {
  const review = { verdict: 'request_changes', counts: { B: 1, H: 2, M: 3, L: 0, Q: 0 }, round: 1, sha256: 'b'.repeat(64) }
  const store = storeWith([
    run('A-1', { kind: 'review', goal: 'Review !20: PROJ-1 add login', spec: undefined, stage: 'ready', ready: { head: 'h', at: NOW - 5 * S }, mr: { url: 'https://example.test/mr/20', forge: 'gitlab', iid: 20 }, review }),
    run('A-2', { kind: 'review', goal: 'Review !21', spec: undefined, stage: 'review', mr: { url: 'https://example.test/mr/21' }, steps: [step('read', 'Read MR, notes, ticket, pairs', 'running', 10)] }),
    run('A-3', { kind: 'review', goal: 'Review !22', spec: undefined, stage: 'done', mr: { url: 'https://example.test/mr/22' }, review: { ...review, posted: { at: NOW } } }),
  ])
  const b = board(store, { now: NOW })
  const [ready] = b.needsYou
  assert.deepEqual([ready.id, ready.title, ready.kind, ready.mr, ready.verdict, ready.counts], ['A-1', 'Review !20: PROJ-1 add login', 'review', 'https://example.test/mr/20', 'request_changes', review.counts])
  assert.equal(ready.why, 'Review draft ready: request_changes')
  assert.equal(ready.you, 'You: read the draft (ardhan review-preview A-1), then say yes to post it')
  assert.deepEqual([b.running[0].id, b.running[0].kind, b.running[0].mr], ['A-2', 'review', 'https://example.test/mr/21'])
  assert.deepEqual([b.recent[0].id, b.recent[0].outcome, b.recent[0].kind], ['A-3', 'done', 'review'])
  const lines = statusView(store.get('A-1'), { now: NOW })
  assert.equal(lines[0], '✅ REVIEW READY · request_changes · B 1 H 2 M 3')
  assert.ok(lines.includes('MR: https://example.test/mr/20'))
  assert.match(statusView(store.get('A-2'), { now: NOW })[1], / · time left unknown$/) // no estimate from the medians of implement runs
  assert.ok(!JSON.stringify(b).includes(SECRET))
  assert.equal(board(storeWith([run('A-9', { stage: 'implement', steps: [step('implement', 'Implement', 'running', 30)], agents: [agent()] })]), { now: NOW }).running[0].kind, undefined) // other runs are unchanged
})

test('a paused run on a rewound adopted branch tells the human to drop the commits or push them', () => {
  const store = storeWith([run('A-7', { stage: 'paused', paused: { reason: 'remote_diverged', rewound: true, detail: 'origin/x was rewound', at: NOW - 2 * S }, worktree: { path: '/wt/x' } })])
  const b = board(store, { now: NOW, limit: 10 })
  assert.equal(b.needsYou[0].you, 'You: drop the commits locally in /wt/x or push them yourself, then /ardhan resume')
})

// ---------------------------------------------------------------- runs[]: the flow board's list (AC1, AC2)

const REPO = '/home/u/Project/booking-app'
const PREVIEW = { head: 'h'.repeat(40), id: 'p'.repeat(32), branch: 'b', title: 'PROJ-112: remove demo routes', body: '## Summary\n| a | b |\n|---|---|\n| 1 | 2 |', commits: 'abc1234 one\ndef5678 two', stat: ' a.js | 2 +-\n 1 file changed', remote: 'https://token@example.test/x.git', mrUrl: 'https://git.example.test/m/a/-/merge_requests/67', reviewer: 'sam', reviewerFrom: 'config', proof: '![shot](/uploads/abc/shot.png)' }
const shipRun = (id, over = {}) => run(id, { repo: REPO, stage: 'ready', ready: { head: PREVIEW.head, at: NOW - 5 * S }, spec: { title: 'PROJ-112 + PROJ-50 (web): remove demo routes', text: 't', sha256: 'a'.repeat(64) }, mr: { url: PREVIEW.mrUrl, forge: 'gitlab' }, shipPreview: PREVIEW, shipPreparedAt: NOW - 4 * S, ...over })
const reviewRun = (id, iid, over = {}) => run(id, { repo: REPO, kind: 'review', spec: undefined, goal: `Review !${iid}`, stage: 'ready', ready: { head: 'h', at: NOW - 5 * S }, mr: { url: `https://git.example.test/m/a/-/merge_requests/${iid}`, forge: 'gitlab', iid }, reviewOf: { iid, ref: `!${iid}`, forge: 'gitlab' }, review: { verdict: 'request_changes', counts: { B: 0, H: 1, M: 2, L: 0, Q: 0 }, round: 1, sha256: 'c'.repeat(64) }, reviewPreparedAt: NOW - 4 * S, ...over })
const byId = (b) => Object.fromEntries(b.runs.map((r) => [r.id, r]))
const YES = /^Ardhan, yes /
const C = 'c'.repeat(64) // the sha256 reviewRun records for its draft
const draftOf = (markdown = '# draft', sha256 = C) => () => ({ markdown, sha256 })

test('the five waiting shapes: each says answer or yes and carries its copy message', () => {
  const store = storeWith([
    shipRun('A-proj-112'), // prepared, reviewer: the one-message yes
    shipRun('A-old-ship', { shipPreparedAt: undefined, stage: 'ship' }), // a run that waited before the engine prepared previews: no backfill
    reviewRun('A-booking-app-review-64', 64), // prepared draft
    run('A-blocked', { repo: REPO, stage: 'blocked', blocked: { reason: 'repair_limit', detail: `${SECRET} agent output` }, createdAt: NOW - 20 * S }),
    run('A-asks', { repo: REPO, stage: 'approve', questions: ['Which tenant owns the report?', 'Keep the old route?'], approval: null, createdAt: NOW - 10 * S }),
  ])
  const by = byId(board(store, { now: NOW, readers: { draft: draftOf('# Review of !64') } }))
  assert.deepEqual([by['A-proj-112'].column, by['A-proj-112'].wait.kind, by['A-proj-112'].wait.message], ['approve', 'yes', 'Ardhan, yes ship PROJ-112 (A-proj-112, MR !67).'])
  assert.equal(by['A-old-ship'].wait.kind, 'yes')
  assert.equal(by['A-old-ship'].wait.message, 'Ardhan, show me the preview of PROJ-112 (A-old-ship, MR !67).') // no PreparedAt: show it first
  assert.deepEqual([by['A-booking-app-review-64'].column, by['A-booking-app-review-64'].wait.message], ['approve', 'Ardhan, yes post the review of !64 (A-booking-app-review-64).'])
  assert.deepEqual([by['A-blocked'].column, by['A-blocked'].wait.kind, by['A-blocked'].wait.ask], ['answer', 'answer', 'Blocked: the repairs did not fix it'])
  assert.equal(by['A-blocked'].wait.message, 'Ardhan, my decision for Work (A-blocked):\n') // no trailing number in the id: plain Work
  const a = by['A-asks'].wait
  assert.deepEqual([by['A-asks'].column, a.kind, a.ask, a.questions], ['answer', 'answer', 'Answer 2 questions', ['Which tenant owns the report?', 'Keep the old route?']])
  assert.equal(a.message, 'Ardhan, my answers for Work (A-asks):\n1. \n2. ')
  assert.ok(!JSON.stringify({ ...by['A-blocked'], wait: { ...by['A-blocked'].wait, detail: '' } }).includes(SECRET)) // the detail of a block is shown, nothing else
})

test('a spec with no questions offers to show it; a paused run offers to resume; a resolve run has no one-message yes', () => {
  const store = storeWith([
    run('A-spec', { repo: REPO, stage: 'approve', questions: [], createdAt: NOW - 30 * S }),
    run('A-paused', { repo: REPO, stage: 'paused', paused: { reason: 'usage_limit', provider: 'claude', at: NOW - S }, createdAt: NOW - 20 * S }),
    run('A-res', { repo: REPO, kind: 'resolve', stage: 'ready', createdAt: NOW - 10 * S, ready: { at: NOW - S }, mr: { url: 'https://git.example.test/m/a/-/merge_requests/9', forge: 'gitlab' }, spec: undefined, goal: 'Resolve !9' }),
  ])
  const by = byId(board(store, { now: NOW }))
  assert.equal(by['A-spec'].wait.message, 'Ardhan, show me the spec of Work (A-spec).')
  assert.deepEqual([by['A-spec'].column, by['A-spec'].wait.kind, by['A-spec'].wait.questions], ['approve', 'yes', []])
  assert.equal(by['A-paused'].wait.message, 'Ardhan, resume Work (A-paused).')
  assert.equal(by['A-res'].wait.message, 'Ardhan, show me the merge of Work (A-res, MR !9).')
})

test('a yes needs the preview prepared and somebody to review; the draft prepared for a review', () => {
  const noWho = { ...PREVIEW, reviewer: undefined }
  const store = storeWith([
    shipRun('A-1', { shipPreview: noWho }),
    shipRun('A-2', { shipPreview: { ...noWho, noReviewer: true } }),
    shipRun('A-3', { shipPreview: undefined, shipPreparedAt: undefined }),
    reviewRun('A-review-1', 1, { reviewPreparedAt: undefined }),
    shipRun('A-local', { shipPreview: { ...PREVIEW, proof: '![x](\n/tmp/shot.png\n)' } }), // ship refuses a proof that names a local path
    reviewRun('A-review-2', 2),
    reviewRun('A-review-3', 3),
  ])
  const by = byId(board(store, { now: NOW, readers: { draft: (id) => (id === 'A-review-2' ? undefined : id === 'A-review-3' ? { markdown: '# changed', sha256: 'e'.repeat(64) } : { markdown: '# d', sha256: C }) } }))
  assert.match(by['A-1'].wait.message, /^Ardhan, show me the preview of /) // no reviewer
  assert.match(by['A-1'].preview.noReviewerWarning, /no reviewer|none found/i)
  assert.match(by['A-2'].wait.message, YES) // --no-reviewer is a decision
  assert.equal(by['A-2'].preview.noReviewerWarning, null)
  assert.match(by['A-3'].wait.message, /^Ardhan, show me the preview of /)
  assert.equal(by['A-3'].preview, undefined)
  assert.equal(by['A-review-1'].wait.message, 'Ardhan, show me the review draft of !1 (A-review-1).')
  assert.equal(by['A-local'].wait.message, 'Ardhan, show me the preview of PROJ-112 (A-local, MR !67).') // a yes ship could not finish
  assert.match(by['A-local'].preview.localPathWarning, /\/tmp\/shot\.png/)
  assert.equal(by['A-review-2'].wait.message, 'Ardhan, show me the review draft of !2 (A-review-2).') // the draft cannot be read: no yes to post it
  assert.equal(by['A-review-3'].wait.message, 'Ardhan, show me the review draft of !3 (A-review-3).') // not the draft the run recorded
  assert.equal(by['A-review-3'].draft, undefined)
  assert.equal(byId(board(store, { now: NOW }))['A-review-1'].draft, undefined, 'no reader: no draft')
  assert.match(byId(board(storeWith([reviewRun('A-review-9', 9)]), { now: NOW }))['A-review-9'].wait.message, /^Ardhan, show me the review draft/) // board --json style: nothing read, no yes
})

test('a partial post of some findings has no post button: the message posts the rest of that choice; a whole-draft retry keeps it', () => {
  const rendered = { threads: [{ id: 'H1' }, { id: 'M1' }, { id: 'M2' }] }
  const posted = { H1: { inline: true } }
  const store = storeWith([
    reviewRun('A-review-1', 1, { postSelection: ['H1', 'M2'], posted }),
    reviewRun('A-review-2', 2, { postSelection: ['H1', 'M1', 'M2'], posted }),
    reviewRun('A-review-3', 3, { postSelection: ['H1'], posted: undefined }), // nothing went up: any choice is still open
  ])
  const by = byId(board(store, { now: NOW, readers: { draft: () => ({ markdown: '# d', sha256: C, rendered }) } }))
  assert.equal(by['A-review-1'].wait.decision, undefined)
  assert.equal(by['A-review-1'].wait.message, 'Ardhan, yes post the review of !1 (A-review-1), only H1,M2.')
  assert.equal(isNamedYes(by['A-review-1'].wait.message, 'A-review-1', { post: true }), true)
  assert.match(by['A-review-1'].wait.does, /posted with --only H1,M2/)
  assert.deepEqual(['A-review-2', 'A-review-3'].map((id) => by[id].wait.decision?.action), ['post', 'post'])
})

test('every yes message is an approval once the id is out; no show-me message is one; a ticket key that would turn it into a no falls back', () => {
  const store = storeWith([
    shipRun('A-no-wait-first', { ticket: { ref: 'PROJ-1' } }), // `no`, `wait` and `first` inside an id are not words
    shipRun('A-ship-ok', { ticket: { ref: 'NO-1' } }), // `NO` in the name is a word to isApproval: the board offers the show-me message
    shipRun('A-ship-12', { ticket: { ref: 'SHIP-12' }, shipPreview: { ...PREVIEW, reviewer: undefined } }), // no reviewer: the show-me message names SHIP-12
    reviewRun('A-review-65', 65),
    shipRun('A-nope', { shipPreparedAt: undefined }),
    run('A-spec', { stage: 'approve', ticket: { ref: 'SHIP-3' } }),
    run('A-paused', { stage: 'paused', paused: { reason: 'usage_limit', provider: 'claude', at: NOW }, ticket: { ref: 'OK-3' } }),
    run('A-blocked', { stage: 'blocked', blocked: { reason: 'x' }, ticket: { ref: 'GO-3' } }),
  ])
  const runs = board(store, { now: NOW, readers: { draft: draftOf() } }).runs
  const yes = runs.filter((r) => YES.test(r.wait.message))
  assert.deepEqual(yes.map((r) => r.id).sort(), ['A-no-wait-first', 'A-review-65'])
  for (const r of yes) {
    assert.equal(isApproval(r.wait.message.replace(new RegExp(`(?<![\\w-])${r.id}(?![\\w-])`), '')), true, r.wait.message)
    assert.equal(isNamedYes(r.wait.message, r.id), true, r.wait.message)
  }
  assert.match(byId({ runs })['A-ship-12'].wait.message, /^Ardhan, show me the preview of SHIP-12/)
  // no other message of the board (a show-me, a resume, an answer) is a yes for the hook, whatever letters a ticket key has
  for (const r of runs.filter((x) => !YES.test(x.wait.message))) assert.equal(isNamedYes(r.wait.message, r.id), false, r.wait.message)
})

test('runs[]: every unfinished run, the 10 newest done, each in one column; cancelled ones are not shown', () => {
  const mk = (id, stage, over = {}) => run(id, { repo: REPO, stage, ...over })
  const done = Array.from({ length: 12 }, (_, i) => mk(`A-d${i}`, 'done', { updatedAt: NOW - (100 - i) * S }))
  const store = storeWith([
    mk('A-plan', 'plan'), mk('A-impl', 'implement'), mk('A-checks', 'checks'), mk('A-repair', 'repair'), mk('A-review', 'review'),
    mk('A-ready', 'ready', { ready: { at: NOW } }), mk('A-ship', 'ship'), mk('A-paused', 'paused', { paused: { reason: 'usage_limit', at: NOW } }),
    mk('A-blocked', 'blocked', { blocked: { reason: 'x' } }), mk('A-appr', 'approve'), mk('A-ask', 'approve', { questions: ['q?'] }),
    mk('A-cancel', 'cancelled'), ...done,
  ])
  const b = board(store, { now: NOW }) // limit 5 shortens the three lists, not runs[]
  const col = Object.fromEntries(b.runs.map((r) => [r.id, r.column]))
  assert.deepEqual(col, { 'A-plan': 'plan', 'A-impl': 'build', 'A-checks': 'build', 'A-repair': 'build', 'A-review': 'review', 'A-ready': 'approve', 'A-ship': 'approve', 'A-paused': 'approve', 'A-blocked': 'answer', 'A-appr': 'approve', 'A-ask': 'answer', ...Object.fromEntries(done.slice(2).map((r) => [r.id, 'done'])) })
  assert.equal(b.runs.length, new Set(b.runs.map((r) => r.id)).size)
  assert.ok(!('A-cancel' in col) && !('A-d0' in col) && !('A-d1' in col)) // the 2 oldest done are cut
  assert.deepEqual([b.needsYou.length, b.running.length, b.recent.length], [5, 5, 5]) // the three lists are as before
})

test('name, project, MR number and follow-up flag', () => {
  const store = storeWith([
    run('A-t', { repo: '/x/booking-app', ticket: { ref: '#12' }, mr: { url: 'https://github.com/o/r/pull/12', forge: 'github' }, continues: 'A-t0', createdAt: NOW - 50 * S }),
    run('A-k', { repo: '/x/booking-app', spec: { title: 'Fix PROJ-77 login', text: 't', sha256: 'a' }, createdAt: NOW - 40 * S }),
    run('A-w', { repo: '/x/shop_api', createdAt: NOW - 30 * S }),
  ])
  const by = byId(board(store, { now: NOW }))
  assert.deepEqual([by['A-t'].name, by['A-t'].project, by['A-t'].ref, by['A-t'].followUp], ['#12', 'Booking App', '#12', true])
  assert.deepEqual([by['A-k'].name, by['A-k'].ref, by['A-k'].followUp], ['PROJ-77', null, false])
  assert.deepEqual([by['A-w'].name, by['A-w'].project], ['Work', 'Shop Api']) // no number in the id
})

test('Work <n> takes n from the trailing number of the run id, not from a count of runs', () => {
  const ids = ['A-agent-ardhan-47', 'A-proj-112-4', 'A-20261118-1505-4870', 'A-shop']
  const by = byId(board(storeWith(ids.map((id, i) => run(id, { repo: '/x/agent-ardhan', createdAt: NOW - (10 - i) * S }))), { now: NOW }))
  assert.deepEqual(ids.map((id) => by[id].name), ['Work 47', 'Work 112', 'Work', 'Work'])
})

test('title before there is a spec: the goal\'s first line, cut with an ellipsis; a self-fix run names its issue, not the fixed opening', () => {
  const issue = 'Rescope follow-up rounds to the changed files'
  const store = storeWith([
    run('A-s', { stage: 'plan', spec: null, self: { issue: 'x1' }, goal: selfGoal({ hits: 2, runs: ['A-1', 'A-2'], text: issue }, /zebracorp/i) }),
    run('A-l', { stage: 'plan', spec: null, goal: `${'word '.repeat(30)}\n${SECRET}` }),
    run('A-g', { stage: 'plan', spec: null }),
  ])
  const b = board(store, { now: NOW })
  const by = byId(b)
  assert.equal(by['A-s'].title, issue)
  assert.equal(by['A-l'].title, `${'word '.repeat(30).slice(0, 69)}…`)
  assert.equal(by['A-g'].title, 'goal of A-g')
  for (const r of b.running) assert.match(r.step, /^step \d+ of \d+$/) // running[] cuts the title off the status line: both must be the same text
})

test('rounds: lane chips from the history item prefixes, matched on round; steps by round, not by place', () => {
  const st = (key, round, state, over = {}) => ({ key, label: key, round, state, startedAt: NOW - 100 * S, endedAt: NOW - 90 * S, ...over })
  const r = run('A-r', {
    repo: REPO, stage: 'ready', ready: { at: NOW }, round: 2, criteria: [{ id: 'AC1' }, { id: 'AC2' }, { id: 'AC3' }],
    // a round 2 step sits at index 0 and a round 1 step after it
    steps: [st('review', 2, 'done'), st('review', 1, 'done'), st('cross-check', 1, 'done'), st('review-ui', 1, 'done'), st('repair', 2, 'done'), st('cross-check', 2, 'running')],
    history: [{ round: 1, items: ['cross:src/a.js:profile can clip', 'ac:AC2', 'ui:src/b.vue:x', 'test:AC3:1'] }, { round: 2, items: [] }],
  })
  const [r1, r2] = byId(board(storeWith([r]), { now: NOW }))['A-r'].timeline.filter((c) => c.round)
  assert.deepEqual(r1.chips.map((c) => [c.lane, c.state, c.open, c.repaired]), [['code', 'pass', 0, undefined], ['cross', 'fail', 1, true], ['ui', 'fail', 1, true]])
  assert.deepEqual(r1.criteria, { total: 3, met: 1, open: ['AC2', 'AC3'] }) // AC3 failed its real test: not met, though the reviewer passed it
  assert.deepEqual(r2.chips.map((c) => [c.lane, c.state, c.open]), [['code', 'pass', 0], ['cross', 'fail', 0]]) // the run is ready: a cross-check still "running" was cut off
  assert.deepEqual(r2.criteria, { total: 3, met: 3, open: [] })
  assert.equal(byId(board(storeWith([r]), { now: NOW }))['A-r'].repairs, 1)
})

test('review-65 and review-65-2 each get their own draft and their own id in the message; the second is a follow-up', () => {
  const asked = []
  const store = storeWith([
    reviewRun('A-booking-app-review-65', 65, { createdAt: NOW - 900 * S }),
    reviewRun('A-booking-app-review-65-2', 65, { createdAt: NOW - 100 * S, review: { verdict: 'approve', counts: { B: 0, H: 0, M: 0, L: 0, Q: 0 }, round: 2, sha256: 'd'.repeat(64) } }),
  ])
  const draft = (id) => { asked.push(id); return { markdown: `draft of ${id}`, sha256: id.endsWith('-2') ? 'd'.repeat(64) : C } }
  const by = byId(board(store, { now: NOW, readers: { draft } }))
  const [a, b] = [by['A-booking-app-review-65'], by['A-booking-app-review-65-2']]
  assert.deepEqual([a.draft.markdown, b.draft.markdown], ['draft of A-booking-app-review-65', 'draft of A-booking-app-review-65-2'])
  assert.deepEqual([a.draft.verdict, b.draft.verdict], ['request_changes', 'approve'])
  assert.deepEqual(b.draft.counts, { B: 0, H: 0, M: 0, L: 0, Q: 0 })
  assert.deepEqual([a.followUp, b.followUp], [false, true])
  assert.equal(a.wait.message, 'Ardhan, yes post the review of !65 (A-booking-app-review-65).')
  assert.equal(b.wait.message, 'Ardhan, yes post the review of !65 (A-booking-app-review-65-2).')
  assert.deepEqual(asked.sort(), ['A-booking-app-review-65', 'A-booking-app-review-65-2'])
})

test('the ship preview of a waiting run: title, body, commits, stat, reviewer, MR, proof counts, proof page, prepared; never the push URL', () => {
  const store = storeWith([shipRun('A-proj-112', { tester: { head: PREVIEW.head, cases: {} }, proofCounts: { head: PREVIEW.head, pass: 6, fail: 0, 'not-run': 0 } })])
  const exists = (id, rel) => id === 'A-proj-112' && rel === 'index.html'
  const r = byId(board(store, { now: NOW, readers: { exists } }))['A-proj-112']
  assert.deepEqual(r.preview, {
    title: PREVIEW.title, body: PREVIEW.body, commits: PREVIEW.commits, stat: PREVIEW.stat, reviewer: 'sam', noReviewer: false, mr: PREVIEW.mrUrl,
    proofCounts: { pass: 6, fail: 0, 'not-run': 0 }, proofPage: '/proof/A-proj-112/index.html', prepared: true, localPathWarning: null, noReviewerWarning: null,
  })
  assert.ok(!JSON.stringify(r).includes('token@'))
  assert.equal(byId(board(store, { now: NOW }))['A-proj-112'].preview.proofPage, null) // no reader: nothing is read, no page
  const local = byId(board(storeWith([shipRun('A-l', { shipPreview: { ...PREVIEW, proof: '![x](/tmp/shot.png)' } })]), { now: NOW }))['A-l']
  assert.match(local.preview.localPathWarning, /local paths: \/tmp\/shot\.png/)
})

test('images: /uploads/ paths map to /proof/<run>/<file> only for files that exist', () => {
  const uploads = { 'head-587f3c7/a b.png': '/uploads/aa/a%20b.png', 'tester/r2/gone.png': '/uploads/bb/gone.png', '../escape.png': '/uploads/cc/escape.png', '/abs.png': '/uploads/dd/abs.png', 'x.png': 'https://evil.test/x.png' }
  const exists = (id, rel) => rel !== 'tester/r2/gone.png'
  const store = storeWith([shipRun('A-proj-112')])
  const r = byId(board(store, { now: NOW, readers: { uploads: () => uploads, exists } }))['A-proj-112']
  assert.deepEqual(r.images, { '/uploads/aa/a%20b.png': '/proof/A-proj-112/head-587f3c7/a%20b.png' })
  assert.ok(!('images' in byId(board(store, { now: NOW }))['A-proj-112'])) // no readers, no map
})

test('a reader that throws costs the panel, not the board', () => {
  const boom = () => { throw new Error('disk gone') }
  const store = storeWith([reviewRun('A-review-1', 1), shipRun('A-s')])
  const b = board(store, { now: NOW, readers: { draft: boom, uploads: boom, exists: boom } })
  const by = byId(b)
  assert.equal(by['A-review-1'].draft, undefined)
  const odd = byId(board(store, { now: NOW, readers: { draft: () => ({ markdown: { not: 'text' } }) } }))
  assert.equal(odd['A-review-1'].draft, undefined) // a reader that returns a non-string draft shows none
  assert.equal(by['A-s'].preview.proofPage, null)
  assert.ok(!('images' in by['A-s']))
})

test('runs[] carries a timeline, files, tasks, a live line without a command, criteria text, and no spec text', () => {
  const store = storeWith([
    run('A-1', { repo: REPO, steps: [step('implement', 'Implement', 'running', 30, undefined, { round: 1 })], agents: [agent({ activity: 'Bash curl -H "Authorization: ***" https://x.test', startedAt: NOW - 29 * S })],
      files: { 'src/a.js': { lines: 10 }, 'src/b.js': { lines: 3 } }, tasks: [{ id: 'T1', title: 'Board', state: 'running' }], criteria: [{ id: 'AC1', text: 'Report lists open items' }] }),
  ])
  const [r] = board(store, { now: NOW }).runs
  assert.deepEqual(r.timeline.map((c) => [c.title, c.state, c.events.map((e) => e.label)]), [['Plan', 'waiting', []], ['Build', 'running', ['T1 · Board']]])
  assert.deepEqual(r.files, [{ path: 'src/a.js', lines: 10 }, { path: 'src/b.js', lines: 3 }])
  assert.deepEqual(r.tasks, [{ id: 'T1', state: 'running', title: 'Board' }])
  assert.equal(r.column, 'build')
  assert.match(r.live, /· Bash$/)
  assert.deepEqual(r.criteria, [{ id: 'AC1', text: 'Report lists open items', state: 'todo' }]) // the plan's criteria text is on the local page
  assert.ok(!JSON.stringify(r).includes('Authorization') && !JSON.stringify(r).includes(SECRET)) // the spec text (SECRET) still is not
  assert.equal(r.spec, undefined)
})

test('a review is a follow-up by the engine\'s rule: an earlier saved draft of the same MR from any clone; a failed attempt or another project is not', () => {
  const mr = (project, iid) => ({ url: `https://git.example.test/${project}/-/merge_requests/${iid}`, forge: 'gitlab', iid })
  const store = storeWith([
    reviewRun('A-first', 7, { repo: '/home/u/Project/clone-one', createdAt: NOW - 900 * S, mr: mr('m/app', 7) }),
    reviewRun('A-other-clone', 7, { repo: '/home/u/Project/clone-two', createdAt: NOW - 500 * S, mr: mr('m/app', 7) }), // a second review of the same MR, from a different clone
    reviewRun('A-failed', 8, { repo: '/home/u/Project/clone-one', createdAt: NOW - 800 * S, stage: 'blocked', blocked: { reason: 'x' }, review: undefined, mr: mr('m/app', 8) }), // no draft was saved
    reviewRun('A-after-failed', 8, { repo: '/home/u/Project/clone-one', createdAt: NOW - 400 * S, mr: mr('m/app', 8) }),
    reviewRun('A-same-number', 7, { repo: '/home/u/Project/clone-one', createdAt: NOW - 300 * S, mr: mr('m/other', 7) }), // !7 of another project
  ])
  const by = byId(board(store, { now: NOW }))
  assert.deepEqual(['A-first', 'A-other-clone', 'A-failed', 'A-after-failed', 'A-same-number'].map((id) => by[id].followUp), [false, true, false, false, false])
})

// ---------------------------------------------------------------- runs[].criteria and chip states (AC5)

const crit = (n, over = {}) => Array.from({ length: n }, (_, i) => ({ id: `AC${i + 1}`, text: `criterion ${i + 1}`, status: 'pending', ...over }))
const stp = (key, round, state) => ({ key, label: key, round, state, startedAt: NOW - 100 * S, endedAt: NOW - 90 * S })
const critOf = (r) => byId(board(storeWith([r]), { now: NOW }))[r.id].criteria

test('criteria: all todo from plan time, before any code review; long text cut; no round', () => {
  const long = 'x'.repeat(900)
  const c = critOf(run('A-c', { repo: REPO, stage: 'implement', criteria: [{ id: 'AC1', text: long, status: 'pending' }, { id: 'AC2', text: 'two', status: 'done' }, { id: 'AC3' }] }))
  assert.deepEqual(c.map((x) => [x.id, x.state, x.text.length, 'round' in x]), [['AC1', 'todo', 600, false], ['AC2', 'todo', 3, false], ['AC3', 'todo', 0, false]]) // a status before review is not shown
  assert.deepEqual(critOf(run('A-p', { repo: REPO, stage: 'plan', criteria: crit(2) })).map((x) => x.state), ['todo', 'todo'])
  const rev = run('A-r1', { repo: REPO, stage: 'review', round: 1, criteria: crit(2), steps: [stp('review', 1, 'running')] }) // the code review has not answered yet
  assert.deepEqual(critOf(rev).map((x) => [x.state, 'round' in x]), [['todo', false], ['todo', false]])
})

test('criteria: during review, met or open from the latest code-review round, with that round', () => {
  const r = run('A-c', {
    repo: REPO, stage: 'review', round: 2, criteria: crit(3),
    steps: [stp('review', 1, 'done'), stp('review', 2, 'running')],
    history: [{ round: 1, review: 'r1', items: ['ac:AC2', 'test:AC3:1', 'cross:src/a.js:x'] }],
  })
  assert.deepEqual(critOf(r).map((x) => [x.id, x.state, x.round]), [['AC1', 'met', 1], ['AC2', 'open', 1], ['AC3', 'open', 1]]) // round 2 has not answered: round 1 stands
  const r2 = { ...r, id: 'A-c2', steps: [stp('review', 1, 'done'), stp('review', 2, 'done')], history: [{ round: 1, review: 'r1', items: ['ac:AC2'] }, { round: 2, review: 'r2', items: ['ac:AC3'] }] }
  assert.deepEqual(critOf(r2).map((x) => [x.state, x.round]), [['met', 2], ['met', 2], ['open', 2]])
})

test('criteria: no run-level review verdict yet means todo, whatever the chips say (task-only, tester still running, unanswered review)', () => {
  const states = (r) => critOf(run('A-v', { repo: REPO, stage: 'review', round: 1, criteria: crit(2), ...r })).map((x) => [x.state, 'round' in x])
  const todo = [['todo', false], ['todo', false]]
  // a team run: only a task's review step is done, no run-level review has run
  assert.deepEqual(states({ steps: [{ ...stp('review', 1, 'done'), task: 'T1' }], tasks: [{ id: 'T1', state: 'done', history: [{ round: 1, review: 't', items: [] }] }] }), todo)
  // the code reviewer is done, the real-test tester still runs: the round's history is not written yet
  assert.deepEqual(states({ steps: [stp('review', 1, 'done'), stp('tester', 1, 'running')] }), todo)
  // the review did not answer: the round has history from the checks but no review summary
  assert.deepEqual(states({ steps: [stp('review', 1, 'failed')], history: [{ round: 1, items: ['check:unit'] }] }), todo)
  // once the round is committed it counts (and a clean round marks every criterion met)
  assert.deepEqual(states({ steps: [stp('review', 1, 'done')], history: [{ round: 1, review: 'fine', items: [] }] }), [['met', true], ['met', true]])
})

test('criteria: a round not committed yet ticks live as each answer lands; its verdict replaces the live marks', () => {
  const states = (r) => critOf(run('A-l', { repo: REPO, stage: 'review', round: 2, criteria: crit(4), ...r })).map((x) => [x.id, x.state, x.round])
  const r1 = { round: 1, review: 'r1', items: ['ac:AC4'] }
  const ac = (met) => ({ ac: met.map((m, i) => ({ id: `AC${i + 1}`, met: m })) })
  // round 1 no verdict yet: the tester failed AC3 before the reviewer answered; the others stay todo
  assert.deepEqual(states({ round: 1, steps: [stp('review', 1, 'running'), { ...stp('tester', 1, 'done'), fails: ['AC3'] }] }),
    [['AC1', 'todo', undefined], ['AC2', 'todo', undefined], ['AC3', 'open', 1], ['AC4', 'todo', undefined]])
  // round 2: the reviewer answered (AC2 unmet), the tester still runs; AC4 keeps round 1's verdict (not named by any answer)
  const review2 = { ...stp('review', 2, 'done'), ...ac([true, false, true]) }
  assert.deepEqual(states({ steps: [stp('review', 1, 'done'), review2, stp('tester', 2, 'running')], history: [r1] }),
    [['AC1', 'met', 2], ['AC2', 'open', 2], ['AC3', 'met', 2], ['AC4', 'open', 1]])
  // a failed case or a cross-check's unmet criterion only makes one open; a cross-check's met never ticks one
  const cross = { ...stp('cross-check', 2, 'done'), ac: [{ id: 'AC1', met: false }, { id: 'AC4', met: true }] }
  assert.deepEqual(states({ steps: [review2, cross, { ...stp('tester', 2, 'done'), fails: ['AC3', 'AC3'] }], history: [r1] }),
    [['AC1', 'open', 2], ['AC2', 'open', 2], ['AC3', 'open', 2], ['AC4', 'open', 1]])
  // a team task's step never counts; a failed step's marks never count
  assert.deepEqual(states({ steps: [{ ...review2, task: 'T1' }, { ...stp('tester', 2, 'failed'), fails: ['AC1'] }], history: [r1] }).map((x) => x[1]), ['met', 'met', 'met', 'open'])
  // once round 2 is committed its verdict stands, not the live marks
  assert.deepEqual(states({ steps: [review2], history: [r1, { round: 2, review: 'r2', items: [] }] }).map((x) => x[1]), ['met', 'met', 'met', 'met'])
})

test('rounds: every chip shows its own answer as soon as its step is done, red with its count, before the round is committed', () => {
  const r = run('A-t', { repo: REPO, stage: 'review', round: 1, criteria: crit(2), steps: [
    { ...stp('review', 1, 'done'), open: 2 }, { ...stp('cross-check', 1, 'done'), open: 0 }, stp('review-ui', 1, 'running'),
    { ...stp('tester', 1, 'done'), fails: ['AC1', 'AC2'], open: 2 }, { ...stp('review-ux', 1, 'failed'), open: 5 }] })
  const chips = byId(board(storeWith([r]), { now: NOW }))['A-t'].timeline.find((c) => c.round).chips
  assert.deepEqual(chips.map((c) => [c.lane, c.state, c.open]), [['code', 'fail', 2], ['cross', 'pass', 0], ['ui', 'running', 0], ['ux', 'fail', 0], ['test', 'fail', 2]]) // a failed step's marks never count
  // an older step with no marks stays as before: green until the round's items say otherwise
  const old = run('A-t2', { repo: REPO, stage: 'review', round: 1, steps: [stp('review', 1, 'done')] })
  assert.equal(byId(board(storeWith([old]), { now: NOW }))['A-t2'].timeline.find((c) => c.round).chips[0].state, 'pass')
})

test('criteria: at ready, ship and done the state comes from criteria[].status', () => {
  const criteria = [{ id: 'AC1', text: 'a', status: 'done' }, { id: 'AC2', text: 'b', status: 'failed' }, { id: 'AC3', text: 'c', status: 'pending' }, { id: 'AC4', text: 'd', status: 'in_progress' }, { id: 'AC5', text: 'e' }]
  for (const [stage, extra] of [['ready', { ready: { at: NOW } }], ['ship', {}], ['done', {}]]) {
    const c = critOf(run(`A-${stage}`, { repo: REPO, stage, criteria, round: 1, steps: [stp('review', 1, 'done')], history: [{ round: 1, items: ['ac:AC1'] }], ...extra }))
    assert.deepEqual(c.map((x) => x.state), ['met', 'open', 'todo', 'todo', 'todo'], stage) // the review round is not read any more
    assert.ok(c.every((x) => !('round' in x)), stage)
  }
})

test('criteria: review and resolve runs, and a run with no criteria, get []; a bad entry never breaks the board', () => {
  assert.deepEqual(critOf(reviewRun('A-rv', 5, { criteria: crit(2) })), [])
  assert.deepEqual(critOf(run('A-rs', { repo: REPO, kind: 'resolve', stage: 'ready', ready: { at: NOW }, criteria: crit(2) })), [])
  assert.deepEqual(critOf(run('A-none', { repo: REPO })), [])
  assert.deepEqual(critOf(run('A-str', { repo: REPO, criteria: 'AC1' })), [])
  assert.deepEqual(critOf(run('A-bad', { repo: REPO, criteria: [null, { id: 'AC1', text: 'ok' }] })).map((x) => x.id), ['AC1'])
})

test('ardhan board --json has criteria text nowhere: only the three lists', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ardhan-boardcli-'))
  process.env.ARDHAN_HOME = home
  new Store(home).save(run('A-1', { stage: 'implement', criteria: [{ id: 'AC1', text: 'visible on the page only' }] }))
  const lines = []
  assert.equal(await main(['board', '--json'], (s) => lines.push(s)), 0)
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ['at', 'needsYou', 'running', 'recent'])
  assert.ok(!lines[0].includes('visible on the page only'))
})

test('chips: a step in an unknown state is waiting, a failed step is fail', () => {
  const r = run('A-ch', { repo: REPO, stage: 'review', round: 1, steps: [stp('review', 1, 'done'), stp('tester', 1, 'pending'), stp('review-security', 1, 'failed'), stp('review-ui', 1, 'skipped'), stp('cross-check', 1, 'running')] })
  const [r1] = byId(board(storeWith([r]), { now: NOW }))['A-ch'].timeline.filter((c) => c.round)
  assert.deepEqual(r1.chips.map((c) => [c.lane, c.state]), [['code', 'pass'], ['cross', 'running'], ['sec', 'fail'], ['ui', 'skipped'], ['test', 'waiting']])
})

test('waiting on the main chat: needsYou, not running; why names the not-run count; failed cases name the failed count', () => {
  const wait = { stage: 'review', outcome: 'WAITING', mainChat: { head: 'h', cases: ['AC1#2'], at: NOW - S }, steps: [step('review', 'Review', 'done', 30, 20)],
    tester: { head: 'h', cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'not-run' }, 'AC1#3': { status: 'not-run' } } } }
  const b = board(storeWith([run('A-1', wait), run('A-2', { ...wait, proofCounts: { head: 'h', pass: 1, fail: 2, 'not-run': 0 } }), run('A-3', { stage: 'review', steps: [step('review', 'Review', 'running', 30)], agents: [agent()] })]), { now: NOW })
  assert.deepEqual(b.running.map((r) => r.id), ['A-3'])
  const by = Object.fromEntries(b.needsYou.map((r) => [r.id, r]))
  assert.deepEqual(Object.keys(by).sort(), ['A-1', 'A-2'])
  assert.equal(by['A-1'].why, 'Waiting on main chat: 2 not-run cases')
  assert.equal(by['A-2'].why, 'Waiting on main chat: 2 failed cases')
  assert.match(by['A-1'].you, /^You: run the 2 not-run cases .*ardhan proof-report A-1 --manifest /)
  assert.equal(by['A-1'].stage, 'review')
  assert.ok(!JSON.stringify(b).match(/Ready to ship|Checks and review passed|✅ READY/))
})

test('waiting on the main chat with 1 failed + 1 not-run case: the board and the status line name both counts, the proof-report step before the resume step', () => {
  const wait = run('A-1', { stage: 'review', outcome: 'WAITING', mainChat: { head: 'h', cases: ['AC1#2'], at: NOW - S }, steps: [step('review', 'Review', 'done', 30, 20)],
    tester: { head: 'h', cases: { 'AC1#1': { status: 'fail' }, 'AC1#2': { status: 'not-run' } } } })
  const b = board(storeWith([wait]), { now: NOW })
  const card = b.needsYou[0]
  assert.equal(card.why, 'Waiting on main chat: 1 not-run cases, 1 failed cases')
  const you = statusView(wait, { now: NOW }).at(-1)
  assert.equal(card.you, you, 'the board card shows the status line')
  const full = byId(b)['A-1']
  assert.equal(full.wait.does, you.replace(/^You: /, ''))
  assert.match(you, /^You: run the 1 not-run cases in the main chat and record them with ardhan proof-report A-1 --manifest \S+, then fix the 1 failed real-test case\(s\) and resume with ardhan resume A-1 --note "…"$/)
  assert.match(full.wait.message, /run the not-run real-test cases, then fix the failed ones of /)
})

test('waiting on the main chat after the branch moved past the proof: the board and the status line name resume with a note, not proof-report', () => {
  const wait = run('A-1', { stage: 'review', outcome: 'WAITING', mainChat: { head: 'h', cases: [], movedTo: 'x'.repeat(40), at: NOW - S }, steps: [step('review', 'Review', 'done', 30, 20)],
    tester: { head: 'h', cases: { 'AC1#1': { status: 'pass' } } }, proofCounts: { head: 'h', pass: 1, fail: 0, 'not-run': 0 } })
  const card = board(storeWith([wait]), { now: NOW }).needsYou[0]
  assert.equal(card.why, 'Waiting on main chat: the branch moved after the proof')
  assert.equal(card.you, 'You: the branch moved after the proof: ardhan resume A-1 --note "…" checks the new commits')
  assert.doesNotMatch(JSON.stringify(card), /proof-report|0 not-run/)
})

// ---------------------------------------------------------------- safe activity, usage, bands, now rows, plans

test('safeActivity: a file tool keeps its worktree-relative path, a shell its program and a known subcommand, any other tool its name', () => {
  const wt = '/wt/shop'
  const cases = [
    ['Read /wt/shop/src/a.js', 'Read src/a.js'],
    ['Edit src/b.js', 'Edit src/b.js'],
    ['read_file /wt/shop/lib/my file.js', 'read_file lib/my file.js'], // a space in the path stays
    ['Write /etc/passwd', 'Write passwd'], // outside the worktree: the file name only
    ['Edit ../../secret/x.txt', 'Edit x.txt'], // climbs out of it
    ['Edit', 'Edit'],
    ['Bash curl -H "Authorization: Bearer abc123" https://x', 'Bash curl'],
    ['Bash cd web && rtk git diff abc -- x | tail', 'Bash git diff'],
    ['Bash for f in *.sql; do cat $f; done', 'Bash'], // a word of the shell is no program
    ['terminal npm run-script build', 'terminal npm run-script'],
    ['Bash git commit -m "pw=hunter2"', 'Bash git commit'],
    ['Bash git a-very-long-subcommand-name-here x', 'Bash git'], // not a known git subcommand: dropped
    ['Bash git push:force x', 'Bash git'],
    ['Bash echo hunter', 'Bash echo'], // a plain word after a program with no known subcommands is an argument
    ['Bash curl secrettoken', 'Bash curl'],
    ['Bash npm hunter', 'Bash npm'], // a known program with an unknown word
    ['Bash export hunter=abc', 'Bash export'],
    ['Bash /usr/local/bin/tool --token=abc', 'Bash'], // a path is not a bare program
    ['Bash TOKEN=abc123 make test', 'Bash make'], // make takes a target: an argument

    ['Bash', 'Bash'],
    ['Grep password=hunter2', 'Grep'],
    ['WebFetch https://x?key=abc', 'WebFetch'],
  ]
  for (const [text, want] of cases) assert.equal(safeActivity(text, [wt]), want, text)
})

test('bandOf: nearest-rank p25/p75/p95, the four sizes at their edges, and no band under 10 runs', () => {
  const values = [5, 1, 9, 3, 7, 2, 8, 4, 6, 10, 12, 11] // sorted 1..12: ranks ceil(3)=3, ceil(9)=9, ceil(11.4)=12
  assert.deepEqual(bandOf(values, 5), { name: 'normal', p25: 3, p75: 9, p95: 12, n: 12, fewer: 4 })
  assert.equal(bandOf(values, 2.9).name, 'small')
  assert.equal(bandOf(values, 3).name, 'normal') // p25 itself is Normal
  assert.equal(bandOf(values, 9).name, 'normal') // p75 itself is Normal
  assert.equal(bandOf(values, 9.1).name, 'big')
  assert.equal(bandOf(values, 12).name, 'big') // p95 itself is Big
  assert.equal(bandOf(values, 12.1).name, 'over')
  assert.equal(bandOf(values.slice(0, 9), 5), null)
  assert.deepEqual(bandOf([4, 4, 4, 4, 4, 4, 4, 4, 4, 4], 4), { name: 'normal', p25: 4, p75: 4, p95: 4, n: 10, fewer: 0 })
})

// A finished run's agent: `new` tokens, 500 of them read from the cache on top
const tok = (n, cached = 500) => ({ input: n - 100 + cached, output: 100, cacheRead: cached, cacheWrite: 0 })
const used = (id, role, n, over = {}) => agent({ id, role, provider: 'claude', status: 'done', startedAt: NOW - 3000 * S, endedAt: NOW - 2000 * S, tokens: tok(n), ...over })
/** Finished run i (1..12): Build i·1000, Review i·100 for i ≤ 10, Retro 10 for i ≤ 9. */
const finished = (i, over = {}) => run(`A-D${i}`, {
  stage: 'done', createdAt: NOW - i * DAYS, execStartedAt: undefined,
  agents: [used('i', 'implementer', i * 1000), ...(i <= 10 ? [used('r', 'reviewer', i * 100)] : []), ...(i <= 9 ? [used('x', 'retro', 10)] : [])], ...over,
})
const DAYS = 86_400 * S
const baseline = () => Array.from({ length: 12 }, (_, i) => finished(i + 1))
// runs that never count: not done, a review, older than 30 days, and a huge one that would move every percentile
const noise = () => [finished(13, { id: 'A-N1', stage: 'cancelled' }), finished(14, { id: 'A-N2', kind: 'review' }), finished(15, { id: 'A-N3', createdAt: NOW - 31 * DAYS })]
  .map((r) => ({ ...r, agents: r.agents.map((a) => ({ ...a, tokens: tok(9_000_000) })) }))
const current = () => run('A-X', {
  stage: 'review', createdAt: NOW - 600 * S,
  agents: [
    used('impl', 'implementer', 5000, { model: 'claude-sonnet-5-5' }),
    used('rev', 'reviewer', 0, { model: 'claude-opus-4-8', status: 'running', startedAt: NOW - 2 * MIN, endedAt: undefined, tokens: undefined, liveTokens: { ...tok(800), at: NOW } }),
    used('retro', 'retro', 10, { provider: 'codex', model: 'gpt-6.1-sol' }),
  ],
})

test('usage: an audit\'s tokens are an Audit stage, not Build work', () => {
  const audit = run('A-X', { kind: 'audit', stage: 'review', audit: {}, agents: [used('a', 'auditor', 900, { model: 'claude-opus-5-5' })] })
  assert.deepEqual(byId(board(storeWith([audit]), { now: NOW }))['A-X'].usage.stages.map((s) => [s.name, s.new]), [['Audit', 900]])
})

test('usage: totals, model strip and stages in flow order come from the agents\' own tokens, a running agent counts its live tokens', () => {
  const { usage } = byId(board(storeWith([current()]), { now: NOW }))['A-X']
  assert.deepEqual(usage.totals, { new: 5810, cached: 1500, all: 7310 })
  // 5000 / 800 / 10 of 5810: 86.06 / 13.77 / 0.17 → 86 / 14 / 0 (largest remainder, adds up to 100)
  assert.deepEqual(usage.models, [
    { id: 'claude/claude-sonnet-5-5', name: 'Sonnet 5.5', color: 'sonnet', plan: 'Claude Max', new: 5000, cached: 500, all: 5500, pct: 86 },
    { id: 'claude/claude-opus-4-8', name: 'Opus 4.8', color: 'opus', plan: 'Claude Max', new: 800, cached: 500, all: 1300, pct: 14 },
    { id: 'codex/gpt-6.1-sol', name: 'GPT-6.1-sol', color: 'gpt', plan: 'ChatGPT Plus', new: 10, cached: 500, all: 510, pct: 0 },
  ])
  assert.deepEqual(usage.stages.map((s) => [s.name, s.new, s.cached]), [['Build', 5000, 500], ['Review', 800, 500], ['Retro', 10, 500]])
  assert.deepEqual(usage.stages[1].models, [{ id: 'claude/claude-opus-4-8', name: 'Opus 4.8', color: 'opus', new: 800, cached: 500, all: 1300 }])
  assert.deepEqual([usage.stages[1].all, usage.rate], [1300, 400]) // the page does no token arithmetic: all and the run's rate come from here
  assert.deepEqual(usage.stages[1].agents, [{ role: 'reviewer', task: null, model: 'Opus 4.8', color: 'opus', effort: 'high', new: 800, cached: 500, all: 1300, status: 'running', rate: 400 }]) // 800 new tokens in 2 minutes
  assert.deepEqual(usage.stages[0].agents.map((a) => [a.status, a.rate]), [['done', null]]) // a finished agent has no rate
})

test('usage: an agent that runs with no live count adds nothing and has no rate; its final tokens replace the live ones', () => {
  const none = run('A-X', { stage: 'implement', agents: [agent({ id: 'a', role: 'implementer', provider: 'claude' }), used('b', 'implementer', 700, { liveTokens: { ...tok(99_999), at: NOW } })] })
  const { usage } = byId(board(storeWith([none]), { now: NOW }))['A-X']
  assert.equal(usage.totals.new, 700)
  assert.equal(usage.rate, null) // nothing counts live: a dash, not 0
  assert.deepEqual(usage.stages[0].agents.map((a) => [a.new, a.rate]), [[0, null], [700, null]])
  assert.equal(usage.band, null)
})

test('usage bands: nearest-rank p25/p75/p95 over done runs of 30 days with no kind and not this run; a stage needs 10 that used it', () => {
  const b = byId(board(storeWith([...baseline(), ...noise(), current()]), { now: NOW }))['A-X'].usage
  // run totals 1110 2210 3310 4410 5510 6610 7710 8810 9910 11000 11000 12000 (n = 12): ranks 3, 9, 12
  assert.deepEqual(b.band, { name: 'normal', p25: 3310, p75: 9910, p95: 12000, n: 12, fewer: 5 }) // 5810: five runs used fewer
  const [build, review, retro] = b.stages
  assert.deepEqual(build.band, { name: 'normal', p25: 3000, p75: 9000, p95: 12000, n: 12, fewer: 4 }) // Build 1000..12000
  assert.deepEqual(review.band, { name: 'normal', p25: 300, p75: 800, p95: 1000, n: 10, fewer: 7 }) // 10 runs used Review: 100..1000, ranks 3, 8, 10
  assert.equal(retro.band, null) // only 9 runs used Retro
  // a run in the baseline is left out of its own band; the other 11 still make one
  const own = byId(board(storeWith(baseline().map((r) => (r.id === 'A-D12' ? { ...r, updatedAt: NOW } : r))), { now: NOW }))['A-D12'].usage.band // runs[] lists the 10 newest done runs: D12 is one
  assert.deepEqual([own.n, own.p95, own.name, own.fewer], [11, 11000, 'over', 11])
})

test('usage bands: 9 comparable runs give no run band, and a run is Small / Big / Over beside the same 12', () => {
  const nine = byId(board(storeWith([...baseline().slice(0, 9), current()]), { now: NOW }))['A-X'].usage
  assert.equal(nine.band, null)
  assert.equal(nine.stages[0].band, null)
  const sizes = (n) => byId(board(storeWith([...baseline(), run('A-X', { stage: 'implement', agents: [used('i', 'implementer', n)] })]), { now: NOW }))['A-X'].usage
  assert.deepEqual([sizes(3000).band.name, sizes(10_500).band.name, sizes(13_000).band.name], ['small', 'big', 'over'])
})

test('running, needsYou and recent do not change with the new fields', () => {
  const r = current()
  const lists = (x) => { const { needsYou, running, recent } = board(storeWith([x]), { now: NOW }); return JSON.stringify({ needsYou, running, recent }) }
  const stripped = { ...r, agents: r.agents.map(({ liveTokens, tokens, ...a }) => a) }
  assert.equal(lists(r), lists(stripped)) // tokens and live counts reach usage and plans only
})

test('now: one row per running step, team tasks too, with a safe verb and target', () => {
  const wt = '/wt/shop'
  const r = run('A-N', {
    stage: 'review', repo: REPO, worktree: { path: wt },
    steps: [
      step('worktree', 'Worktree + deps', 'done', 200, 100),
      step('review', 'Review', 'running', 90, undefined, { round: 1 }),
      step('tester', 'Real test', 'running', 90),
      step('implement', 'Implement', 'running', 90, undefined, { task: 'T2' }),
      step('check:unit', 'unit', 'running', 5),
      step('cross-check', 'Cross-check', 'done', 90, 30),
    ],
    agents: [
      agent({ id: 'reviewer-x', role: 'reviewer', activity: 'Bash curl -H "Authorization: Bearer abc123" https://x', liveTokens: { ...tok(1780), at: NOW } }),
      agent({ id: 'tester-x', role: 'tester', effort: 'low', activity: `Read ${wt}/src/a.js` }),
      agent({ id: 'implementer-t2-x', role: 'implementer', task: 'T2', activity: 'Grep needle=abc123' }),
    ],
  })
  const b = board(storeWith([r]), { now: NOW })
  const rows = byId(b)['A-N'].now
  assert.deepEqual(rows.map((x) => [x.label, x.verb, x.target]), [
    ['Review', 'running', 'curl'], ['Real test', 'reading', 'src/a.js'], ['T2 Implement', 'searching', ''], ['unit', undefined, undefined], // no agent: no "right now"
  ])
  assert.deepEqual([rows[0].model, rows[0].effort, rows[0].startedAt, rows[0].rate], ['Sonnet 5.5', 'high', NOW - 90 * S, 1200]) // 1780 new tokens in 89 s
  assert.deepEqual([rows[1].model, rows[1].effort, rows[1].rate], ['Sonnet 5.5', 'low', null]) // no live count: a dash
  assert.deepEqual([rows[3].model, rows[3].rate], [null, null])
  const text = JSON.stringify(b)
  assert.ok(!text.includes('abc123') && !text.includes('Authorization'), 'no argument leaves the board')
})

/** `[phase, sentence]` of the one step `key` running in a run. */
const saidFor = (key, extra = {}, over = {}, done = []) => {
  const r = run('A-D', { stage: 'review', steps: [...done, step(key, 'a label the sentence never reads', 'running', 5, undefined, extra)], ...over })
  const [row] = byId(board(storeWith([r]), { now: NOW }))['A-D'].now
  return [row.phase, row.does]
}
const repaired = (extra = {}, state = 'done') => [step('repair', 'Repair', state, 60, 30, { round: 5, ...extra })]

test('now: every step key says its phase and one sentence', () => {
  for (const [key, phase, does] of [
    ['worktree', 'Setting up', 'Making a separate copy of the project and installing its packages'],
    ['worktrees', 'Setting up', 'Making separate copies of the old and the new code and installing their packages'],
    ['clone', 'Setting up', 'Making a separate copy of the project'],
    ['read', 'Setting up', 'Reading the merge request'],
    ['conflicts', 'Setting up', 'Finding the files that conflict'],
    ['implement', 'Building', 'Writing the code for the spec'],
    ['check:unit', 'Testing', 'Running the unit tests on the new code'],
    ['check:lint', 'Testing', 'Running the check "lint" on the new code'],
    ['baseline', 'Testing', 'Running the checks on the old code, to know what already failed'],
    ['regression', 'Testing', 'Running the new test on the old code, where it must fail, and on the new code'],
    ['tester', 'Testing', 'Trying the change in the real app, case by case'],
    ['checks-base', 'Testing', 'Running the checks on the code before the merge request'],
    ['checks-head', 'Testing', 'Running the checks on the merge request'],
    ['checks-security', 'Testing', 'Scanning the merge request for known security problems'],
    ['checks', 'Testing', 'Running the checks on the merged code'],
    ['guard', 'Testing', 'Making sure no conflict is left'],
    ['review', 'Reviewing', 'Reading the new code for mistakes and comparing it with the spec'],
    ['review-security', 'Reviewing', 'Looking for security problems in the new code'],
    ['cross-check', 'Reviewing', 'Letting a second model check the new code'],
    ['review-ui', 'Reviewing', 'Checking how the changed screens look'],
    ['review-ux', 'Reviewing', 'Checking how easy the changed screens are to use'],
    ['audit', 'Reviewing', 'Reading the whole project to find problems'],
    ['repair', 'Fixing', 'Fixing what the review, tests or checks found'],
    ['resolve', 'Fixing', 'Resolving the merge conflicts'],
    ['debugger', 'Finding the cause', 'Finding out why the last fix did not work'],
  ]) assert.deepEqual(saidFor(key), [phase, does], key)
  const planning = run('A-PL', { stage: 'plan', agents: [agent({ id: 'planner-x', role: 'planner' })] })
  const [row] = byId(board(storeWith([planning]), { now: NOW }))['A-PL'].now
  assert.deepEqual([row.phase, row.does], ['Planning', 'Reading the project and writing the plan'])
})

test('now: an MR review names the merge request, not the new code or the spec', () => {
  for (const [key, does] of [
    ['read', 'Reading the merge request, its notes and its ticket'],
    ['guard', 'Making sure the merge request did not change during the review'],
    ['review', 'Reading the merge request for mistakes'],
    ['review-security', 'Looking for security problems in the merge request'],
    ['cross-check', 'Letting a second model check the merge request'],
  ]) assert.equal(saidFor(key, {}, { kind: 'review' })[1], does, key)
})

test('now: after a repair a check and a review say "again"; a later round with no repair says only its round', () => {
  const round = { round: 5 }
  assert.equal(saidFor('check:unit', { round: 1 })[1], 'Running the unit tests on the new code')
  assert.equal(saidFor('check:unit', round, {}, repaired())[1], 'Running the unit tests again after repair round 5')
  assert.equal(saidFor('check:lint', round, {}, repaired())[1], 'Running the check "lint" again after repair round 5')
  for (const key of ['review', 'review-security', 'cross-check', 'review-ui', 'review-ux', 'regression', 'tester']) {
    assert.match(saidFor(key, round, {}, repaired())[1], /, again after repair round 5$/, key)
    assert.match(saidFor(key, { round: 3 })[1], /, again \(round 3\)$/, key)
    assert.doesNotMatch(saidFor(key, { round: 1 })[1], /again/, key)
  }
  assert.equal(saidFor('check:unit', { round: 3 })[1], 'Running the unit tests again (round 3)')
  assert.equal(saidFor('check:unit', round, {}, repaired({}, 'failed'))[1], 'Running the unit tests again (round 5)') // that repair did not happen
  assert.equal(saidFor('check:unit', round, {}, repaired({ task: 'T1' }))[1], 'Running the unit tests again (round 5)') // another unit's repair
  assert.equal(saidFor('check:unit', { round: 1 }, {}, repaired({ round: 1 }))[1], 'Running the unit tests again after repair round 1') // a team's integration round
  assert.equal(saidFor('repair', { round: 5 })[1], 'Fixing what the review, tests or checks found (round 5)')
  assert.equal(saidFor('debugger', { round: 5 }, {}, repaired())[1], 'Finding out why the last fix did not work')
})

test('now: a team task writes its own task, and its checks follow its own repair', () => {
  const task = { task: 'T1', round: 5 }
  assert.equal(saidFor('implement', task)[1], 'Writing the code for task T1')
  assert.equal(saidFor('check:unit', task, {}, repaired({ task: 'T1' }))[1], 'Running the unit tests again after repair round 5')
  const r = run('A-D', { steps: [step('check:unit', 'unit', 'running', 5, undefined, { task: 'T2' })] })
  assert.equal(byId(board(storeWith([r]), { now: NOW }))['A-D'].now[0].task, 'T2')
})

test('now: a whole-suite check is told apart from a check whose name starts with "final"', () => {
  const ran = { checks: { unit: { status: 'RUNNING', stage: 'final' }, finalize: { status: 'RUNNING' } } }
  assert.equal(saidFor('check:finalunit', {}, ran)[1], 'Running the whole unit test suite on the new code')
  assert.equal(saidFor('check:finalize', {}, ran)[1], 'Running the check "finalize" on the new code')
  assert.equal(saidFor('check:finalunit', { task: 'T1' }, { tasks: [{ id: 'T1', ...ran }] })[1], 'Running the whole unit test suite on the new code')
})

test('now: a whole-suite record of an earlier round does not rename a running check \"finalize\"', () => {
  // `check:finalize` is the key of the check \"finalize\" and of the whole-suite run of a check \"ize\"
  const checks = (ize, finalize) => ({ checks: { ize: { status: ize, stage: 'final' }, finalize: { status: finalize } } })
  assert.equal(saidFor('check:finalize', {}, checks('PASS', 'RUNNING'))[1], 'Running the check \"finalize\" on the new code')
  assert.equal(saidFor('check:finalize', {}, checks('RUNNING', 'PASS'))[1], 'Running the check \"ize\" on the new code')
})

test('now: a parallel repair has one card per repairer, none for the step around them', () => {
  const repair = (over) => step('repair', 'Repair round 2', 'running', 5, undefined, { round: 2, ...over })
  const repairer = (id, task) => agent({ id, role: 'repairer', task, startedAt: NOW - 4 * S })
  const r = run('A-PR', { stage: 'repair', steps: [repair(), repair({ task: 'T1' }), repair({ task: 'T2' })], agents: [repairer('repairer-1', 'T1'), repairer('repairer-2', 'T2')] })
  assert.deepEqual(byId(board(storeWith([r]), { now: NOW }))['A-PR'].now.map((x) => [x.task, x.role]), [['T1', 'repairer'], ['T2', 'repairer']])
  const alone = run('A-RA', { stage: 'repair', steps: [repair()] }) // no lane runs: the step still shows
  assert.equal(byId(board(storeWith([alone]), { now: NOW }))['A-RA'].now.length, 1)
})

test('now: a step key the board does not know takes its phase from the stage and is named', () => {
  assert.deepEqual(saidFor('lock-deps', {}, { stage: 'implement' }), ['Building', 'Running the step "lock-deps"'])
  assert.deepEqual(saidFor('constructor', {}, { stage: 'checks' }), ['Testing', 'Running the step "constructor"'])
})

test('now: a waiting or finished run has none, an agent with no activity yet is working', () => {
  const b = byId(board(storeWith([
    run('A-W', { stage: 'ready', ready: { at: NOW }, steps: [step('review', 'Review', 'running', 90)], agents: [agent({ id: 'reviewer-x', role: 'reviewer' })] }),
    run('A-D', { stage: 'done', steps: [step('review', 'Review', 'running', 90)] }),
    run('A-R', { stage: 'review', steps: [step('review', 'Review', 'running', 90)], agents: [agent({ id: 'reviewer-x', role: 'reviewer' })] }),
  ]), { now: NOW }))
  assert.deepEqual([b['A-W'].now, b['A-D'].now], [[], []])
  assert.deepEqual(b['A-R'].now.map((x) => [x.verb, x.target]), [['working', '']])
})

test('plans: new tokens of the last 24 hours per plan and model, shares add up to 100, quota windows with their age', () => {
  const hours = (h) => NOW - h * 3600 * S
  const recent = run('A-P1', { stage: 'review', agents: [
    used('a', 'implementer', 3000, { endedAt: hours(2) }),
    used('b', 'reviewer', 0, { model: 'claude-opus-4-8', status: 'running', startedAt: NOW - MIN, endedAt: undefined, tokens: undefined, liveTokens: { ...tok(1000), at: NOW } }),
    used('c', 'implementer', 9999, { endedAt: hours(25) }), // outside the window
  ] })
  const codex = run('A-P2', { stage: 'done', agents: [used('d', 'implementer', 500, { provider: 'codex', model: 'gpt-6.1-sol', endedAt: hours(1) })] })
  const old = run('A-P3', { stage: 'done', agents: [used('e', 'implementer', 777, { endedAt: hours(30), startedAt: hours(31) })] })
  const quota = { claude: { windows: [{ name: 'five_hour', usedPercent: 17, resetsAt: NOW + 1000 }, { name: 'seven_day', usedPercent: 33 }, { name: 'reset', usedPercent: 268, resetsAt: NOW - 1 }, { name: 'bad', usedPercent: 'x' }, { name: { toString: null }, usedPercent: 5 }, { name: '', usedPercent: 5 }, { name: 7, usedPercent: 5 }, null], at: hours(20) } }
  const { plans } = board(storeWith([recent, codex, old]), { now: NOW, readers: { quota: () => quota } })
  assert.deepEqual(plans[0], {
    name: 'Claude Max', provider: 'claude', new: 4000, runs: 1,
    models: [{ name: 'Sonnet 5.5', color: 'sonnet', new: 3000, pct: 75 }, { name: 'Opus 4.8', color: 'opus', new: 1000, pct: 25 }],
    windows: [{ name: 'five_hour', usedPercent: 17, resetsAt: NOW + 1000 }, { name: 'seven_day', usedPercent: 33 }], at: hours(20),
  })
  assert.deepEqual(plans[1], { name: 'ChatGPT Plus', provider: 'codex', new: 500, runs: 1, models: [{ name: 'GPT-6.1-sol', color: 'gpt', new: 500, pct: 100 }] }) // no codex entry: no windows
})

test('plans: shares of three models add up to 100, whatever the rounding', () => {
  const a = (id, model, n) => used(id, 'implementer', n, { model, endedAt: NOW - S })
  const { plans } = board(storeWith([run('A-P', { agents: [a('1', 'claude-opus-4-8', 100), a('2', 'claude-sonnet-5-5', 100), a('3', 'claude-haiku-4-5', 100)] })]), { now: NOW })
  assert.deepEqual(plans[0].models.map((m) => m.pct).sort(), [33, 33, 34])
})

test('plans: no quota reader, a reader that throws, or a malformed file gives plans with no windows; the board still works', () => {
  const store = storeWith([current()])
  for (const quota of [undefined, () => { throw new Error('disk') }, () => undefined, () => ({ claude: { windows: 'x', at: NOW } }), () => ({ claude: { windows: [{ name: 'a', usedPercent: 1 }] } }), () => ({ claude: null })]) {
    const b = board(store, { now: NOW, readers: quota ? { quota } : {} })
    assert.equal(b.plans.length, 2)
    assert.ok(b.plans.every((p) => !('windows' in p) && !('at' in p)))
    assert.equal(b.runs.length, 1)
  }
})

test('now: a conflict resolution step shows its implementer, and a run planning (no step) shows its planner as the Plan row', () => {
  const r = run('A-RS', { stage: 'implement', kind: 'resolve', steps: [step('resolve', 'Resolve the conflicts', 'running', 30)], agents: [agent({ id: 'implementer-x', role: 'implementer', effort: 'medium', startedAt: NOW - 29 * S, activity: 'Edit src/m.js' })] })
  const p = run('A-PL', { stage: 'plan', agents: [agent({ id: 'planner-x', role: 'planner', startedAt: NOW - 19 * S, activity: 'Read README.md' })] })
  const by = byId(board(storeWith([r, p]), { now: NOW }))
  assert.deepEqual(by['A-RS'].now.map((x) => [x.label, x.model, x.effort, x.verb, x.target]), [['Resolve the conflicts', 'Sonnet 5.5', 'medium', 'editing', 'src/m.js']])
  assert.deepEqual(by['A-PL'].now.map((x) => [x.label, x.model, x.verb, x.target]), [['Plan', 'Sonnet 5.5', 'reading', 'README.md']])
})

test('now: a shell argument is not a subcommand (echo hunter), and the legacy lines keep the tool name only', () => {
  const r = run('A-SH', { steps: [step('implement', 'Implement', 'running', 30)], agents: [agent({ startedAt: NOW - 29 * S, activity: 'Bash echo hunter' })] })
  const b = board(storeWith([r]), { now: NOW })
  assert.deepEqual(byId(b)['A-SH'].now.map((x) => [x.verb, x.target]), [['running', 'echo']])
  assert.ok(!JSON.stringify(b).includes('hunter'))
  assert.match(b.running[0].now, /· Bash$/)
})

test('now: a worker row has its role, its live log and its items; its own claim is never "met"', () => {
  const log = [{ at: NOW - 9 * S, verb: 'editing', target: 'src/a.js', item: 'AC2' }, { at: NOW - 2 * S, verb: 'testing', target: 'test/a.test.js', item: 'AC2' }]
  const todo = (content, status) => ({ content, status })
  const criteria = [1, 2, 3, 4].map((n) => ({ id: `AC${n}`, text: `criterion ${n}`, status: 'pending' }))
  const r = run('A-R1', {
    stage: 'repair', round: 2, criteria,
    history: [{ round: 1, review: 'x', items: ['ac:AC2', 'ac:AC3', 'ac:AC4'] }],
    steps: [step('repair', 'Repair', 'running', 30, undefined, { round: 2 })],
    agents: [agent({ role: 'repairer', startedAt: NOW - 29 * S, activity: 'todo_list', log, todos: [todo('AC2 fix a', 'completed'), todo('AC2 test a', 'in_progress'), todo('AC3 fix b', 'completed'), todo(`${SECRET} think`, 'pending')] })],
  })
  const b = board(storeWith([r]), { now: NOW })
  const [row] = byId(b)['A-R1'].now
  assert.deepEqual([row.agent, row.role, row.verb, row.target], ['implementer-x', 'repairer', 'testing', 'test/a.test.js'])
  assert.deepEqual(row.log, log)
  // AC1 was met by the review; AC2 is in work again; AC3 is only claimed; AC4 is still open
  assert.deepEqual(row.items.map((i) => [i.id, i.state]), [['AC1', 'met'], ['AC2', 'doing'], ['AC3', 'claimed'], ['AC4', 'open']])
  assert.ok(!JSON.stringify(b).includes(SECRET), 'the text of a todo never leaves, only the state of a known item')
})

test('now: a team task lists its Done-when lines, a tester its cases, a reviewer nothing', () => {
  const text = `## Goal\n${SECRET}\n\n## Real test\n- AC1 · web page 390x844 · input: open the cart · expected: ${SECRET}\n- AC1 · API · input: GET /cart · expected: 200\n`
  const r = run('A-T1', {
    stage: 'review', spec: { title: 't', text },
    tasks: [{ id: 'T2', title: 'Cart', state: 'running', done: ['totals update', 'tests pass'] }],
    steps: [step('implement', 'Implement', 'running', 90, undefined, { task: 'T2' }), step('tester', 'Real test', 'running', 90), step('review', 'Review', 'running', 90)],
    agents: [
      agent({ id: 'i', task: 'T2', todos: [{ content: 'T2.1 totals', status: 'completed' }] }),
      agent({ id: 't', role: 'tester', todos: [{ id: 'AC1#2', content: 'the API', status: 'in_progress' }] }),
      agent({ id: 'r', role: 'reviewer' }),
    ],
  })
  const b = board(storeWith([r]), { now: NOW })
  const [build, test_, review] = byId(b)['A-T1'].now
  assert.deepEqual(build.items, [{ id: 'T2.1', text: 'totals update', state: 'claimed' }, { id: 'T2.2', text: 'tests pass', state: 'todo' }])
  assert.deepEqual(test_.items, [{ id: 'AC1#1', text: 'web page 390x844 · open the cart', state: 'todo' }, { id: 'AC1#2', text: 'API · GET /cart', state: 'doing' }])
  assert.deepEqual([review.items, review.log], [[], []])
  assert.ok(!JSON.stringify(b).includes(SECRET))
})

test('runs: an engine that is gone without ending its run is stopped, not working: no live row, no rate, and a resume to copy', () => {
  const run = (executor) => ({ id: 'A-shop-7', goal: 'Fix the cart', repo: '/r/shop', stage: 'repair', createdAt: NOW - 9e5, updatedAt: NOW - 5e5, executor, steps: [{ key: 'repair', label: 'Repair', state: 'running', startedAt: NOW - 6e5 }], agents: [{ id: 'g1', role: 'repairer', model: 'claude-sonnet-5-5', status: 'running', startedAt: NOW - 6e5, liveTokens: 500 }] })
  const of = (executor, alive) => board(storeWith([run(executor)]), { now: NOW, readers: alive ? { alive } : {} }).runs[0]
  const dead = of({ pid: 42 }, (pid) => pid !== 42)
  assert.deepEqual([dead.now, dead.usage?.rate ?? null, dead.wait.message], [[], null, 'Ardhan, resume Work 7 (A-shop-7).'])
  for (const live of [of({ pid: 42 }, () => true), of({ pid: 42, endedAt: NOW }, () => false), of(undefined, () => false), of({ pid: 42 })]) assert.deepEqual([live.now.length, live.wait], [1, undefined])
})
