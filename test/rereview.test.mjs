// A repair round that changes nothing while every open item is a review, cross-check, criterion or user-note item
// (forge state, things checked by hand): the same tree is reviewed again, once, instead of climbing to no_progress.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, freshAttempts, sha256 } from '../src/engine.js'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { resolveRoles } from '../src/models.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const SPEC = '# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: the MR targets feature-x\n## Scope\n- In: app.js\n'
const clear = { structured: { ready: true, summary: 'looks right', criteria: [{ id: 'AC1', met: true, evidence: 'MR target read with glab' }], findings: [] } }
const unmet = { structured: { ready: false, summary: 'not done', criteria: [{ id: 'AC1', met: false, evidence: 'the MR targets develop' }], findings: [] } }
const crossFinding = { structured: { ready: false, summary: 'not done', criteria: [], findings: [{ severity: 'MAJOR', title: 'MR target is wrong', file: 'MR', detail: 'it targets develop' }] } }
const finding = { structured: { ready: false, summary: 'not done', criteria: [], findings: [{ severity: 'MAJOR', title: 'MR description is stale', file: 'MR', detail: 'it still names the old base' }] } }

async function makeRepo(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-rereview-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, ...config }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function fakeSubagents(script) {
  const calls = []
  return {
    calls,
    of: (role) => calls.filter((c) => c.role === role),
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      calls.push({ role, prompt: spec.request.prompt[0].text })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

/** A run on a fresh repo whose implementer sets a = 2 (and writes `files`), whose repairer changes nothing, and whose reviewers answer `review(role, n)`. */
async function setup({ config, review, files = {} }) {
  const repo = await makeRepo(config)
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') {
      writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
      for (const [f, text] of Object.entries(files)) { mkdirSync(join(req.cwd, f, '..'), { recursive: true }); writeFileSync(join(req.cwd, f), text) }
      return { text: 'done' }
    }
    if (role === 'repairer') return { text: 'No code change needed: the MR target is set on the forge. I changed nothing.' }
    return review(role, n)
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }), spec: { title: 'Set a', text: SPEC, sha256: sha256(SPEC) }, criteria: parseCriteria(SPEC) })
  return { repo, store, subagents, engine, id: r.id }
}

/** What `ardhan resume --note` does to a blocked run (bin/ardhan.mjs). */
const resumeWithNote = (t, text) => t.store.update(t.id, (x) => {
  freshAttempts(x)
  x.pendingItems = [...(x.pendingItems ?? []), { fp: `note:${Date.now()}`, text: `The user says: ${text}` }]
  delete x.blocked
  x.outcome = null
})

test('a no-op repair on review items: the same tree is reviewed again, no second repairer call, READY, criteria done', async () => {
  const t = await setup({ review: (role, n) => (n === 1 ? unmet : clear) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['implementer', 'reviewer', 'repairer', 'reviewer'])
  assert.equal(out.criteria.find((c) => c.id === 'AC1').status, 'done')
  assert.ok(out.notes.some((n) => /repair changed nothing; reviewing the same tree again/.test(n.text)))
  assert.ok(out.history.some((h) => h.noop)) // the counts still go up
})

test('a no-op repair on a review finding is re-reviewed the same way', async () => {
  const t = await setup({ review: (role, n) => (n === 1 ? finding : clear) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(t.subagents.of('repairer').length, 1)
})

test('the re-review brief carries the repairer\'s answer, fenced as data, with the read-only instruction', async () => {
  const t = await setup({ review: (role, n) => (n === 1 ? unmet : clear) })
  await t.engine.execute(t.id, {})
  const [first, again] = t.subagents.of('reviewer').map((c) => c.prompt)
  assert.doesNotMatch(first, /second look/)
  assert.match(again, /second look at the same code/)
  assert.match(again, /read-only glab or gh/)
  assert.match(again, /````reported\n[\s\S]*the MR target is set on the forge[\s\S]*\n````/)
})

test('the cross-check runs again in the re-review round when one of its items is open, with the same brief', async () => {
  const t = await setup({ config: { crossCheck: 'always' }, review: (role, n) => (role === 'cross-check' ? (n === 1 ? crossFinding : clear) : n === 1 ? unmet : clear) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const cross = t.subagents.of('cross-check')
  assert.equal(cross.length, 2)
  assert.match(cross[1].prompt, /````reported\n[\s\S]*the MR target is set on the forge/)
  assert.doesNotMatch(cross[0].prompt, /second look/)
})

test('a blocked run resumed with a note and only review items: the no-op repair is re-reviewed, READY, note in the brief; no cross-check that never ran', async () => {
  let clean = false
  const t = await setup({ config: { crossCheck: 'off' }, review: () => (clean ? clear : finding) })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  assert.ok(first.pendingItems.length && first.pendingItems.every((i) => i.fp.startsWith('review:')))
  // the user checked the forge by hand and says so; the project now asks for a cross-check, which never ran for this run
  writeFileSync(join(t.repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'always' }))
  resumeWithNote(t, 'the MR target and description are fixed on the forge')
  clean = true
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['repairer', 'reviewer'])
  assert.match(t.subagents.of('reviewer')[0].prompt, /````reported\n[\s\S]*The user says: the MR target and description are fixed on the forge[\s\S]*the MR target is set on the forge/)
})

test('a reviewer that keeps raising the item: one re-review per tree, then the ladder stops at no_progress', async () => {
  const t = await setup({ review: () => finding })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'no_progress')
  assert.match(out.blocked.detail, /MR target is set on the forge/)
  assert.equal(t.subagents.of('reviewer').length, 2) // the first review and exactly one re-review
  assert.equal(t.subagents.of('repairer').length, 2)
})

test('a cross-check item that is still open is rechecked in the re-review round even when today\'s config would skip the cross-check', async () => {
  let clean = false
  const t = await setup({ config: { crossCheck: 'always' }, review: (role) => (clean ? clear : role === 'cross-check' ? crossFinding : finding) })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  assert.ok(t.subagents.of('cross-check').length >= 1)
  writeFileSync(join(t.repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'off' }))
  resumeWithNote(t, 'the MR description is fixed on the forge')
  clean = true
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  // reviewer and cross-check start together, so their start order is a race
  const roles = t.subagents.calls.map((c) => c.role)
  assert.equal(roles.length, 3)
  assert.equal(roles[0], 'repairer')
  assert.deepEqual(roles.slice(1).sort(), ['cross-check', 'reviewer'])
})

test('a stalled-agent item plus a note, then a round that changed nothing: re-reviewed once, no debugger, READY', async () => {
  let clean = false
  const t = await setup({ config: { crossCheck: 'off' }, review: () => (clean ? clear : finding) })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  // an earlier stall left its item; a later round produced output, and the user then says the rest is fine
  t.store.update(t.id, (x) => { x.pendingItems = [{ fp: 'agent:stalled', text: 'The last attempt stalled (no output for a long time) and was stopped.' }] })
  resumeWithNote(t, 'the stalled run is irrelevant now; the MR is right')
  clean = true
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role), ['repairer', 'reviewer'])
  assert.match(t.subagents.of('reviewer')[0].prompt, /````reported\n[\s\S]*The user says: the stalled run is irrelevant now/)
})

test('proofs on the run reach the review brief', async () => {
  const t = await setup({ config: { crossCheck: 'off' }, review: () => clear })
  t.store.update(t.id, (x) => { x.proofs = [{ path: '/p/e2e.log', sha256: 'b'.repeat(64), head: 'abc', note: 'real run', at: 1 }] })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.match(t.subagents.of('reviewer')[0].prompt, /````proof\n- file: \/p\/e2e\.log\n  sha256: b{64}\n/)
})

/** What `ardhan resume --note` records: the correction and the pending note item (bin/ardhan.mjs). */
const resumeWithDecision = (t, text) => t.store.update(t.id, (x) => {
  x.corrections = [...(x.corrections ?? []), { kind: 'note', text, stage: x.stage, at: Date.now() }]
  freshAttempts(x)
  x.pendingItems = [...(x.pendingItems ?? []), { fp: `note:${Date.now()}`, text: `The user says: ${text}` }]
  delete x.blocked
  x.outcome = null
})

test('a resume note reaches the review and the cross-check brief as one fenced decision (correction and item deduplicated); with no note the brief has no block', async () => {
  let clean = false
  const t = await setup({ config: { crossCheck: 'always' }, review: (role) => (clean ? clear : role === 'cross-check' ? crossFinding : finding) })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  for (const c of [...t.subagents.of('reviewer'), ...t.subagents.of('cross-check')]) assert.doesNotMatch(c.prompt, /decisions/)
  resumeWithDecision(t, 'ship the retry as a queue, out of the spec\'s scope')
  clean = true
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  for (const role of ['reviewer', 'cross-check']) {
    const p = t.subagents.of(role)[0].prompt
    assert.equal(p.match(/````decisions\n/g).length, 1, role)
    assert.match(p, /````decisions\n- ship the retry as a queue, out of the spec's scope\n````\n/) // once, without the "The user says:" prefix
    assert.match(p, /do not report what a decision asks for as out of scope/)
  }
})

test('a long resume note reaches the briefs whole and once: the correction keeps 500 characters, the pending item all of them', async () => {
  let clean = false
  const t = await setup({ config: { crossCheck: 'always' }, review: (role) => (clean ? clear : role === 'cross-check' ? crossFinding : finding) })
  assert.equal((await t.engine.execute(t.id, {})).stage, 'blocked')
  const note = `${'use the queue for retries. '.repeat(30)}THE-LAST-DECISION`
  assert.ok(note.length > 500)
  t.store.update(t.id, (x) => { // what `ardhan resume --note` records (bin/ardhan.mjs)
    x.corrections = [...(x.corrections ?? []), { kind: 'note', text: note.slice(0, 500), stage: x.stage, at: Date.now() }]
    freshAttempts(x)
    x.pendingItems = [...(x.pendingItems ?? []), { fp: 'note:1', text: `The user says: ${note}` }]
    delete x.blocked
    x.outcome = null
  })
  clean = true
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  for (const role of ['reviewer', 'cross-check']) {
    const p = t.subagents.of(role)[0].prompt
    const block = /````decisions\n([\s\S]*?)\n````/.exec(p)[1]
    assert.equal(block, `- ${note}`, role) // the whole note, once (the cut copy is dropped), with its last words
  }
})

test('a no-op repair on a UI specialist item is re-reviewed too: only the specialist with the open item looks again; the passed one is skipped', async () => {
  const uiMajor = { structured: { ready: false, summary: 'no', criteria: [], findings: [{ severity: 'MAJOR', title: 'button has no label', file: 'ui/Button.tsx', detail: 'it is icon only' }] } }
  const specialistClear = { structured: { ready: true, summary: 'fine', criteria: [], findings: [] } }
  const t = await setup({ files: { 'ui/Button.tsx': 'export const B = 1\n' }, review: (role, n) => (role === 'ui-reviewer' ? (n === 1 ? uiMajor : specialistClear) : role === 'ux-reviewer' ? specialistClear : clear) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(t.subagents.of('repairer').length, 1) // the no-op repair did not climb the ladder
  assert.ok(out.notes.some((n) => /repair changed nothing; reviewing the same tree again/.test(n.text)))
  assert.equal(t.subagents.of('ui-reviewer').length, 2)
  assert.equal(t.subagents.of('ux-reviewer').length, 1)
  assert.match(t.subagents.of('ui-reviewer')[1].prompt, /````open-items\n- \[MAJOR\] button has no label/)
  assert.ok(out.notes.some((n) => /^ux: passed at \w{10}, unchanged$/.test(n.text)))
  assert.deepEqual(out.history[0].items.map((fp) => fp.split(':')[0]), ['ui'])
})

test('a resumed run whose open items are sec, ui and ux items only is re-reviewed, not stopped as no_progress', async () => {
  let clean = false
  const secMajor = { structured: { ready: false, summary: 'no', criteria: [], findings: [{ severity: 'MAJOR', title: 'token is logged', file: 'auth/login.js', detail: 'it is printed' }] } }
  const t = await setup({ files: { 'auth/login.js': 'export const ok = 1\n' }, review: (role) => (role === 'security-reviewer' && !clean ? secMajor : clear) })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  assert.ok(first.pendingItems.length && first.pendingItems.every((i) => i.fp.startsWith('sec:')))
  resumeWithNote(t, 'the log line is gone')
  clean = true
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(t.subagents.calls.map((c) => c.role).sort(), ['repairer', 'reviewer', 'security-reviewer'])
})
