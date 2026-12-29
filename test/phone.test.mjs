// The phone messages: which work (repo and title), what Ardhan does now, what the user has to do.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionsOf, endMessage, plain, progressMessage, splitLearn } from '../src/phone.js'
import { notifyCommand } from '../src/host.js'

const base = () => ({ id: 'A-1', repo: '/home/u/Project/shop-api', spec: { title: 'SHOP-4: staff sign-in' }, goal: 'x', execStartedAt: Date.now() - 12 * 60_000 })

test('progress: the first line says what runs now; then the work, the repo, a step tracker, time and the run id', () => {
  assert.equal(progressMessage({ ...base(), stage: 'implement' }, 'approve'),
    '🔨 <b>Writing the code</b>\n<b>SHOP-4</b> · staff sign-in\n📁 shop-api\n\n▶ <b>Code</b> › Checks › Review › Ready\n\n⏱ 12m in · <code>A-1</code>')
  assert.match(progressMessage({ ...base(), stage: 'implement', tasks: [{ id: 'T1' }, { id: 'T2' }] }), /^🔨 <b>Writing the code<\/b> — T1, T2 in parallel\n/)
  assert.match(progressMessage({ ...base(), stage: 'checks' }), /\n✓ Code › ▶ <b>Checks<\/b> › Review › Ready\n/)
  assert.match(progressMessage({ ...base(), stage: 'checks' }, 'review'), /^🧪 <b>Final checks<\/b> — the whole suite\n[\s\S]*✓ Code › ✓ Checks › ✓ Review › ▶ <b>Final checks<\/b>\n/)
  assert.match(progressMessage({ ...base(), stage: 'review', round: 2 }), /^🔍 <b>Reviewing again<\/b> — round 2\n[\s\S]*✓ Code › ✓ Checks › ▶ <b>Review<\/b> › Ready/)
  assert.match(progressMessage({ ...base(), kind: 'review', stage: 'review' }), /^🔍 <b>Reviewing the MR<\/b>\n/)
  assert.match(progressMessage({ ...base(), stage: 'implement', execStartedAt: Date.now() - 65 * 60_000 }), /⏱ 1h 5m in · /)
  assert.match(progressMessage({ ...base(), spec: { title: 'plain title' }, stage: 'implement' }), /\nplain title\n📁 shop-api/)
  assert.match(progressMessage({ ...base(), stage: 'implement', execStartedAt: Date.now() - 20_000 }), /\n\n<code>A-1<\/code>$/) // under a minute: no time
  for (const s of ['plan', 'approve', 'ready', 'blocked', 'paused', 'ship', 'done']) assert.equal(progressMessage({ ...base(), stage: s }), null, s)
})

test('progress: a repair lists what it fixes in a labelled quote, first sentence of each, at most 3', () => {
  const items = [{ text: 'unit failed: TestLogin. Fix the guard first.\nlong output' }, { text: 'The user says: use en-US. Then go on.' }]
  assert.match(progressMessage({ ...base(), stage: 'repair', round: 2, pendingItems: items }),
    /^🔧 <b>Repair round 2<\/b>\n[\s\S]*\n\n▶ <b>Fix 2<\/b> › Checks › Review › Ready\n<b>Fixing<\/b>\n<blockquote>• unit failed: TestLogin\.\n• You said: use en-US\.<\/blockquote>\n\n/)
  assert.match(progressMessage({ ...base(), stage: 'repair', round: 1, ladder: { rung: 'debug' }, pendingItems: items }), /^🔧 <b>Finding the root cause<\/b> — before repair round 2\n/)
  assert.match(progressMessage({ ...base(), stage: 'repair', round: 3, ladder: { rung: 'escalate' } }), /^🔧 <b>Repair round 3<\/b> — on the strongest model\n/)
  const many = Array.from({ length: 5 }, (_, i) => ({ text: `item ${i}` }))
  assert.match(progressMessage({ ...base(), stage: 'repair', round: 2, pendingItems: many }), /• item 2\n• …and 2 more<\/blockquote>/)
})

test('end: ready, blocked, paused and review ready: state and why first, one Next, no commands in the text', () => {
  const ready = endMessage({ ...base(), stage: 'ready', ready: { at: base().execStartedAt + 18 * 60_000 }, history: [{}, {}], mr: { url: 'https://git/mr/5?a=1&b=2' } })
  assert.equal(ready, '✅ <b>Ready to ship</b> — checks passed, review clear\n<b>SHOP-4</b> · staff sign-in\n📁 shop-api\n\n'
    + '✓ Code › ✓ Checks › ✓ Review › ✓ Ready\n🔁 1 repair round on the way\n🔗 <a href="https://git/mr/5?a=1&amp;b=2">Open the MR</a>\n\n'
    + '👉 <b>Next:</b> check the ship preview, then mark the MR ready\n⏱ 18m · <code>A-1</code>')
  const blocked = endMessage({ ...base(), stage: 'blocked', blocked: { reason: 'needs_info', detail: 'Which locale?' } }, { posted: ' The question was posted on the ticket.' })
  assert.match(blocked, /^⛔ <b>Needs you<\/b> — it needs an answer from you\n[\s\S]*\n\n<b>Question<\/b>\n<blockquote>Which locale\?<\/blockquote>\n<i>The question was posted on the ticket\.<\/i>\n\n👉 <b>Next:<\/b> answer the question, then resume\n/)
  // a repair limit shows the open items, not the agent-facing detail they were joined into
  const limit = endMessage({ ...base(), stage: 'blocked', blocked: { reason: 'repair_limit', detail: 'The last attempt stalled. Go on from the worktree; work in small steps.; The user says: x' },
    pendingItems: [{ text: 'The last attempt stalled (no output for a long time) and was stopped. Go on from the worktree as it is now.' }, { text: 'The user says: Hermes update finished. More text.' }] })
  assert.match(limit, /^⛔ <b>Needs you<\/b> — the repairs did not fix it\n[\s\S]*<b>Still open<\/b>\n<blockquote>• The last attempt stalled \(no output for a long time\) and was stopped\.\n• You said: Hermes update finished\.<\/blockquote>\n\n/)
  assert.doesNotMatch(limit, /Go on from|\/ardhan/)
  assert.match(endMessage({ ...base(), stage: 'paused', paused: { reason: 'usage_limit', provider: 'claude' } }), /^⏸ <b>Paused<\/b> — claude usage limit\n[\s\S]*👉 <b>Next:<\/b> resume after the limit resets/)
  assert.match(endMessage({ ...base(), stage: 'paused', paused: { reason: 'remote_diverged', detail: 'origin moved' }, worktree: { path: '/wt' } }),
    /<blockquote>origin moved<\/blockquote>\n\n👉 <b>Next:<\/b> merge or rebase in <code>\/wt<\/code>, then resume/)
  assert.match(endMessage({ ...base(), stage: 'paused', paused: { reason: 'remote_diverged', rewound: true, detail: 'origin rewound' }, worktree: { path: '/wt' } }),
    /👉 <b>Next:<\/b> drop the commits locally in <code>\/wt<\/code> or push them yourself, then resume/)
  assert.match(endMessage({ ...base(), kind: 'review', stage: 'ready', review: { verdict: 'approve', counts: {}, round: 1 } }), /^📝 <b>Review ready<\/b> — [\s\S]*👉 <b>Next:<\/b> read the draft, then post it/)
})

test('end: a check_config block says a check cannot start and shows the detail (command and fix), escaped', () => {
  const detail = 'check `unit` cannot start: `NOPE_VAR=1 node x.mjs` (ENOENT). Checks run without a shell: use `env VAR=x cmd`, a<b'
  const m = endMessage({ ...base(), stage: 'blocked', blocked: { reason: 'check_config', detail } })
  assert.match(m, /^⛔ <b>Needs you<\/b> — a check cannot start\n/)
  assert.match(m, /<b>Detail<\/b>\n<blockquote>check `unit` cannot start: `NOPE_VAR=1 node x\.mjs` \(ENOENT\)\. Checks run without a shell: use `env VAR=x cmd`, a&lt;b<\/blockquote>/)
  assert.match(m, /👉 <b>Next:<\/b> check the status, then resume or stop it/)
})

test('end: a disputed block names the dispute and shows the detail', () => {
  const detail = 'the repairer says the finding is wrong and changed nothing: the base already holds the fix (app.js:1). Open: repro:base'
  const m = endMessage({ ...base(), stage: 'blocked', blocked: { reason: 'disputed', detail }, pendingItems: [{ text: 'The regression test passes on base.' }] })
  assert.match(m, /^⛔ <b>Needs you<\/b> — the repairer says the finding is wrong\n/)
  assert.match(m, /<b>Detail<\/b>\n<blockquote>the repairer says the finding is wrong and changed nothing: the base already holds the fix \(app\.js:1\)\. Open: repro:base<\/blockquote>/)
  assert.doesNotMatch(m, /Still open/)
})

test('html: the title, details and links are escaped; plain() gives readable text with the link URL', () => {
  const m = endMessage({ ...base(), spec: { title: 'Fix <script> & a>b' }, stage: 'blocked', blocked: { reason: 'agent_failed', detail: 'x < y' } })
  assert.match(m, /\nFix &lt;script&gt; &amp; a&gt;b\n/)
  assert.match(m, /<blockquote>x &lt; y<\/blockquote>/)
  assert.match(plain(m), /^⛔ Needs you — an agent failed\nFix <script> & a>b\n📁 shop-api\n\nDetail\nx < y\n/)
  assert.match(plain(endMessage({ ...base(), stage: 'ready', mr: { url: 'https://git/mr/5?a=1&b=2' } })), /🔗 Open the MR: https:\/\/git\/mr\/5\?a=1&b=2/)
})

test('buttons: what each stage lets the user do; never a ship or a post without its preview', () => {
  const verbs = (r) => actionsOf({ ...base(), ...r }).map((a) => a.verb)
  assert.deepEqual(verbs({ stage: 'review' }), ['status', 'stop'])
  assert.deepEqual(verbs({ stage: 'ready' }), ['ship-preview', 'status'])
  assert.deepEqual(verbs({ stage: 'ready', kind: 'review' }), ['review-preview'])
  assert.deepEqual(verbs({ stage: 'blocked' }), ['resume', 'status'])
  assert.deepEqual(verbs({ stage: 'paused' }), ['resume', 'status'])
  assert.deepEqual(verbs({ stage: 'done' }), [])
})

test('notify.outbox: one whole file per message with the run id, text and buttons; no command is run', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ardhan-outbox-'))
  const saved = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = home
  try {
    const ran = []
    const ok = await notifyCommand({ notify: { outbox: true, command: ['x'] } }, async (argv) => { ran.push(argv); return { code: 0 } }, '<b>hi</b> &amp; bye', { ...base(), stage: 'ready' })
    assert.equal(ok, true)
    assert.deepEqual(ran, [])
    const files = readdirSync(join(home, 'outbox'))
    assert.equal(files.length, 1)
    assert.match(files[0], /^\d+-A-1-[0-9a-f]{6}\.json$/)
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'outbox', files[0]), 'utf8')), { run: 'A-1', html: '<b>hi</b> &amp; bye', text: 'hi & bye', actions: [{ label: '🚀 Ship preview', verb: 'ship-preview' }, { label: '📊 Status', verb: 'status' }] })
  } finally { if (saved === undefined) delete process.env.ARDHAN_HOME; else process.env.ARDHAN_HOME = saved }
})

test('notify.command gets the plain text, never HTML tags', async () => {
  const ran = []
  await notifyCommand({ notify: { command: ['hermes', 'send'] } }, async (argv) => { ran.push(argv); return { code: 0 } }, '⛔ <b>Needs you</b> &amp; more', { ...base(), stage: 'blocked' })
  assert.deepEqual(ran, [['hermes', 'send', '⛔ Needs you & more']])
})

test('READY with a learn block: the escaped block is the last part; no link or button is added; none or blank changes nothing', () => {
  const ready = { ...base(), stage: 'ready', ready: { at: base().execStartedAt + 60_000 }, mr: { url: 'https://git/mr/5' } }
  const plainText = endMessage(ready)
  const block = 'New in shop-api <web> (MR !5):\n• Sign-in & roles\nSee it: learn serve shop'
  const m = endMessage({ ...ready, learn: block })
  assert.equal(m, `${plainText}\n\nNew in shop-api &lt;web&gt; (MR !5):\n• Sign-in &amp; roles\nSee it: learn serve shop`)
  assert.deepEqual(actionsOf({ ...ready, learn: block }), actionsOf(ready))
  assert.equal((m.match(/<a /g) ?? []).length, (plainText.match(/<a /g) ?? []).length, 'no link added')
  assert.match(plain(m), /\n\nNew in shop-api <web> \(MR !5\):\n• Sign-in & roles\nSee it: learn serve shop$/)
  assert.equal(endMessage({ ...ready, learn: '' }), plainText)
  assert.equal(endMessage({ ...ready, learn: undefined }), plainText)
  const review = { ...base(), kind: 'review', stage: 'ready', review: { verdict: 'approve', counts: {}, round: 1 } }
  assert.equal(endMessage({ ...review, learn: block }), endMessage(review), 'a review READY never shows it')
})

test('notify.outbox: a learn block the gateway would cut (3800) follows as ordered plain-text files; the buttons stay on the first', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ardhan-outbox-'))
  const saved = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = home
  try {
    const steps = Array.from({ length: 400 }, (_, i) => `• Step <${i}> & more ${'x'.repeat(20)}`)
    const learn = ['New in shop-api (MR !5):', ...steps, 'See it: learn serve shop'].join('\n')
    const run = { ...base(), stage: 'ready', learn }
    const text = endMessage(run)
    assert.ok(text.length > 3800)
    assert.equal(await notifyCommand({ notify: { outbox: true } }, async () => ({ code: 0 }), text, run), true)
    const files = readdirSync(join(home, 'outbox')).sort()
    assert.ok(files.length > 3, files.join())
    const entries = files.map((f) => JSON.parse(readFileSync(join(home, 'outbox', f), 'utf8')))
    assert.deepEqual(entries[0].actions, actionsOf(run))
    assert.ok(entries[0].html.length <= 3800 && !entries[0].html.includes('New in'), 'the base READY message keeps its html and lacks the block')
    assert.equal(entries[0].html, text.slice(0, entries[0].html.length))
    const rest = entries.slice(1)
    assert.ok(rest.every((e) => e.html === '' && e.actions.length === 0 && e.text.length <= 3800 && e.run === 'A-1'), 'plain, no buttons, under the cut')
    assert.equal(rest.map((e) => e.text).join('\n'), learn, 'the block comes back in full and in order')
    assert.match(rest.at(-1).text, /See it: learn serve shop$/)
  } finally { if (saved === undefined) delete process.env.ARDHAN_HOME; else process.env.ARDHAN_HOME = saved }
})

test('splitLearn: a message under the cut, or without a learn tail, comes back whole', () => {
  const run = { ...base(), stage: 'ready', learn: 'New in a:\n• b' }
  assert.deepEqual(splitLearn(endMessage(run), run), [endMessage(run)])
  assert.deepEqual(splitLearn('x'.repeat(5000), run), ['x'.repeat(5000)], 'its tail is not the block')
  assert.deepEqual(splitLearn('x'.repeat(5000), { ...run, learn: undefined }), ['x'.repeat(5000)])
})

test('splitLearn: one line over the cut is cut, nothing is lost', () => {
  const run = { ...base(), stage: 'ready', learn: `a\n${'x'.repeat(5000)}\nz` }
  const [first, ...chunks] = splitLearn(endMessage(run), run, 1000)
  assert.ok(!first.includes('xxx'))
  assert.ok(chunks.length >= 5 && chunks.every((c) => c.length <= 1000))
  assert.equal(chunks.join('').replace(/\n/g, ''), `a${'x'.repeat(5000)}z`)
})

test('waiting on the main chat: one ⏳ message with the count and the proof-report step; no buttons but Status; no progress message', () => {
  const run = { ...base(), stage: 'review', outcome: 'WAITING', mainChat: { head: 'h', cases: ['AC1#2'], at: 1 }, tester: { head: 'h', cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'not-run' } } } }
  const text = endMessage(run)
  assert.match(text, /^⏳ <b>Waiting on main chat<\/b>/)
  assert.match(plain(text), /1 real-test case not run/)
  assert.match(plain(text), /ardhan proof-report A-1 --manifest /)
  assert.doesNotMatch(plain(text), /Ready to ship|Checks and review passed|READY/)
  assert.equal(progressMessage(run, 'checks'), null)
  assert.equal(actionsOf(run).length, 1)
  assert.match(JSON.stringify(actionsOf(run)), /[Ss]tatus/)
  assert.doesNotMatch(JSON.stringify(actionsOf(run)), /[Ss]top|[Ss]hip/)
  const failed = endMessage({ ...run, proofCounts: { head: 'h', pass: 1, fail: 1, 'not-run': 0 } })
  assert.match(plain(failed), /1 real-test case failed/)
  assert.match(plain(failed), /ardhan resume A-1 --note/)
  // a review run at `review` with a stray marker is no wait
  assert.notEqual(progressMessage({ ...run, kind: 'review' }), null)
})

test('waiting on the main chat: a failed and a not-run case name both counts and both steps; a moved branch names resume', () => {
  const run = { ...base(), stage: 'review', outcome: 'WAITING', mainChat: { head: 'h', cases: ['AC1#2'], at: 1 }, proofCounts: { head: 'h', pass: 1, fail: 1, 'not-run': 1 } }
  const both = plain(endMessage(run))
  assert.match(both, /1 real-test case not run, 1 real-test case failed/)
  assert.match(both, /run the 1 not-run cases in the main chat and record them with ardhan proof-report A-1 --manifest .*, then fix the 1 failed real-test case\(s\) and resume with ardhan resume A-1 --note/)
  const moved = plain(endMessage({ ...run, mainChat: { ...run.mainChat, movedTo: 'x' }, proofCounts: { head: 'h', pass: 2, fail: 0, 'not-run': 0 } }))
  assert.match(moved, /the branch moved after the proof/)
  assert.doesNotMatch(moved, /proof-report/)
})
