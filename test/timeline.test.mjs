// The Timeline and Proof data of the local page: what happened in plain words, from recorded run shapes; no secret and no local path in it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { quote, timelineOf } from '../src/timeline.js'
import { board } from '../src/board.js'

const NOW = 1_800_000_000_000
const st = (key, round, state, min, over = {}) => ({ key, label: key.replace('check:', ''), round, state, startedAt: NOW + min * 60e3, endedAt: state === 'running' ? undefined : NOW + (min + 5) * 60e3, ...over })
const HEAD = 'a'.repeat(40)
const run = (over = {}) => ({
  id: 'A-shop-1', repo: '/r/shop', goal: 'g', stage: 'done', createdAt: NOW, updatedAt: NOW, spec: { title: 't', text: 's' }, approval: { at: NOW + 1000 }, worktree: { path: '/w/shop', branch: 'feat/x' },
  criteria: [{ id: 'AC1', text: 'adds', status: 'done', evidence: `src/a.js:3, since ${HEAD}` }, { id: 'AC2', text: 'keeps', status: 'done' }], ready: { at: NOW + 60 * 60e3, head: HEAD },
  steps: [st('worktree', undefined, 'done', 0), st('implement', 1, 'done', 5), st('check:unit', 1, 'done', 10), st('review', 1, 'done', 15, { open: 2, ac: [{ id: 'AC1', met: true }, { id: 'AC2', met: false }] }),
    st('tester', 1, 'failed', 15, { detail: 'tester ran past its time limit, stopped' }), st('tester', 1, 'done', 20, { open: 0, fails: [] }), st('repair', 2, 'done', 30), st('check:unit', 2, 'done', 35), st('review', 2, 'done', 40)],
  history: [{ round: 1, items: ['review:src/a.js:loses the last row', 'ac:AC2'], texts: ['[MAJOR] Loses the last row (src/a.js:12). Save three rows, only two come back.', 'AC2 is not met. Reviewer: the old rows are gone.'], review: 'One blocker.', findings: [{ severity: 'MINOR', title: 'Long name', file: 'src/a.js' }] },
    { round: 2, items: [], texts: [], review: 'Fixed.' }],
  ...over,
})
const rounds = (r, o) => timelineOf(r, o).filter((c) => c.round)

test('a run reads as a story: plan, build, what round 1 found and why, the repair of it, ready', () => {
  const all = timelineOf(run())
  assert.deepEqual(all.map((c) => [c.title, c.state]), [['Plan', 'pass'], ['Build', 'pass'], ['Round 1: check the work', 'fail'], ['Round 2: repair and check again', 'pass'], ['Ready', 'pass']])
  assert.match(all[0].said, /2 acceptance criteria\. You approved it/)
  const [one, two] = rounds(run())
  assert.equal(one.said, '2 problems found, so the work went back for repair.')
  const code = one.events.find((e) => e.label === 'Code review')
  assert.deepEqual(code.problems, [{ severity: 'major', title: 'Loses the last row', file: 'src/a.js:12', why: 'Save three rows, only two come back.' }])
  assert.deepEqual([code.said, code.summary, code.role], ['Found 1 problem to fix. 1 of 2 criteria met.', 'One blocker.', 'reviewer'])
  assert.deepEqual(one.events.find((e) => e.label === 'Real test').tries, ['An earlier try failed: tester ran past its time limit, stopped'])
  assert.deepEqual(one.events.at(-1).problems, [{ title: 'AC2 is not met.', why: 'Reviewer: the old rows are gone.' }])
  assert.deepEqual(one.small, [{ title: 'Long name', file: 'src/a.js' }])
  assert.equal(two.events[0].said, 'Worked on the 2 problems of round 1.')
  assert.equal(two.said, 'Nothing left to fix.')
})

test('team tasks are parts of the build, never a review round; a blocked one says why without its code', () => {
  const tasks = [{ id: 'T1', title: 'Page', state: 'merged', history: [] }, { id: 'T2', title: 'API', state: 'blocked', blocked: { reason: 'no_progress', detail: 'the repairs changed nothing. Last answer: wrong file' }, round: 3, history: [{ items: ['check:unit:raw { output'], texts: ['Check `unit` fails (`npm test`):'] }] }, { id: 'T3', title: 'Docs' }]
  const steps = [st('implement', 1, 'done', 0, { task: 'T1' }), st('review', 1, 'done', 5, { task: 'T1', open: 0 }), st('implement', 1, 'done', 0, { task: 'T2' }), st('check:unit', 1, 'failed', 5, { task: 'T2' })]
  const all = timelineOf(run({ stage: 'blocked', ready: undefined, tasks, steps, history: [], blocked: { reason: 'task_blocked', detail: 'T2 blocked' } }))
  assert.deepEqual(all.map((c) => c.title), ['Plan', 'Build', 'Stopped: it needs you'])
  const [t1, t2, t3] = all[1].events
  assert.deepEqual([t1.state, t2.state, t3.state], ['pass', 'fail', 'waiting'])
  assert.match(t1.said, /Built\. Its review found nothing to fix\. Joined with the rest\./)
  assert.match(t2.said, /^Stopped\. The repairs changed nothing\. Last answer: wrong file 2 repairs\. Unit failed\./)
  assert.deepEqual(t2.problems, [{ title: 'The check unit failed.' }])
  assert.match(all[1].said, /1 of 3 tasks finished/)
  assert.match(all[2].said, /A part of the work could not finish/)
})

test('a failure reads as failed at once; a step that reads "running" in a run nobody works on was cut off', () => {
  const live = run({ stage: 'review', ready: undefined, history: [], steps: [st('review', 1, 'done', 0, { open: 1 }), st('tester', 1, 'running', 0)] })
  const [r] = rounds(live)
  assert.deepEqual([r.state, r.events.map((e) => [e.label, e.state])], ['running', [['Code review', 'fail'], ['Real test', 'running']]])
  const gone = timelineOf(live, { stopped: true })
  assert.deepEqual(gone.flatMap((c) => c.events).map((e) => e.state), ['fail', 'fail'])
  assert.match(gone.at(-1).said, /Resume goes on/)
})

test('odd and old records never break it', () => {
  assert.deepEqual(timelineOf({ id: 'A-1' }), [])
  assert.deepEqual(rounds(run({ history: [{ round: 1, items: ['scope:T1', 'agent:stalled'] }], steps: [st('review', 1, 'done', 0)] }))[0].events.at(-1).problems.map((p) => p.title), ['Changed files outside the plan: T1', 'An agent did not finish: stalled'])
  assert.deepEqual(timelineOf({ id: 'A-1', kind: 'review', steps: [st('read', undefined, 'done', 0)] }).map((c) => [c.title, c.events.length]), [['Review', 1]])
})

test('no problem is counted without being shown: a security scan finding with no security reviewer in the round', () => {
  const h = [{ round: 1, items: ['sec:rls:db/x.sql', 'other:thing'], texts: ['sec: db/x.sql:13 SEC-RLS table a has no row level security — add a policy', 'Something new'] }]
  const [r] = rounds(run({ history: h, steps: [st('check:unit', 1, 'done', 0)] }))
  assert.equal(r.said, '2 problems found, so the work went back for repair.')
  assert.deepEqual(r.events.flatMap((e) => e.problems), [{ title: 'Table a has no row level security', file: 'db/x.sql:13', why: 'Add a policy' }, { title: 'Something new' }])
})

test('quote: secrets, home paths and full hashes never leave; the worktree stays relative', () => {
  const key = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
  assert.ok(!quote(`Authorization: Bearer ${key}`).includes(key))
  const s = quote(`Look in /w/shop/src/a.js, ${['C:', 'Users', 'sam', 'x', 'b.js'].join('\\')} and ${['', 'home', 'sam', 'c.js'].join('/')} at ${HEAD}`, ['/w/shop'])
  assert.ok(!/sam/.test(s) && !s.includes(HEAD), s)
  assert.match(s, /in src\/a\.js, b\.js and c\.js at a{7}$/)
  assert.equal(quote('x'.repeat(50), [], 10), `${'x'.repeat(9)}…`)
})

test('proof: cases with only the media the server can show, the checks, the reviewer\'s reason, and which commit it is for', () => {
  const manifest = { flows: [{ name: 'f', cases: [{ criterion: 'AC1', surface: 'Web UI', input: 'open', expected: 'row', actual: 'row', status: 'pass', media: [{ path: 'tester/r1/a b.png', caption: 'List' }, { path: 'tester/r1/v.webm' }, { path: 'tester/r1/gone.png' }, { path: 'tester/r1/x.json' }, null] }, null, { criterion: 'AC2#1', status: 'odd' }] }] }
  const of = (r, m = manifest) => board({ list: () => [r] }, { now: NOW, readers: { manifest: () => { if (m instanceof Error) throw m; return m }, exists: (id, rel) => !rel.includes('gone') } }).runs[0]
  const done = run({ proofCounts: { head: HEAD, pass: 1, fail: 0, 'not-run': 1 }, checks: { unit: { status: 'PASS', ms: 1200 }, lint: { status: 'ERROR' } } })
  const { proof, criteria } = of(done)
  assert.deepEqual(proof.cases[0], { criterion: 'AC1', status: 'pass', surface: 'Web UI', input: 'open', expected: 'row', actual: 'row', media: [{ url: '/proof/A-shop-1/tester/r1/a%20b.png', caption: 'List', video: false }, { url: '/proof/A-shop-1/tester/r1/v.webm', caption: '', video: true }] })
  assert.deepEqual([proof.cases[1].criterion, proof.cases[1].status, proof.head, proof.final], ['AC2', 'not-run', 'aaaaaaa', true])
  assert.deepEqual(proof.checks, [{ name: 'unit', state: 'pass', ms: 1200 }, { name: 'lint', state: 'fail', ms: null }])
  assert.equal(criteria[0].evidence, 'src/a.js:3, since aaaaaaa')
  assert.equal(of({ ...done, ready: { at: NOW, head: 'b'.repeat(40) } }).proof.final, false)
  assert.equal(of(run(), new Error('no file')).proof, null)
  assert.equal(of({ ...done, kind: 'review' }).proof, null)
})
