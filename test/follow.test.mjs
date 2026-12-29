import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { followLines, isEnd, nowLine, reviewDraftAtEnd, shortActivity, shortModel, stepCount } from '../src/follow.js'
import { renderReview, saveReview } from '../src/review.js'
import { activityOf, usageOf, agentActivityWriter, testFilesOf } from '../src/host.js'
import { Store, newRun } from '../src/store.js'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proofDir } from '../src/proof-report.js'

const base = (over = {}) => ({ id: 'A-1', goal: 'g', spec: { title: 'Fix sum' }, stage: 'implement', steps: [], agents: [], notes: [], history: [], usage: { input: 0, output: 0 }, ...over })

test('one line per step start and end, with model, effort and step N of M', () => {
  const t0 = Date.now()
  const a = base({ steps: [{ key: 'worktree', label: 'Worktree + deps', state: 'done', startedAt: t0, endedAt: t0 + 1000 }] })
  const b = base({
    steps: [...a.steps, { key: 'implement', label: 'Implement', state: 'running', startedAt: t0 + 2000 }],
    agents: [{ role: 'implementer', model: 'claude-sonnet-5-5', effort: 'high', startedAt: t0 + 2100, status: 'running' }],
  })
  const lines = followLines(a, b)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /▶ step 2 of 5: Implement · Sonnet 5\.5 · high$/)
  const c = base({ ...b, stage: 'checks', steps: [...a.steps, { ...b.steps[1], state: 'done', endedAt: t0 + 62_000 }] })
  assert.match(followLines(b, c)[0], /✔ Implement 1m00s$/)
  assert.match(nowLine(b), /still on step 2 of 5: Implement · Sonnet 5\.5 · high/)
})

test('the end says what the user must do; quiet notes are skipped', () => {
  const r = base({ stage: 'review', notes: [{ at: 1, text: 'worktree made' }] })
  const done = base({ ...r, stage: 'ready', execStartedAt: 1000, ready: { at: 61_000 }, notes: [...r.notes, { at: 2, text: 'cross-check: gpt-6.1-sol (quota 10%)' }], usage: { input: 49_500_000, output: 100_000, cacheRead: 48_000_000 } })
  const lines = followLines(r, done)
  assert.ok(lines.some((l) => /· cross-check: gpt-6\.1-sol/.test(l)))
  assert.match(lines.at(-1), /✅ READY · 1m00s · 1\.6M new tokens \(\+48\.0M cached\) · You: review, then approve the push\./)
  const blocked = base({ ...r, stage: 'blocked', blocked: { reason: 'no_progress', detail: 'nothing changed' } })
  assert.match(followLines(r, blocked).at(-1), /⛔ BLOCKED \(no_progress\): nothing changed · You: resume it yourself/)
})

test('READY: the main chat that started the run owns the real test; the line names no Orca tab and no needs-you chat', () => {
  const r = base({ stage: 'review' })
  const line = followLines(r, base({ ...r, stage: 'ready' })).at(-1)
  assert.match(line, /✅ READY .*You: review, then approve the push\. Real test: do it in the main chat that started this run\.$/)
  assert.doesNotMatch(line, /needs you|Orca tab/)
})

test('READY with a tester: the line ends with verify-the-proof only, no not-run count; no tester keeps the old text', () => {
  const r = base({ stage: 'review' })
  const tester = { head: 'abc', cases: { 'AC1#1': { status: 'pass' }, 'AC2#1': { status: 'not-run' }, 'AC3#1': { status: 'not-run' }, 'AC4#1': { status: 'fail' } } }
  const line = followLines(r, base({ ...r, stage: 'ready', tester })).at(-1)
  assert.ok(line.endsWith(`Real test: verify the tester's proof (${join(proofDir('A-1'), 'index.html')}).`), line)
  assert.doesNotMatch(line, /do it in the main chat|not-run cases|run only/)
  assert.match(followLines(r, base({ ...r, stage: 'ready', tester: { head: 'abc' } })).at(-1), /Real test: verify the tester's proof \(.*index\.html\)\.$/)
})

test('the tester step line names its agent: model and effort', () => {
  const t0 = Date.now()
  const a = base({ stage: 'review' })
  const b = base({ ...a, steps: [{ key: 'tester', label: 'Real test', state: 'running', startedAt: t0 }], agents: [{ role: 'tester', model: 'claude-sonnet-5-5', effort: 'medium', startedAt: t0 + 100, status: 'running' }] })
  assert.match(followLines(a, b)[0], /▶ step 1 of \d+: Real test · Sonnet 5\.5 · medium$/)
})

test('READY: review and resolve READY lines are unchanged and name no real test', () => {
  const r = base({ stage: 'review' })
  const review = followLines(r, base({ ...r, kind: 'review', review: { verdict: 'approve', findings: [] }, stage: 'ready' })).at(-1)
  assert.doesNotMatch(review, /Real test/)
  const resolve = followLines(r, base({ ...r, kind: 'resolve', resolve: { failing: [] }, stage: 'ready' })).at(-1)
  assert.doesNotMatch(resolve, /Real test/)
})

test('task state changes and model names', () => {
  const a = base({ tasks: [{ id: 'T1', state: 'running' }] })
  const b = base({ tasks: [{ id: 'T1', state: 'merged' }] })
  assert.match(followLines(a, b)[0], /T1 → merged/)
  assert.equal(shortModel('claude-opus-5-5'), 'Opus 5.5')
  assert.equal(shortModel('gpt-6.1-sol'), 'GPT-6.1-sol')
  assert.deepEqual(stepCount(base({ stage: 'review', steps: [{}, {}, {}] })), { at: 3, total: 4 })
})

test('what the agent does shows in the follow lines and the still-alive line', () => {
  const t0 = Date.now()
  const a = base({ steps: [] })
  const b = base({
    steps: [{ key: 'implement', label: 'Implement', state: 'running', startedAt: t0 - 5000 }],
    agents: [{ role: 'implementer', model: 'claude-sonnet-5-5', effort: 'high', startedAt: t0 - 5000, status: 'running', activity: 'Edit src/engine.js' }],
  })
  assert.match(followLines(a, b)[0], /▶ step 1 of 4: Implement · Sonnet 5\.5 · high · Edit src\/engine\.js$/)
  assert.match(nowLine(b), /still on step 1 of 4: Implement · Sonnet 5\.5 · high · 5s · Edit src\/engine\.js$/)
  b.agents[0].status = 'done' // an ended agent is not "doing" anything
  assert.doesNotMatch(nowLine(b), /Edit src/)
})

test('activityOf reads Claude, Hermes and Codex stream lines; other lines say nothing', () => {
  const j = (e) => JSON.stringify(e)
  assert.equal(activityOf(j({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'src/engine.js', old_string: 'a' } }] } })), 'Edit src/engine.js')
  assert.equal(activityOf(j({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\nnext' } }] } })), 'Bash npm test')
  assert.equal(activityOf(j({ type: 'assistant', message: { content: [{ type: 'text', text: 'tool_use' }] } })), null)
  assert.equal(activityOf(j({ type: 'tool_use', name: 'terminal', input: { command: 'git status' } })), 'terminal git status')
  assert.equal(activityOf(j({ type: 'tool_use', name: 'todo' })), 'todo')
  assert.equal(activityOf(j({ type: 'item.started', item: { type: 'command_execution', command: "/bin/bash -lc 'npm test'" } })), 'Bash npm test')
  assert.equal(activityOf(j({ type: 'item.started', item: { type: 'file_change', changes: [{ path: 'src/a.js', kind: 'update' }] } })), 'Edit src/a.js')
  assert.equal(activityOf(j({ type: 'item.completed', item: { type: 'command_execution', command: 'x' } })), null)
  assert.equal(activityOf(j({ type: 'text', text: 'hello' })), null)
  assert.equal(activityOf('tool_use {not json'), null)
})

test('the activity writer stores the newest activity, at most one write per second per agent', async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-act-')))
  const r = store.save(newRun(store, { sessionId: 's', repo: '/r', goal: 'g' }))
  store.update(r.id, (x) => { x.agents.push({ id: 'implementer-a', status: 'running' }, { id: 'reviewer-b', status: 'running' }) })
  let writes = 0
  const save = store.save.bind(store)
  store.save = (run) => { writes++; return save(run) }
  const onLine = agentActivityWriter(store)
  const line = (cmd) => JSON.stringify({ type: 'tool_use', name: 'Bash', input: { command: cmd } })
  const act = (id) => store.get(r.id).agents.find((a) => a.id === id).activity
  onLine(r.id, 'implementer-a', line('one'))
  onLine(r.id, 'implementer-a', line('two'))
  onLine(r.id, 'implementer-a', line('three'))
  onLine(r.id, 'reviewer-b', line('other'))
  assert.equal(writes, 2) // one per agent so far
  assert.equal(act('implementer-a'), 'Bash one')
  assert.equal(act('reviewer-b'), 'Bash other')
  await new Promise((res) => setTimeout(res, 1100))
  assert.equal(writes, 3) // the second's newest line, once
  assert.equal(act('implementer-a'), 'Bash three')
  onLine(r.id, 'implementer-a', 'not a tool line')
  onLine('A-gone', 'x', line('nobody')) // a run that is not in the store never throws
  await new Promise((res) => setTimeout(res, 50))
  assert.equal(writes, 3)
})

test('usageOf reads Claude assistant, Codex turn.completed and Hermes usage lines in the shape of a result; other lines say nothing', () => {
  const j = (e) => JSON.stringify(e)
  assert.deepEqual(usageOf(j({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 2, cache_creation_input_tokens: 40, cache_read_input_tokens: 10, output_tokens: 4 } } })),
    { by: 'claude', id: 'm1', t: { input: 52, output: 4, cacheRead: 10, cacheWrite: 40 } })
  assert.deepEqual(usageOf(j({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 } })),
    { by: 'codex', t: { input: 100, output: 7, cacheRead: 60, cacheWrite: 0 } })
  assert.deepEqual(usageOf(j({ type: 'usage', tokens: { input: 9, output: 3, cache_read: 4, cache_write: 1 }, timestamp: 't' })),
    { by: 'hermes', t: { input: 9, output: 3, cacheRead: 4, cacheWrite: 1 } })
  assert.equal(usageOf(j({ type: 'assistant', message: { usage: { output_tokens: 4 } } })), null) // no message id: it cannot be counted once
  assert.equal(usageOf(j({ type: 'text', text: 'usage' })), null)
  assert.equal(usageOf('usage {not json'), null)
  assert.equal(usageOf(j({ type: 'usage', tokens: { input: 'x' } }))?.t.input, 0) // a bad number is 0, never NaN
})

test('the usage writer keeps liveTokens: Claude once per message id, Codex summed, Hermes newest total; at most once a second', async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-live-')))
  const r = store.save(newRun(store, { sessionId: 's', repo: '/r', goal: 'g' }))
  const ids = ['claude-a', 'codex-b', 'hermes-c', 'hermes-quiet', 'done-d', 'ended-e']
  store.update(r.id, (x) => { for (const id of ids) x.agents.push({ id, status: 'running' }); x.agents[4].tokens = { input: 1, output: 1 }; x.agents[5].status = 'done' })
  let writes = 0
  const save = store.save.bind(store)
  store.save = (run) => { writes++; return save(run) }
  const onLine = agentActivityWriter(store)
  const j = (e) => JSON.stringify(e)
  const claude = (id, out) => j({ type: 'assistant', message: { id, usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: out } } })
  const codex = j({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 } })
  const hermes = (n) => j({ type: 'usage', tokens: { input: n, output: n / 10, cache_read: n / 2, cache_write: 0 }, timestamp: 't' })
  const live = (id) => store.get(r.id).agents.find((a) => a.id === id).liveTokens
  onLine(r.id, 'claude-a', claude('m1', 2))
  onLine(r.id, 'codex-b', codex)
  onLine(r.id, 'hermes-c', hermes(100))
  onLine(r.id, 'hermes-quiet', j({ type: 'text', text: 'hello' })) // no usage line: nothing written
  onLine(r.id, 'done-d', hermes(100))
  onLine(r.id, 'ended-e', hermes(100))
  assert.equal(writes, 3) // one per agent that has a number; done-d and ended-e are looked at and left alone: not even saved
  assert.deepEqual({ ...live('claude-a'), at: undefined }, { input: 16, output: 2, cacheRead: 10, cacheWrite: 5, at: undefined })
  assert.ok(Math.abs(live('claude-a').at - Date.now()) < 5000)
  onLine(r.id, 'claude-a', claude('m1', 9)) // the same message again: its last usage replaces the first
  onLine(r.id, 'claude-a', claude('m2', 1)) // a new message adds
  onLine(r.id, 'codex-b', codex)
  onLine(r.id, 'hermes-c', hermes(300)) // a running total: replaces
  assert.equal(writes, 3) // inside the second: held
  await new Promise((res) => setTimeout(res, 1100))
  assert.equal(writes, 6)
  assert.deepEqual({ ...live('claude-a'), at: undefined }, { input: 32, output: 10, cacheRead: 20, cacheWrite: 10, at: undefined })
  assert.deepEqual({ ...live('codex-b'), at: undefined }, { input: 200, output: 14, cacheRead: 120, cacheWrite: 0, at: undefined })
  assert.deepEqual({ ...live('hermes-c'), at: undefined }, { input: 300, output: 30, cacheRead: 150, cacheWrite: 0, at: undefined })
  assert.equal(live('hermes-quiet'), undefined)
  assert.equal(live('done-d'), undefined) // it has its final tokens
  assert.equal(live('ended-e'), undefined) // not running
  onLine('A-gone', 'x', hermes(1)) // a run that is not in the store never throws
})

test('the usage writer: finish() returns the newest total and cancels the pending write; an ended agent is never saved again', async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-live-')))
  const r = store.save(newRun(store, { sessionId: 's', repo: '/r', goal: 'g' }))
  store.update(r.id, (x) => { x.agents.push({ id: 'a', status: 'running' }, { id: 'b', status: 'running' }) })
  let writes = 0
  const save = store.save.bind(store)
  store.save = (run) => { writes++; return save(run) }
  const onLine = agentActivityWriter(store)
  const claude = (id, out) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 1, output_tokens: out } } })
  onLine(r.id, 'a', claude('m1', 2)) // written now
  onLine(r.id, 'a', claude('m2', 5)) // inside the second: held in the timer
  assert.equal(writes, 1)
  assert.deepEqual(onLine.finish(r.id, 'a'), { input: 2, output: 7, cacheRead: 0, cacheWrite: 0 }) // both messages, not the stored first
  assert.equal(onLine.finish(r.id, 'a'), undefined) // forgotten
  // an agent that ends while its write is pending is not saved by the timer, so `updatedAt` stays
  onLine(r.id, 'b', claude('m1', 1))
  onLine(r.id, 'b', claude('m2', 1))
  const before = writes
  store.update(r.id, (x) => { x.agents[1].status = 'done'; x.agents[1].tokens = { input: 2, output: 2 } })
  const stamp = store.get(r.id).updatedAt
  await new Promise((res) => setTimeout(res, 1100))
  assert.equal(writes, before + 1) // only our own update: the timers of a (cancelled) and b (ended) saved nothing
  assert.equal(store.get(r.id).updatedAt, stamp)
  assert.equal(store.get(r.id).agents[0].liveTokens.output, 2) // a's stored count is the first write: the held one never landed
})

test('shortActivity keeps a chat line short: a shell command shrinks to its program, a long target is cut', () => {
  const sha = 'ac04c916b6db7f99f48b93c0fb689c1aa9bbdbef'
  assert.equal(shortActivity(`terminal rtk git status --short; rtk git log --oneline -5; rtk git diff ${sha} --stat`), 'terminal git status')
  assert.equal(shortActivity(`terminal rtk git --no-pager diff ${sha} -- apps/web/src/views/Login.vue`), 'terminal git diff')
  assert.equal(shortActivity(`terminal cd apps/web && cat package.json | rtk grep -A8 '"scripts"'`), 'terminal cat')
  assert.equal(shortActivity('Bash CI=1 npm test -- --watch=false'), 'Bash npm test')
  assert.equal(shortActivity('Bash curl -H "Authorization: Bearer x" https://x.test'), 'Bash curl')
  assert.equal(shortActivity('Edit src/engine.js'), 'Edit src/engine.js')
  assert.equal(shortActivity('search_files .'), 'search_files .')
  assert.equal(shortActivity('todo'), 'todo')
  assert.equal(shortActivity(`Read ${'a/'.repeat(40)}x.js`), `Read ${'a/'.repeat(40).slice(0, 59)}…`)
})

test('a changed live activity gets its own line, at most one per agent per minute', () => {
  const t0 = Date.now()
  const seen = new Map()
  const at = (s, activity, over = {}) => base({
    steps: [{ key: 'implement', label: 'Implement', state: 'running', startedAt: t0 }],
    agents: [{ id: 'impl-1', role: 'implementer', model: 'claude-sonnet-5-5', effort: 'high', startedAt: t0, status: 'running', activity, ...over }],
  })
  const look = (prev, run, sec) => followLines(prev, run, { now: t0 + sec * 1000, seen })
  const r0 = at(0, 'Edit a.js')
  assert.match(look(undefined, r0, 0).at(-1), /▶ step 1 of 4: Implement · Sonnet 5\.5 · high · Edit a\.js$/) // shown with the step line
  assert.deepEqual(look(r0, r0, 3), []) // unchanged: nothing
  const r1 = at(0, 'Bash npm test')
  assert.deepEqual(look(r0, r1, 20), []) // changed, but the last line for this agent is younger than a minute
  const lines = look(r1, r1, 61) // the minute is over: the newest activity shows once
  assert.equal(lines.length, 1)
  assert.match(lines[0], /… Implement · Bash npm test$/)
  assert.deepEqual(look(r1, r1, 70), [])
  const r2 = at(0, 'Edit b.js')
  assert.deepEqual(look(r1, r2, 100), []) // 39s after the last line
  assert.match(look(r2, r2, 125)[0], /… Implement · Edit b\.js$/)
  // another agent has its own minute; an ended agent says nothing
  const two = base({ ...r2, agents: [...r2.agents, { id: 'rev-1', role: 'reviewer', startedAt: t0, status: 'running', activity: 'Read x.js' }] })
  assert.match(look(r2, two, 126).join('\n'), /… reviewer · Read x\.js/)
  assert.deepEqual(look(two, at(0, 'Edit c.js', { status: 'done' }), 300), [])
})

test('a remote_diverged pause says to reconcile the branch, not to wait for a usage limit', async () => {
  const { statusText } = await import('../bin/ardhan.mjs')
  const { statusView } = await import('../src/status.js')
  const { mrBody } = await import('../src/forge.js')
  const r = base({ stage: 'implement' })
  const paused = base({ stage: 'paused', checks: {}, worktree: { path: '/wt/x', branch: 'feat/x-1234' }, paused: { reason: 'remote_diverged', detail: 'origin/feat/x-1234 and the run branch each have commits the other lacks', at: 1 } })
  const lines = followLines(r, paused)
  assert.match(lines.at(-1), /PAUSED: origin\/feat\/x-1234 and the run branch .* merge or rebase in \/wt\/x, then \/ardhan resume/)
  assert.doesNotMatch(lines.at(-1), /undefined|usage limit/)
  assert.match(statusText(paused), /paused: origin\/feat\/x-1234 .* — merge or rebase in \/wt\/x, then \/ardhan resume/)
  assert.doesNotMatch(statusText(paused), /paused: undefined|usage limit/)
  assert.equal(statusView(paused, { now: Date.now() }).at(-1), 'You: merge or rebase in /wt/x, then /ardhan resume')
  assert.doesNotMatch(mrBody(paused, { final: false }), /usage limit/)
})

test('ardhan status of a stopped run shows where the work was left, on its own line', async () => {
  const { statusText } = await import('../bin/ardhan.mjs')
  const state = 'Stopped at repair round 2: worktree /wt/x, branch feat/x-1234, HEAD abc1234, uncommitted: partial.js. Nothing else runs.'
  const stopped = base({ stage: 'cancelled', checks: {}, worktree: { path: '/wt/x', branch: 'feat/x-1234' }, blocked: { reason: 'cancelled', detail: 'stopped by you', state }, notes: [{ at: 1, text: 'retro: a lesson' }] })
  const lines = statusText(stopped).split('\n')
  assert.ok(lines.includes('stopped: cancelled — stopped by you'))
  assert.ok(lines.includes(state)) // its own line, not cut by the retro note that replaces `last:`
  const plain = statusText(base({ stage: 'blocked', checks: {}, blocked: { reason: 'no_progress', detail: 'nothing changed' } }))
  assert.doesNotMatch(plain, /Stopped at|undefined/)
})

test('a finished review ends with the review line and its draft, and the draft counts as shown', () => {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-follow-rv-'))
  const store = new Store()
  const result = { verdict: 'request_changes', summary: 'S.', top_risk: 'r', lenses_run: [], not_checked: [], prior: [], before_merge: [], findings: [{ id: 'B1', severity: 'B', title: 'Bad', confidence: 'suspected', lenses: [], file: 'a.js', line: 3, evidence: 'e', root_cause: 'c', impact: 'i', fix: 'f' }] }
  const rendered = renderReview(result, { round: 1, execution: { rows: [] }, run: 'A-rv' })
  const saved = saveReview('A-rv', { runId: 'A-rv', round: 1, mr: { iid: 7, webUrl: 'https://x/mr/7' }, result, execution: { rows: [] }, rendered })
  const running = base({ id: 'A-rv', kind: 'review', stage: 'review' })
  const ready = store.save({ ...running, stage: 'ready', review: { verdict: 'request_changes', counts: { B: 1, H: 0, M: 0 } } })
  assert.match(followLines(running, ready).at(-1), /✅ REVIEW READY · request_changes · B 1 H 0 M 0 · You: read the draft below, then say yes to post or tell me what to change\.$/)
  assert.equal(ready.reviewShownAt, undefined)
  const text = reviewDraftAtEnd(ready, store)
  assert.ok(text.includes(saved.sha256.slice(0, 12)) && text.includes('### B1 — Bad')) // the review-preview text
  assert.ok(store.get('A-rv').reviewShownAt > 0)
  assert.equal(store.get('A-rv').reviewShownSha256, saved.sha256) // /ardhan review yes posts exactly this draft
  // no draft shown for an implement run, a review that is not ready, or one without a saved draft
  assert.equal(reviewDraftAtEnd({ ...ready, kind: 'implement' }, store), null)
  assert.equal(reviewDraftAtEnd({ ...ready, stage: 'review' }, store), null)
  assert.equal(reviewDraftAtEnd({ ...ready, id: 'A-none' }, store), null)
})

test('the end of a blocked or stopped review says to start it again with its ref, never resume; a build run says to resume on its own when the answer is already settled', () => {
  const r = base({ kind: 'review', reviewOf: { iid: 7, ref: 'https://gitlab.example.com/g/p/-/merge_requests/7' }, stage: 'review' })
  const blocked = followLines(r, { ...r, stage: 'blocked', blocked: { reason: 'error', detail: 'the reviewer did not answer' } }).at(-1)
  assert.match(blocked, /⛔ BLOCKED \(error\): the reviewer did not answer · You: start it again with ardhan review 'https:\/\/gitlab\.example\.com\/g\/p\/-\/merge_requests\/7'\.$/)
  assert.doesNotMatch(blocked, /resume/)
  const stopped = followLines(r, { ...r, stage: 'cancelled' }).at(-1)
  assert.match(stopped, /■ cancelled · You: start it again with ardhan review 'https:\/\/gitlab\.example\.com\/g\/p\/-\/merge_requests\/7'\.$/)
  const build = base({ stage: 'review' })
  assert.match(followLines(build, { ...build, stage: 'blocked', blocked: { reason: 'x', detail: 'y' } }).at(-1), /You: resume it yourself with a note when the approved spec, the user's earlier words or a setup fix already settle it; ask the user only for a real choice\.$/)
  assert.doesNotMatch(followLines(build, { ...build, stage: 'cancelled' }).at(-1), /You:/)
})

test('a rewound adopted branch pause says to drop the commits locally or push them, in every view', async () => {
  const { statusText } = await import('../bin/ardhan.mjs')
  const { statusView } = await import('../src/status.js')
  const r = base({ stage: 'implement' })
  const paused = base({ stage: 'paused', checks: {}, worktree: { path: '/wt/x', branch: 'feat/x-1234' }, paused: { reason: 'remote_diverged', rewound: true, detail: 'origin/feat/x-1234 was rewound or force-pushed: it no longer has abc', at: 1 } })
  const advice = 'drop the commits locally in /wt/x or push them yourself, then /ardhan resume'
  assert.ok(followLines(r, paused).at(-1).endsWith(`You: ${advice}.`))
  assert.match(statusText(paused), new RegExp(`— ${advice}`))
  assert.equal(statusView(paused, { now: Date.now() }).at(-1), `You: ${advice}`)
  assert.doesNotMatch(statusText(paused), /merge or rebase/)
})

test('parallel specialist review steps each show their own agent, model and effort', () => {
  const t0 = Date.now()
  const steps = [['review', 'Review', 'reviewer', 'claude-opus-5-5'], ['review-security', 'Security review', 'security-reviewer', 'claude-opus-5-5'],
    ['review-ui', 'UI review', 'ui-reviewer', 'claude-sonnet-5-5'], ['review-ux', 'UX review', 'ux-reviewer', 'claude-sonnet-5-5']]
  const run = base({
    steps: steps.map(([key, label]) => ({ key, label, state: 'running', startedAt: t0 })),
    agents: steps.map(([, , role, model]) => ({ role, model, effort: 'high', startedAt: t0 + 100, status: 'running' })),
  })
  const lines = followLines(undefined, run).filter((l) => /▶/.test(l))
  assert.match(lines[0], /Review · Opus 5\.5 · high$/)
  assert.match(lines[1], /Security review · Opus 5\.5 · high$/)
  assert.match(lines[2], /UI review · Sonnet 5\.5 · high$/)
  assert.match(lines[3], /UX review · Sonnet 5\.5 · high$/)
})

test('READY with a learn block: its lines follow the READY line with no timestamp; none or blank is byte-identical; review READY ignores it', () => {
  const r = base({ stage: 'review' })
  const ready = base({ ...r, stage: 'ready', execStartedAt: 1000, ready: { at: 61_000 }, usage: { input: 49_500_000, output: 100_000, cacheRead: 48_000_000 } })
  const without = followLines(r, ready)
  const block = 'New in shop-app (MR !9):\n• Staff sign-in\n• Reports\nSee it: learn serve fly'
  const lines = followLines(r, { ...ready, learn: block })
  assert.deepEqual(lines.slice(0, without.length), without)
  assert.match(lines[without.length - 1], /✅ READY/)
  assert.deepEqual(lines.slice(without.length), ['New in shop-app (MR !9):', '• Staff sign-in', '• Reports', 'See it: learn serve fly'])
  assert.deepEqual(followLines(r, { ...ready, learn: '' }), without)
  assert.deepEqual(followLines(r, { ...ready, learn: undefined }), without)
  const review = base({ ...r, kind: 'review', review: { verdict: 'approve', findings: [] }, stage: 'ready' })
  assert.deepEqual(followLines(r, { ...review, learn: block }), followLines(r, review))
})

test('an old READY of a resumed run is not an end while its executor lives: no block of the earlier round, and the repair\'s READY prints even when the stage never looked different', () => {
  const block = (n) => `New in shop-app (MR !9):\n• Round ${n}`
  const yes = { alive: () => true }
  const first = base({ stage: 'ready', execStartedAt: 1000, ready: { at: 61_000 }, learn: block(1) })
  const resumed = { ...first, execStartedAt: 100_000, outcome: null, executor: { pid: 123 } } // `ardhan resume --note` returned; the executor has not moved the stage yet
  assert.equal(isEnd(first), true)
  assert.equal(isEnd(resumed, yes), false)
  const lines = followLines(undefined, resumed, yes)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /following .* now: ready$/)
  assert.ok(!lines.join('\n').includes('Round 1') && !lines.join('\n').includes('READY'))
  const again = { ...resumed, ready: { at: 160_000 }, outcome: 'READY', learn: block(2) } // the repair's READY, seen at the next poll with the stage still `ready`
  assert.equal(isEnd(again, yes), true)
  const out = followLines(resumed, again, yes)
  assert.match(out.find((l) => /✅ READY/.test(l)), /✅ READY/)
  assert.deepEqual(out.slice(-2), ['New in shop-app (MR !9):', '• Round 2'])
})

test('an old READY ends the follow once its resume executor is gone: dead pid, endedAt, or no executor; the READY and its learn block print once', () => {
  const learn = 'New in shop-app (MR !9):\n• Round 1'
  const stale = base({ stage: 'ready', execStartedAt: 100_000, ready: { at: 61_000 }, learn })
  const alive = { alive: () => true }
  const dead = { alive: () => false }
  const running = { ...stale, executor: { pid: 123 } }
  const readyLines = (ls) => ls.filter((l) => /✅ READY/.test(l))
  // pid dead: the same record that was not an end a poll ago is the end now, printed once
  assert.equal(isEnd(running, alive), false)
  assert.equal(isEnd(running, dead), true)
  const out = followLines(running, running, dead)
  assert.equal(readyLines(out).length, 1)
  assert.deepEqual(out.slice(-2), ['New in shop-app (MR !9):', '• Round 1'])
  assert.equal(readyLines(followLines(undefined, running, dead)).length, 1) // a first look prints it too
  // endedAt set (pid may be alive, even reused), or no executor at all
  const ended = { ...stale, executor: { pid: 123, endedAt: 150_000 } }
  assert.equal(isEnd(ended, alive), true)
  assert.equal(readyLines(followLines(running, ended, alive)).length, 1)
  assert.equal(isEnd(stale, alive), true)
  assert.equal(readyLines(followLines(undefined, stale, alive)).length, 1)
})

test('a fresh READY never looks up the executor pid', () => {
  const boom = { alive: () => { throw new Error('alive must not be called') } }
  const r = base({ stage: 'review' })
  const ready = base({ ...r, stage: 'ready', execStartedAt: 1000, ready: { at: 61_000 }, executor: { pid: 123 } })
  assert.equal(isEnd(ready, boom), true)
  assert.match(followLines(r, ready, boom).join('\n'), /✅ READY/)
})

// ---------------------------------------------------------------- a run that waits on the main chat's real test

const waiting = (over = {}) => base({
  stage: 'review', execStartedAt: 1000, mainChat: { head: 'abc', cases: ['AC1#2'], at: 5000 }, outcome: 'WAITING',
  tester: { head: 'abc', cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'not-run' } } }, ...over,
})

test('waiting on the main chat: one line names the not-run count, the proof page and the proof-report step; follow ends; no READY', () => {
  const running = base({ stage: 'review', execStartedAt: 1000 }) // the same stage: `review` → `review`
  const lines = followLines(running, waiting(), { now: 1_000_000 })
  const text = `[${new Date(1_000_000).toTimeString().slice(0, 5)}] ⏳ WAITING ON MAIN CHAT · run 1 not-run cases (${join(proofDir('A-1'), 'index.html')}), then record them with ardhan proof-report A-1 --manifest ${join(proofDir('A-1'), 'manifest.json')}`
  assert.deepEqual(lines, [text])
  assert.ok(!lines.join('\n').includes('READY'))
  assert.equal(isEnd(waiting()), true)
  assert.equal(isEnd(running), false)
})

test('waiting on the main chat: the line comes once, not again while the run keeps waiting', () => {
  assert.deepEqual(followLines(waiting(), waiting({ notes: [{ at: 2, text: 'x' }] })), [])
  assert.equal(followLines(undefined, waiting()).filter((l) => /WAITING ON MAIN CHAT/.test(l)).length, 1, 'a first look at a waiting run says it too')
})

test('waiting on the main chat: a failed case names the count and ardhan resume with a note, not the proof-report step', () => {
  const failed = waiting({ proofCounts: { head: 'abc', pass: 1, fail: 1, 'not-run': 0 } })
  const line = followLines(base({ stage: 'review' }), failed).at(-1)
  assert.match(line, /⏳ WAITING ON MAIN CHAT · fix the 1 failed real-test case\(s\) .*, then ardhan resume A-1 --note "…"/)
  assert.doesNotMatch(line, /proof-report|READY/)
})

test('waiting on the main chat: a failed and a not-run case name both counts, the proof-report step first; a moved branch names resume', () => {
  const both = waiting({ proofCounts: { head: 'abc', pass: 1, fail: 1, 'not-run': 1 } })
  const line = followLines(base({ stage: 'review' }), both).at(-1)
  assert.match(line, /⏳ WAITING ON MAIN CHAT · run 1 not-run cases \(.*index\.html\) and record them with ardhan proof-report A-1 --manifest \S+, then fix the 1 failed real-test case\(s\) and resume with ardhan resume A-1 --note "…"$/)
  const moved = waiting({ mainChat: { head: 'abc', cases: [], movedTo: 'def', at: 5000 }, proofCounts: { head: 'abc', pass: 2, fail: 0, 'not-run': 0 } })
  assert.match(followLines(base({ stage: 'review' }), moved).at(-1), /⏳ WAITING ON MAIN CHAT · the branch moved after the proof: ardhan resume A-1 --note "…"/)
  assert.doesNotMatch(followLines(base({ stage: 'review' }), moved).at(-1), /proof-report/)
})

test('waiting on the main chat: the counts follow the proof report the main chat recorded for the waiting head', () => {
  const recorded = waiting({ proofCounts: { head: 'abc', pass: 1, fail: 0, 'not-run': 3 } })
  assert.match(followLines(base({ stage: 'review' }), recorded).at(-1), /run 3 not-run cases/)
  const other = waiting({ proofCounts: { head: 'other', pass: 2, fail: 0, 'not-run': 0 } }) // another head: the tester's own state counts
  assert.match(followLines(base({ stage: 'review' }), other).at(-1), /run 1 not-run cases/)
})

test('a review or resolve run at `review` with a mainChat field is no wait; the step count has no step ahead while waiting', () => {
  assert.equal(isEnd(waiting({ kind: 'review' })), false)
  assert.equal(stepCount(waiting()).total, stepCount(waiting()).at)
  assert.ok(stepCount(base({ stage: 'review' })).total > stepCount(base({ stage: 'review' })).at)
})

test('testFilesOf names only test files that exist inside a worktree, and only for a command that runs tests', () => {
  const wt = mkdtempSync(join(tmpdir(), 'ardhan-wt-'))
  mkdirSync(join(wt, 'web', 'src'), { recursive: true })
  mkdirSync(join(wt, 'test'))
  for (const f of ['test/a.test.mjs', 'test/b.test.mjs', 'web/src/c.spec.ts', 'test_d.py', 'e_test.go']) writeFileSync(join(wt, f), '')
  const cases = [
    ['node --test test/a.test.mjs', 'test/a.test.mjs'],
    ['TOKEN=hunter2 npx vitest run test/a.test.mjs test/b.test.mjs', 'test/a.test.mjs +1'],
    [`cd ${wt}/web && npx vitest src/c.spec.ts | tail -5`, 'web/src/c.spec.ts'],
    ['python -m pytest test_d.py', 'test_d.py'],
    ['npm test', ''],
    ['cat test/a.test.mjs', ''],
    ['git add test test/a.test.mjs', ''],
    ['node --test test/hunter2.test.mjs', ''], // no such file: the word stays private
    ['node --test ../../outside.test.mjs', ''],
    ['', ''],
  ]
  for (const [command, want] of cases) assert.equal(testFilesOf(command, [wt]), want, command)
  assert.equal(testFilesOf('node --test test/a.test.mjs', []), '')
})

test('the activity writer keeps a safe log and the todo list: every call of a burst, the item in work, no command text, at most 30 lines', async () => {
  const wt = mkdtempSync(join(tmpdir(), 'ardhan-wt-'))
  mkdirSync(join(wt, 'test'))
  writeFileSync(join(wt, 'test', 'sum.test.mjs'), '')
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-log-')))
  const r = store.save({ ...newRun(store, { sessionId: 's', repo: '/r', goal: 'g' }), worktree: { path: wt } })
  store.update(r.id, (x) => { x.agents.push({ id: 'impl', role: 'implementer', status: 'running' }, { id: 'done', status: 'done' }) })
  const onLine = agentActivityWriter(store)
  // the shapes `hermes chat --format stream-json` prints
  const use = (name, input) => onLine(r.id, 'impl', JSON.stringify({ type: 'tool_use', name, tool_call_id: 'c', input, timestamp: 1 }))
  const impl = () => store.get(r.id).agents[0]
  use('tool_search', { queries: ['todo'] })
  use('todo_list', { merge: false, todos: [{ id: 'AC1', content: 'AC1 add sum', status: 'in_progress' }, { id: 'AC2', content: 'AC2 test it', status: 'pending' }] })
  use('read_file', { path: join(wt, 'src', 'sum.js') })
  use('read_file', { path: join(wt, 'src', 'sum.js'), offset: 200 }) // the same thing again: one line
  use('terminal', { command: 'curl -H "Authorization: Bearer hunter2" https://x' })
  use('todo_list', { merge: true, todos: [{ id: 'AC1', content: 'AC1 add sum', status: 'completed' }, { id: 'AC2', content: 'AC2 test it', status: 'in_progress' }] })
  use('terminal', { command: `cd ${wt} && KEY=hunter2 node --test test/sum.test.mjs` })
  onLine(r.id, 'done', JSON.stringify({ type: 'tool_use', name: 'read_file', input: { path: 'x' } }))
  await new Promise((res) => setTimeout(res, 1100))
  assert.deepEqual(impl().log.map(({ at, ...x }) => x), [
    { verb: 'reading', target: 'src/sum.js', item: 'AC1' }, { verb: 'running', target: 'curl', item: 'AC1' }, { verb: 'testing', target: 'test/sum.test.mjs', item: 'AC2' },
  ])
  assert.ok(impl().log.every((x) => Number.isFinite(x.at)))
  assert.deepEqual(impl().todos.map((t) => [t.id, t.status]), [['AC1', 'completed'], ['AC2', 'in_progress']])
  assert.ok(!JSON.stringify(impl().log).includes('hunter2'))
  assert.equal(store.get(r.id).agents[1].log, undefined) // an ended agent is not rewritten
  for (let i = 0; i < 45; i++) use('write_file', { path: `f${i}.js`, content: 'x' })
  await new Promise((res) => setTimeout(res, 1100))
  assert.deepEqual([impl().log.length, impl().log[0].target, impl().log.at(-1).target], [30, 'f15.js', 'f44.js'])
})
