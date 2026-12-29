import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { clockDay } from '../src/follow.js'
import { statusView } from '../src/status.js'
import { statusText } from '../bin/ardhan.mjs'
import { proofDir } from '../src/proof-report.js'
import { join } from 'node:path'

const NOW = 1_800_000_000_000
const S = 1000
const step = (key, label, state, ago, took, extra = {}) => ({ key, label, state, startedAt: NOW - ago * S, ...(took === undefined ? {} : { endedAt: NOW - (ago - took) * S }), ...extra })
const agent = (over = {}) => ({ id: 'implementer-x', role: 'implementer', model: 'claude-sonnet-5-5', effort: 'high', status: 'running', startedAt: NOW - 89 * S, ...over })
const base = (over = {}) => ({ id: 'A-1', goal: 'g', spec: { title: 'Fix sum' }, stage: 'implement', steps: [], agents: [], notes: [], history: [], usage: { input: 0, output: 0 }, execStartedAt: NOW - 120 * S, updatedAt: NOW, ...over })
// a finished run with the given minutes per step kind
const finished = (id, impl, checks, review, stage = 'done') => ({ id, stage, steps: [step('implement', 'Implement', 'done', 0, impl * 60), step('check:unit', 'unit', 'done', 0, checks * 60), step('check:lint', 'lint', 'done', 0, 0), step('review', 'Review', 'done', 0, review * 60)] })
const clock = (t) => new Date(t).toTimeString().slice(0, 5)

test('a running solo run: now first, step N of M, time left from finished runs, one You: line', () => {
  const run = base({
    steps: [step('worktree', 'Worktree + deps', 'done', 120, 5), step('implement', 'Implement', 'running', 90)],
    agents: [agent({ activity: 'Edit src/engine.js' })],
  })
  const history = [finished('H1', 3, 1, 2), finished('H2', 5, 1, 2), { ...finished('H3', 60, 60, 60), stage: 'blocked' }, run]
  const lines = statusView(run, { now: NOW, history })
  assert.deepEqual(lines, [
    '▶ NOW  Implement · Sonnet 5.5 · high · 1m30s · Edit src/engine.js',
    // implement median 4m - 1m30s elapsed + checks 1m (the lint step took 0) + review 2m = 5m30s → ×0.7 .. ×1.5
    'A-1 · Fix sum · step 2 of 5 · 2m00s · ~3–9m left',
    '✔ 1 Worktree + deps  5s',
    '▶ 2 Implement  Sonnet 5.5 · high  1m30s',
    'tokens: 0 new (out 0), 0 cached',
    'You: nothing',
  ])
  assert.ok(lines.every((l) => !l.includes('\x1b')), 'no colour codes')
})

test('no finished runs: time left unknown; a finished agent shows no activity', () => {
  const run = base({
    steps: [step('implement', 'Implement', 'running', 30)],
    agents: [agent({ status: 'done', activity: 'Edit old.js', startedAt: NOW - 30 * S })],
  })
  const lines = statusView(run, { now: NOW, history: [] })
  assert.match(lines[1], /· time left unknown$/)
  assert.equal(lines[0], '▶ NOW  Implement · Sonnet 5.5 · high · 30s')
})

test('between steps and before the start: the stage is named, the human is told what to do', () => {
  assert.equal(statusView(base({ stage: 'approve', execStartedAt: undefined }), { now: NOW })[0], '▶ NOW  Spec ready, waiting for your yes')
  assert.equal(statusView(base({ stage: 'approve', execStartedAt: undefined }), { now: NOW }).at(-1), 'You: approve the spec')
  const asking = statusView(base({ stage: 'approve', execStartedAt: undefined, questions: ['a?', 'b?'], questionsShownAt: NOW }), { now: NOW })
  assert.equal(asking[0], '▶ NOW  Waiting for your answers to the open questions')
  assert.equal(asking.at(-1), 'You: answer the 2 questions')
  assert.equal(statusView(base({ stage: 'approve', execStartedAt: undefined, questions: [] }), { now: NOW }).at(-1), 'You: approve the spec', 'no open question: the usual line')
  const mid = statusView(base({ stage: 'checks', stageAt: NOW - 3 * S }), { now: NOW })
  assert.equal(mid[0], '▶ NOW  Running checks · 3s')
})

test('more than 7 steps fold into one line; a repair shows the repair line', () => {
  const steps = Array.from({ length: 9 }, (_, i) => step('check:unit', `Check ${i + 1}`, 'done', 100 - i * 10, 5))
  steps.push(step('repair', 'Repair round 2', 'running', 20))
  const run = base({
    stage: 'repair', round: 2, steps, ladder: { rung: 'debug', fingerprint: 'x' }, history: [{ round: 1 }],
    agents: [agent({ id: 'repairer-x', role: 'repairer', startedAt: NOW - 19 * S, activity: 'Bash npm test' })],
  })
  const lines = statusView(run, { now: NOW })
  assert.equal(lines[2], '… 3 earlier steps done')
  assert.equal(lines.filter((l) => /^[✔▶·✖] \d+ /.test(l)).length, 7)
  assert.match(lines[3], /^✔ 4 Check 4  /)
  assert.equal(lines[9], '▶ 10 Repair round 2  Sonnet 5.5 · high  20s')
  assert.match(lines[0], /^▶ NOW  Repair round 2 · Sonnet 5\.5 · high · 20s · Bash npm test$/)
  assert.match(lines[1], /step 10 of 13 \(\+1 repair\)/)
  assert.equal(lines.at(-2), 'Repairs 1 of 5 · next: debug')
  assert.equal(lines.at(-3), 'tokens: 0 new (out 0), 0 cached')
})

test('a team run: one line per task above 3 tasks, one line for 3 or fewer', () => {
  const tasks = [
    { id: 'T1', state: 'merged' },
    { id: 'T2', state: 'running', stage: 'implement', round: 1, agents: ['implementer-t2-x'] },
    { id: 'T3', state: 'blocked', blocked: { reason: 'no_change' } },
    { id: 'T4', state: 'pending' },
  ]
  const run = base({
    tasks,
    steps: [step('implement', 'Implement', 'running', 40, undefined, { task: 'T2' })],
    agents: [agent({ id: 'implementer-t2-x', task: 'T2', startedAt: NOW - 39 * S, activity: 'Bash npm test' })],
  })
  const lines = statusView(run, { now: NOW })
  assert.equal(lines[0], '▶ NOW  T2 Implement · Sonnet 5.5 · high · 40s · Bash npm test')
  assert.deepEqual(lines.slice(3, 7), ['T1 merged', 'T2 running · implement 1 · Sonnet 5.5 · high · Bash npm test', 'T3 blocked · no_change', 'T4 pending'])
  const small = statusView({ ...run, tasks: tasks.slice(0, 2) }, { now: NOW })
  assert.equal(small.filter((l) => l.startsWith('Team:')).length, 1)
  assert.ok(small.includes('Team: T1 merged · T2 running (implement 1)'))
  assert.ok(!small.some((l) => l.startsWith('T1 ')))
})

test('READY: the notes list the open MINORs the engine recorded (reviewedMinor), not the last round\'s; a fixed one is absent; an old record falls back to the last round', () => {
  const ready = { stage: 'ready', ready: { at: NOW - 10 * S, head: 'abc' } }
  const history = [{ round: 1, findings: [{ severity: 'MINOR', title: 'Open nit', file: 'src/a.js' }, { severity: 'MINOR', title: 'Fixed nit', file: 'src/b.js' }] }, { round: 2, findings: [] }]
  const notes = (run) => { const lines = statusView(run, { now: NOW }); const at = lines.indexOf('Notes from the review'); return at < 0 ? [] : lines.slice(at + 1, -1) }
  const m = (title, file) => ({ title, file, text: `[MINOR] ${title}` })
  assert.deepEqual(notes(base({ ...ready, history, reviewedMinor: [m('Open nit', 'src/a.js')] })), ['- Open nit (src/a.js)'])
  assert.deepEqual(notes(base({ ...ready, history, reviewedMinor: [] })), []) // all fixed: no section, no fall back
  assert.deepEqual(notes(base({ ...ready, history: [{ round: 2, findings: [{ severity: 'MINOR', title: 'Late nit', file: 'src/c.js' }] }] })), ['- Late nit (src/c.js)']) // an older record
  // run and task lists: once per file|title, at most 5
  const nit = (n) => m(`Nit ${n}`, `src/f${n}.js`)
  const both = base({ ...ready, reviewedMinor: [nit(1), nit(2), nit(3)], tasks: [{ id: 'T1', state: 'merged', reviewedMinor: [nit(3), nit(4), nit(5), nit(6)] }] })
  assert.deepEqual(notes(both), [1, 2, 3, 4, 5].map((n) => `- Nit ${n} (src/f${n}.js)`))
})

test('READY: the specialists\' MINORs are listed too; the sr-only pair UI and UX both reported is one note', () => {
  const sp = (findings) => ({ head: 'abc', open: [], findings })
  const nit = (title, file) => ({ severity: 'MINOR', title, file })
  const run = base({ stage: 'ready', ready: { at: NOW - 10 * S, head: 'abc' }, reviewedMinor: [nit('Code nit', 'src/a.js')], specialists: {
    ui: sp([nit('sr-only style is incomplete', 'src/L.tsx')]), ux: sp([nit('sr-only span has no clipping ancestor', 'src/L.tsx'), nit('Label says Submit', 'src/L.tsx')]),
  } })
  const lines = statusView(run, { now: NOW })
  assert.deepEqual(lines.slice(lines.indexOf('Notes from the review') + 1, -1), ['- Code nit (src/a.js)', '- sr-only style is incomplete (src/L.tsx)', '- Label says Submit (src/L.tsx)'])
})

test('READY with a tester: one proof line with the pass, fail and not-run counts, before the notes; none without a tester or before READY', () => {
  const tester = { head: 'abc', cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'pass' }, 'AC2#1': { status: 'fail' }, 'AC3#1': { status: 'not-run' } } }
  const ready = { stage: 'ready', ready: { at: NOW - 10 * S, head: 'abc' }, reviewedMinor: [{ title: 'Nit', file: 'a.js' }] }
  const lines = statusView(base({ ...ready, tester }), { now: NOW })
  const proof = `Real test proof: ${join(proofDir('A-1'), 'index.html')} · 2 pass, 1 fail, 1 not run`
  assert.ok(lines.includes(proof), lines.join('\n'))
  assert.ok(lines.indexOf(proof) < lines.indexOf('Notes from the review'))
  assert.ok(!statusView(base(ready), { now: NOW }).some((l) => l.startsWith('Real test proof')))
  assert.ok(!statusView(base({ stage: 'review', tester }), { now: NOW }).some((l) => l.startsWith('Real test proof')))
  const rendered = statusView(base({ ...ready, tester, proofCounts: { head: 'abc', pass: 3, fail: 1, 'not-run': 0 } }), { now: NOW })
  assert.ok(rendered.includes(`Real test proof: ${join(proofDir('A-1'), 'index.html')} · 3 pass, 1 fail, 0 not run`), 'the report rendered for this head wins over the tester snapshot')
  assert.ok(statusView(base({ ...ready, tester, proofCounts: { head: 'other', pass: 9, fail: 9, 'not-run': 9 } }), { now: NOW }).includes(proof), 'counts of another head are ignored')
  assert.ok(statusView(base({ ...ready, tester: { head: 'abc' } }), { now: NOW }).includes(`Real test proof: ${join(proofDir('A-1'), 'index.html')} · 0 pass, 0 fail, 0 not run`), 'a record with no cases yet')
})

test('the tester step: its agent shows in the NOW line', () => {
  const run = base({ stage: 'review', steps: [step('tester', 'Real test', 'running', 20)], agents: [agent({ id: 'tester-x', role: 'tester', startedAt: NOW - 19 * S, activity: 'Bash node server.js' })] })
  assert.equal(statusView(run, { now: NOW })[0], '▶ NOW  Real test · Sonnet 5.5 · high · 20s · Bash node')
})

test('READY: approve marking the MR ready; the MINOR notes of the review, at most 5, once each', () => {
  const minor = (n) => ({ severity: 'MINOR', title: `Nit ${n}`, file: `src/f${n}.js` })
  const run = base({
    stage: 'ready', ready: { at: NOW - 10 * S, head: 'abc' }, execStartedAt: NOW - 370 * S,
    steps: [step('review', 'Review', 'done', 60, 50, { round: 1 })],
    agents: [agent({ id: 'reviewer-x', role: 'reviewer', model: 'claude-opus-5-5', effort: 'high', status: 'done', startedAt: NOW - 59 * S })],
    history: [
      { round: 1, findings: [{ severity: 'MAJOR', title: 'Old major', file: 'src/a.js' }, minor(9)] },
      { round: 2, findings: [{ severity: 'MAJOR', title: 'Fixed', file: 'src/a.js' }, ...[1, 2, 3, 4, 5, 6, 1].map(minor)] },
    ],
  })
  const lines = statusView(run, { now: NOW })
  assert.equal(lines[0], '✅ READY')
  assert.equal(lines[1], 'A-1 · Fix sum · step 1 of 1 (+1 repair) · 6m00s')
  assert.equal(lines[2], '✔ 1 Review  Opus 5.5 · high  50s')
  const at = lines.indexOf('Notes from the review')
  assert.deepEqual(lines.slice(at + 1, -1), ['- Nit 1 (src/f1.js)', '- Nit 2 (src/f2.js)', '- Nit 3 (src/f3.js)', '- Nit 4 (src/f4.js)', '- Nit 5 (src/f5.js)'])
  assert.equal(lines.at(-1), 'You: approve marking the MR ready')
  assert.ok(!lines.some((l) => l.startsWith('MR:'))) // no MR yet: no line
  const withMr = statusView({ ...run, mr: { url: 'https://git.example/x/-/merge_requests/7' } }, { now: NOW })
  assert.deepEqual(withMr.slice(-2), ['MR: https://git.example/x/-/merge_requests/7', 'You: approve marking the MR ready'])
})

test('BLOCKED and PAUSED: the reason, and what the human does', () => {
  const blocked = statusView(base({ stage: 'blocked', blocked: { reason: 'no_progress', detail: 'nothing changed' }, steps: [step('implement', 'Implement', 'failed', 30, 20)] }), { now: NOW })
  assert.equal(blocked[0], '⛔ BLOCKED (no_progress)')
  assert.equal(blocked[2], '✖ 1 Implement  20s')
  assert.equal(blocked.at(-1), 'You: decide on the block')
  const resetAt = NOW + 3_600_000
  const paused = statusView(base({ stage: 'paused', paused: { provider: 'claude', resetAt } }), { now: NOW })
  assert.equal(paused[0], '⏸ PAUSED')
  assert.equal(paused.at(-1), `You: resume after ${clockDay(resetAt, NOW)}`)
  const noon = new Date(2026, 11, 24, 12).getTime()
  assert.deepEqual([clockDay(noon + 6 * 3_600_000, noon), clockDay(noon + 78 * 3_600_000, noon)], ['18:00', 'Sun Dec 27 18:00'])
  assert.equal(statusView(base({ stage: 'paused', paused: { provider: 'claude' } }), { now: NOW }).at(-1), 'You: resume after the usage limit resets')
})

test('time left counts the checks that run now (from the first check of this round)', () => {
  const run = base({
    stage: 'checks', stageAt: NOW - 90 * S,
    steps: [step('implement', 'Implement', 'done', 200, 100, { round: 1 }), step('check:unit', 'unit', 'done', 90, 30, { round: 1 }), step('check:lint', 'lint', 'running', 60, undefined, { round: 1 })],
  })
  const history = [finished('H1', 3, 2, 2), finished('H2', 5, 2, 2)]
  // checks median 2m - 1m30s since the first check + review 2m = 2m30s → ×0.7 .. ×1.5
  assert.match(statusView(run, { now: NOW, history })[1], /· ~1–4m left$/)
  // between two check steps the stage still says checks
  const between = { ...run, steps: run.steps.slice(0, 2) }
  assert.match(statusView(between, { now: NOW, history })[1], /· ~1–4m left$/)
  // no data for the checks that run now: unknown, not a guess
  assert.match(statusView(run, { now: NOW, history: [{ id: 'H', stage: 'done', steps: [step('review', 'Review', 'done', 0, 120)] }] })[1], /· time left unknown$/)
})

test('a task repair counts in (+K repair) and the Repairs line', () => {
  const run = base({
    stage: 'implement', steps: [step('implement', 'Implement', 'running', 10, undefined, { task: 'T2' })],
    tasks: [{ id: 'T1', state: 'merged', history: [{ round: 1 }] }, { id: 'T2', state: 'running', stage: 'repair', round: 3, history: [{ round: 1 }, { round: 2 }], ladder: { rung: 'escalate' } }],
  })
  const lines = statusView(run, { now: NOW })
  assert.match(lines[1], /\(\+2 repair\)/)
  assert.ok(lines.includes('Repairs 2 of 5 · next: escalate'))
  assert.ok(!statusView({ ...run, tasks: [{ id: 'T1', state: 'merged', history: [{ round: 1 }] }] }, { now: NOW }).some((l) => l.startsWith('Repairs')))
})

test('time left in a repair round counts the repair step and the checks and review it adds', () => {
  const done = [step('implement', 'Implement', 'done', 400, 100, { round: 1 }), step('check:unit', 'unit', 'done', 290, 30, { round: 1 }), step('review', 'Review', 'done', 250, 50, { round: 1 })]
  const history = [finished('H1', 3, 2, 2), finished('H2', 5, 2, 2)] // implement 4m, checks 2m, review 2m
  const run = base({ stage: 'repair', round: 2, stageAt: NOW - 60 * S, history: [{ round: 1 }], steps: [...done, step('repair', 'Repair round 2', 'running', 60, undefined, { round: 2 })] })
  // repair stands in for implement: 4m - 1m + checks 2m + review 2m = 7m → ×0.7 .. ×1.5
  assert.match(statusView(run, { now: NOW, history })[1], /\(\+1 repair\) · .* · ~4–11m left$/)
  // between steps of a repair stage: the repair still ahead counts from the stage start
  assert.match(statusView({ ...run, stageAt: NOW - 10 * S, steps: done }, { now: NOW, history })[1], /· ~5–12m left$/)
  // a debugger step in a repair round counts like the repair step
  assert.match(statusView({ ...run, steps: [...done, step('debugger', 'Debugger', 'running', 60, undefined, { round: 2 })] }, { now: NOW, history })[1], /· ~4–11m left$/)
  // a repair step of a finished run adds nothing to the implement median (round 2 is not counted)
  const withRepair = { ...history[0], steps: [...history[0].steps, step('repair', 'Repair round 2', 'done', 0, 600, { round: 2 })] }
  assert.match(statusView(run, { now: NOW, history: [withRepair, history[1]] })[1], /· ~4–11m left$/)
  // the cross-check runs next to the review: its running step counts as the review
  const review = base({ stage: 'review', steps: [step('review', 'Review', 'running', 30, undefined, { round: 1 }), step('cross-check', 'Cross-check', 'running', 30, undefined, { round: 1 })] })
  assert.match(statusView(review, { now: NOW, history })[1], /· ~1–3m left$/)
})

test('a blocked or stopped review says to start it again with the ref it was started with, never resume; other runs keep their text', () => {
  const review = (over) => base({ kind: 'review', reviewOf: { iid: 7, ref: '!7' }, ...over })
  for (const stage of ['blocked', 'cancelled']) {
    const lines = statusView(review({ stage, blocked: { reason: 'error', detail: 'boom' } }), { now: NOW })
    assert.equal(lines.at(-1), "You: start it again with ardhan review '!7'", stage)
    assert.ok(!lines.some((l) => /resume/i.test(l)), stage)
  }
  const url = 'https://gitlab.example.com/g/p/-/merge_requests/7'
  assert.equal(statusView(review({ stage: 'blocked', reviewOf: { iid: 7, ref: url } }), { now: NOW }).at(-1), `You: start it again with ardhan review '${url}'`)
  // a ref with shell characters is never echoed into a command
  assert.equal(statusView(review({ stage: 'blocked', reviewOf: { iid: 7, ref: `${url}?x=$(id)` } }), { now: NOW }).at(-1), "You: start it again with ardhan review '!7'")
  assert.equal(statusView(review({ stage: 'blocked', reviewOf: { iid: 7, ref: `${url}?tab=x&y=1` } }), { now: NOW }).at(-1), `You: start it again with ardhan review '${url}?tab=x&y=1'`) // quoted: & would background the command
  assert.equal(statusView(base({ stage: 'blocked' }), { now: NOW }).at(-1), 'You: decide on the block')
  assert.equal(statusView(base({ stage: 'cancelled' }), { now: NOW }).at(-1), 'You: decide on the block')
})

test('ardhan status tokens line: new (out), cached; an old record without cacheRead counts 0 cached', () => {
  const r = base({ checks: {}, usage: { input: 1_000_000, output: 20_000, cacheRead: 900_000 } })
  assert.match(statusText(r), /^tokens: 120000 new \(out 20000\), 900000 cached$/m)
  assert.match(statusText(base({ checks: {}, usage: { input: 100, output: 5 } })), /^tokens: 105 new \(out 5\), 0 cached$/m)
})

test('statusView (the renderer of `ardhan status`) shows the tokens line from the shared summary', () => {
  const lines = statusView(base({ usage: { input: 1_000_000, output: 20_000, cacheRead: 900_000 } }), { now: NOW })
  assert.ok(lines.includes('tokens: 120000 new (out 20000), 900000 cached'))
  assert.ok(statusView(base({ usage: { input: 100, output: 5 } }), { now: NOW }).includes('tokens: 105 new (out 5), 0 cached'))
})

test('a prepared ship preview: head, preview id and the exact ship command come before You:', () => {
  const p = { head: 'a'.repeat(40), id: 'b'.repeat(32), reviewer: 'alice' }
  const prepared = base({ stage: 'ready', ready: { head: p.head, at: NOW }, shipPreview: p, shipPreparedAt: NOW - S, mr: { url: 'https://x.test/mr/7' } })
  const lines = statusView(prepared, { now: NOW })
  assert.deepEqual(lines.slice(-3), [
    'MR: https://x.test/mr/7',
    `Prepared: head ${'a'.repeat(12)} · preview ${'b'.repeat(12)} → ardhan ship A-1 --head ${'a'.repeat(12)} --preview ${'b'.repeat(12)}`,
    'You: approve marking the MR ready',
  ])
  // the same at the ship stage; a solo repo (no reviewer by choice) ships too
  const solo = statusView(base({ stage: 'ship', shipPreview: { ...p, reviewer: undefined, noReviewer: true }, shipPreparedAt: NOW }), { now: NOW })
  assert.ok(solo.some((l) => l.startsWith('Prepared: head aaaaaaaaaaaa') && l.endsWith('--preview bbbbbbbbbbbb')))
  // no reviewer yet: the command would only fail, so the line says what is missing
  const none = statusView(base({ stage: 'ready', shipPreview: { ...p, reviewer: undefined }, shipPreparedAt: NOW }), { now: NOW })
  assert.ok(none.some((l) => /^Prepared: head aaaaaaaaaaaa · preview bbbbbbbbbbbb, but no reviewer: ardhan ship-preview A-1 --reviewer <login> or --no-reviewer first$/.test(l)))
  assert.ok(!none.some((l) => l.includes('ardhan ship A-1')))
  // nothing prepared (an older run, a failed preparation, a resume that dropped it), or a run that is not waiting: no line
  for (const run of [base({ stage: 'ready', shipPreview: p }), base({ stage: 'ready', shipPreparedAt: NOW }), base({ stage: 'implement', shipPreview: p, shipPreparedAt: NOW }), base({ stage: 'done', shipPreview: p, shipPreparedAt: NOW })]) {
    assert.ok(!statusView(run, { now: NOW }).some((l) => l.startsWith('Prepared:')), run.stage)
  }
})

test('a prepared review draft: head, draft sha and the exact review-post command come before You:', () => {
  const review = { verdict: 'request_changes', counts: { blocker: 1, high: 0, medium: 0, low: 0 }, round: 1, sha256: 'c'.repeat(64), headSha: 'd'.repeat(40) }
  const lines = statusView(base({ id: 'A-rv-1', kind: 'review', stage: 'ready', review, reviewPreparedAt: NOW }), { now: NOW })
  assert.deepEqual(lines.slice(-2), [
    `Prepared: head ${'d'.repeat(12)} · draft ${'c'.repeat(12)} → ardhan review-post A-rv-1 --sha ${'c'.repeat(12)}`,
    'You: read the draft (ardhan review-preview A-rv-1), then say yes to post it',
  ])
  assert.ok(!statusView(base({ kind: 'review', stage: 'ready', review }), { now: NOW }).some((l) => l.startsWith('Prepared:')))
  assert.ok(!statusView(base({ kind: 'review', stage: 'done', review, reviewPreparedAt: NOW }), { now: NOW }).some((l) => l.startsWith('Prepared:')))
})

test('a prepared preview whose proof still names a local path prints no ship command that would fail', () => {
  const p = { head: 'a'.repeat(40), id: 'b'.repeat(32), reviewer: 'alice', proof: '## Real test proof\n\n![login](\n/tmp/shots/login.png\n)\n' }
  const lines = statusView(base({ stage: 'ready', shipPreview: p, shipPreparedAt: NOW }), { now: NOW })
  assert.ok(lines.some((l) => /^Prepared: head aaaaaaaaaaaa · preview bbbbbbbbbbbb, but the proof still has local paths: .*ardhan ship-preview A-1$/.test(l)), lines.join('\n'))
  assert.ok(!lines.some((l) => l.includes('ardhan ship A-1')))
})

test('waiting on the main chat: WAITING first, the proof line, not active, a You: line with the proof-report step; never READY', () => {
  const head = 'a'.repeat(40)
  const run = base({ stage: 'review', outcome: 'WAITING', mainChat: { head, cases: ['AC1#2'], at: NOW - S }, ready: undefined,
    tester: { head, cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'not-run' } } } })
  const lines = statusView(run, { now: NOW })
  assert.equal(lines[0], '⏳ WAITING ON MAIN CHAT')
  assert.ok(lines.some((l) => /^Real test proof: .*1 not run/.test(l)), lines.join('\n'))
  assert.equal(lines.at(-1), `You: run the 1 not-run cases in the main chat, then record them with ardhan proof-report A-1 --manifest ${join(proofDir('A-1'), 'manifest.json')}`)
  assert.ok(!lines.join('\n').match(/READY|Ready to ship|Checks and review passed|NOW|left/), lines.join('\n'))
  const failed = statusView({ ...run, proofCounts: { head, pass: 1, fail: 1, 'not-run': 0 } }, { now: NOW })
  assert.equal(failed.at(-1), 'You: fix the 1 failed real-test case(s), then ardhan resume A-1 --note "…"')
  // the same stage without the marker is a run in review; a review run with the field is no wait
  assert.ok(!statusView({ ...run, mainChat: undefined }, { now: NOW })[0].includes('WAITING'))
  assert.ok(!statusView({ ...run, kind: 'review' }, { now: NOW })[0].includes('WAITING'))
})

test('waiting on the main chat, branch moved after the proof: the You: line names resume, not the proof-report step', () => {
  const head = 'a'.repeat(40)
  const run = base({ stage: 'review', outcome: 'WAITING', mainChat: { head, cases: [], movedTo: 'b'.repeat(40), at: NOW - S }, ready: undefined,
    tester: { head, cases: { 'AC1#1': { status: 'pass' } } }, proofCounts: { head, pass: 1, fail: 0, 'not-run': 0 } })
  const lines = statusView(run, { now: NOW })
  assert.equal(lines[0], '⏳ WAITING ON MAIN CHAT')
  assert.equal(lines.at(-1), 'You: the branch moved after the proof: ardhan resume A-1 --note "…" checks the new commits')
})
