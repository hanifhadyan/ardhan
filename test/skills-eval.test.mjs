import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discover } from '../src/skills.js'
import { evaluate, scoreRows, formatEval, describeEval, savedEval, DISCLAIMER } from '../src/skills-eval.js'
import { apply, createUserMessage } from '../src/index.js'

const fx = (...p) => join(fileURLToPath(new URL('./fixtures', import.meta.url)), ...p)
const corpusPath = fx('eval', 'corpus.json')
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'))
const { skills } = await discover({ dirs: [fx('eval', 'skills')] })

test('metric math on synthetic rows, checked by hand', () => {
  // positives: A (expect x; hints x,y) → P@1 hit, 1 of 2 shown right, recall 1
  //            B (expect x,y; hints y) → P@1 hit (y is expected), 1 of 1 right, recall 1/2
  //            C (expect x; hints none) → P@1 miss, nothing shown, recall 0
  //            D (expect x; hints z,x) → P@1 miss, 1 of 2 right, recall 1
  // negatives: E (hint z) false positive, F (no hint)
  const rows = [
    { expect: ['x'], hints: ['x', 'y'], text: 'a'.repeat(40) },
    { expect: ['x', 'y'], hints: ['y'], text: 'a'.repeat(20) },
    { expect: ['x'], hints: [], text: '' },
    { expect: ['x'], hints: ['z', 'x'], text: 'a'.repeat(40) },
    { expect: [], hints: ['z'], text: 'a'.repeat(20) },
    { expect: [], hints: [], text: '' },
  ]
  const m = scoreRows(rows)
  assert.equal(m.p1, 2 / 4)
  assert.equal(m.p3, 3 / 5) // right hints 1+1+0+1 = 3, shown on positives 2+1+0+2 = 5 (negatives not counted)
  assert.equal(m.r3, (1 + 0.5 + 0 + 1) / 4)
  assert.equal(m.fpr, 1 / 2)
  assert.equal(m.tokens, (10 + 5 + 0 + 10 + 5 + 0) / 6) // chars / 4, averaged over every prompt
  // nothing to measure → null, never an invented figure
  const onlyNeg = scoreRows([{ expect: [], hints: [], text: '' }])
  assert.deepEqual([onlyNeg.p1, onlyNeg.p3, onlyNeg.r3, onlyNeg.fpr], [null, null, null, 0])
})

test('fixture corpus: hand-computed numbers, routing-off column, small-corpus warning', () => {
  assert.equal(corpus.length, 12)
  const r = evaluate(corpus, skills, {})
  // 8 prompts expect a skill, 4 expect none. First hint is expected in 7 of the 8 (db-1 gets no hint); 7 hints shown,
  // all 7 expected; recall: 1,1,0,1,1,1,1 and multi-1 gets 1 of its 2 skills = 6.5 / 8; no negative prompt gets a hint.
  assert.equal(r.size, 12)
  assert.equal(r.on.p1, 7 / 8)
  assert.equal(r.on.p3, 7 / 7)
  assert.equal(r.on.r3, 6.5 / 8)
  assert.equal(r.on.fpr, 0)
  assert.ok(r.on.tokens > 0)
  assert.deepEqual(r.off, { p1: 0, p3: 0, r3: 0, fpr: 0, tokens: 0 })
  assert.equal(r.warnings.length, 1)
  assert.match(r.warnings[0], /only 12 prompts/)
  const text = formatEval(r, 'corpus.json')
  assert.match(text, /12 prompts/)
  assert.match(text, /routing off/)
  assert.ok(text.includes(DISCLAIMER))
  assert.match(text, /WARNING/)
  // a corpus of 20+ prompts has no size warning
  const big = evaluate(Array.from({ length: 20 }, (_, i) => ({ ...corpus[i % corpus.length], id: i })), skills, {})
  assert.ok(!big.warnings.some((w) => /only/.test(w)))
})

test('describeEval states only what was measured', () => {
  assert.match(describeEval(null), /none saved, so no accuracy figure exists/)
  assert.ok(describeEval(null).includes(DISCLAIMER))
  const saved = savedEval(evaluate(corpus, skills, {}), { path: 'c.json', skillSetHash: 'h' })
  const text = describeEval(saved)
  assert.match(text, /Corpus size: 12 prompts/)
  assert.match(text, /P@1 0\.88/)
  assert.match(text, /WARNING: only 12 prompts/)
  assert.ok(text.includes(DISCLAIMER))
})

test('a bad corpus is a plain error', () => {
  assert.throws(() => evaluate([], skills), /non-empty/)
  assert.throws(() => evaluate([{ prompt: 'x' }], skills), /expect/)
  assert.throws(() => evaluate([{ prompt: '', expect: [] }], skills), /prompt/)
})

// ------------------------------------------------------------------ gate and listener, through the plugin itself
function setup(config, { list, cwd = fx('eval') } = {}) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-skills-'))
  const handlers = {}
  const routes = {}
  let tool
  const ctx = {
    subprocess: { resolveExecutable: async (c) => c, spawn() { throw new Error('no processes in this test') } },
    skills: { list: list ?? (async () => skills.map((s) => ({ ...s, invocation: { modelInvocable: true, userInvocable: true } }))) },
    get: (k) => { if (k === 'skills') return ctx.skills; throw new Error(`no ${k}`) },
    on: (event, fn) => { handlers[event] = fn },
    effect: (fn) => { const r = fn(); if (r?.name === 'ardhan') tool = r },
    tools: { register: (t) => t },
    inject: (deps, fn) => deps[0] === 'connection' && fn({ get: () => ({ fetch: { register: (r) => { routes[r.path] = r } } }), effect: (f) => f() }),
  }
  apply(ctx, config)
  const session = { id: 's1', header: { cwd }, snapshotEvents: () => [] }
  const call = (args, dir) => tool.execute({ action: 'skills', ...args }, { agent: { session: dir ? { ...session, header: { cwd: dir } } : session } })
  const sidebar = async () => (await (await routes['/api/ardhan.state'].fetch(new Request('http://x/', { method: 'POST', body: JSON.stringify({ payload: {} }) }))).json()).result.value
  const step = async (n, text, source = { kind: 'user' }, id = 's1') => {
    const messages = [createUserMessage({ content: [{ type: 'text', text }], source })]
    const payload = { agent: { session: { ...session, id } }, messages, step: n, turn: 1 }
    return handlers['agent/pre-step'](payload, async () => ({ kind: 'enter', messages }))
  }
  return { call, step, sidebar }
}

test('gate: enable refused without an eval, refused when stale or failing, allowed when it passes, forced on request', async () => {
  const { call } = setup()
  assert.match(await call({ op: 'enable' }), /Not enabled: no saved eval/)
  assert.match(await call({ op: 'status' }), /listener: off/)
  await call({ op: 'eval', path: corpusPath })
  assert.match(await call({ op: 'enable' }), /^Skill hints on/)
  assert.match(await call({ op: 'status' }), /listener: ON/)
  assert.match(await call({ op: 'disable' }), /off/)
  // trigger words change the skill set the eval covered: stale
  await call({ op: 'words_add', name: 'api-design', words: 'openapi' })
  const stale = await call({ op: 'enable' })
  assert.match(stale, /Not enabled: the saved eval is stale/)
  assert.match(await call({ op: 'enable', force: true }), /forced on/)
  await call({ op: 'disable' })
  // a corpus whose expect:[] prompts do get hints: FPR above maxFpr → refused, force still works
  const bad = join(mkdtempSync(join(tmpdir(), 'ardhan-corpus-')), 'bad.json')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(bad, JSON.stringify([
    { id: 1, prompt: 'Add a REST endpoint for orders', expect: ['api-design'] },
    { id: 2, prompt: 'Add a REST endpoint for invoices', expect: [] },
  ]))
  assert.match(await call({ op: 'eval', path: bad }), /false-positive rate/)
  const refused = await call({ op: 'enable' })
  assert.match(refused, /Not enabled: no-match false-positive rate 1\.00 is above maxFpr 0\.1/)
  assert.match(await call({ op: 'enable', force: true }), /forced on/)
  assert.match(await call({ op: 'disable' }), /off/) // disable always works
})

test('gate: thresholds come from plugin config', async () => {
  const { call } = setup({ skillRouting: { minP1: 0.99 } })
  await call({ op: 'eval', path: corpusPath })
  assert.match(await call({ op: 'enable' }), /P@1 0\.88 is below minP1 0\.99/)
})

test('status never states a figure without a saved eval; eval output carries size and disclaimer', async () => {
  const { call } = setup()
  const before = await call({ op: 'status' })
  assert.match(before, /none saved, so no accuracy figure exists/)
  assert.ok(before.includes(DISCLAIMER))
  assert.ok(!/P@1 \d/.test(before))
  const out = await call({ op: 'eval', path: corpusPath })
  assert.match(out, /12 prompts/)
  assert.ok(out.includes(DISCLAIMER))
  assert.match(out, /WARNING: only 12 prompts/)
  assert.match(await call({ op: 'status' }), /Corpus size: 12 prompts/)
  assert.match(await call({ op: 'eval', path: join(tmpdir(), 'nope-does-not-exist.json') }), /cannot read the corpus/)
})

test('tool ops: list, on/off, words, regenerate, suggest; state saved in ardhanHome()/skills.json', async () => {
  const { call } = setup()
  assert.match(await call({ op: 'list' }), /on {2}api-design/)
  await call({ op: 'off', name: 'api-design' })
  assert.match(await call({ op: 'list' }), /off api-design/)
  const s = JSON.parse(await call({ op: 'suggest', text: 'Add a REST endpoint for listing orders' }))
  assert.equal(s.schema_version, 1)
  assert.ok(!s.hints.some((h) => h.name === 'api-design')) // off
  await call({ op: 'on', name: 'api-design' })
  assert.equal(JSON.parse(await call({ op: 'suggest', text: 'Add a REST endpoint for listing orders' })).hints[0].name, 'api-design')
  assert.match(await call({ op: 'words_add', name: 'api-design', words: 'Swagger, OpenAPI' }), /swagger, openapi/)
  assert.match(await call({ op: 'words_remove', name: 'api-design', words: 'swagger' }), /openapi/)
  assert.match(await call({ op: 'regenerate' }), /Found 5 skills, 0 flagged/)
  assert.match(await call({ op: 'on', name: 'ghost' }), /unknown skill/)
  assert.match(await call({ op: 'frobnicate' }), /unknown op/)
  const saved = JSON.parse(readFileSync(join(process.env.ARDHAN_HOME, 'skills.json'), 'utf8'))
  assert.deepEqual(saved.words, { 'api-design': ['openapi'] })
  assert.ok(existsSync(join(process.env.ARDHAN_HOME, 'skills.json')))
})

test('listener: off by default; on → first step of a human turn only, once per session', async () => {
  const { call, step } = setup()
  const prompt = 'Add a REST endpoint for listing orders with pagination'
  const off = await step(1, prompt)
  assert.equal(off.messages.length, 1) // off by default: untouched
  await call({ op: 'eval', path: corpusPath })
  await call({ op: 'enable' })
  const second = await step(2, prompt)
  assert.equal(second.messages.length, 1) // not the first step
  assert.equal((await step(1, prompt, { kind: 'ardhan', reason: 'x' })).messages.length, 1) // not a human message
  const on = await step(1, prompt)
  assert.equal(on.messages.length, 2)
  assert.match(on.messages[1].content[0].text, /api-design/)
  assert.equal(on.messages[1].source.kind, 'ardhan')
  assert.equal((await step(1, prompt)).messages.length, 1) // same session: never the same hint twice
  assert.equal((await step(1, prompt, { kind: 'user' }, 's2')).messages.length, 2) // another session hears it
  await call({ op: 'disable' })
  assert.equal((await step(1, 'Add a REST endpoint for listing invoices', { kind: 'user' }, 's3')).messages.length, 1)
})

// ------------------------------------------------------------------ repair round: per-repo catalog, races, config
const entry = (name, description) => ({ name, description, whenToUse: '', invocation: { modelInvocable: true } })

test('catalog is per repository: sidebar first (no repo), then repo A, then repo B each see their own skills', async () => {
  const list = async ({ cwd }) => [entry('common-skill', 'Deploy release packages.'), ...(cwd ? [entry('only-in-' + /[^\\/]+$/.exec(cwd)[0], 'Project skill.')] : [])]
  const { call, sidebar } = setup(undefined, { list, cwd: undefined })
  assert.equal((await sidebar()).skills.count, 1) // no repo: the shared skills only, and it must not stick
  const a = await call({ op: 'list' }, join(tmpdir(), 'repoA'))
  assert.match(a, /only-in-repoA/)
  assert.ok(!/only-in-repoB/.test(a))
  const b = await call({ op: 'list' }, join(tmpdir(), 'repoB'))
  assert.match(b, /only-in-repoB/)
  assert.ok(!/only-in-repoA/.test(b))
  assert.match(await call({ op: 'list' }, join(tmpdir(), 'repoA')), /only-in-repoA/)
})

test('a slow discovery cannot overwrite a disable or word edit made meanwhile', async () => {
  let release
  const gateP = new Promise((r) => { release = r })
  let slow = false
  const base = skills.map((s) => ({ ...s, invocation: { modelInvocable: true } }))
  const list = async () => { if (slow) await gateP; return base }
  const { call } = setup(undefined, { list })
  await call({ op: 'eval', path: corpusPath })
  await call({ op: 'enable' })
  slow = true
  const pending = call({ op: 'status' }) // loads, then waits inside discovery
  slow = false
  assert.match(await call({ op: 'disable' }, join(tmpdir(), 'other')), /off/) // a different repo: its own (fast) discovery
  await call({ op: 'words_add', name: 'api-design', words: 'openapi' }, join(tmpdir(), 'other'))
  release()
  await pending
  const saved = JSON.parse(readFileSync(join(process.env.ARDHAN_HOME, 'skills.json'), 'utf8'))
  assert.equal(saved.skillRouting.enabled, false)
  assert.deepEqual(saved.words, { 'api-design': ['openapi'] })
  assert.ok(!('catalog' in saved)) // the catalog is never persisted
})

test('config skillRouting.enabled=false beats a saved enabled=true', async () => {
  const prompt = 'Add a REST endpoint for listing orders with pagination'
  const on = setup()
  await on.call({ op: 'eval', path: corpusPath })
  await on.call({ op: 'enable' })
  assert.equal((await on.step(1, prompt)).messages.length, 2)
  // same ARDHAN_HOME (saved enabled=true), new plugin instance with the config switch off
  const home = process.env.ARDHAN_HOME
  const off = setup({ skillRouting: { enabled: false } })
  process.env.ARDHAN_HOME = home
  assert.equal(JSON.parse(readFileSync(join(home, 'skills.json'), 'utf8')).skillRouting.enabled, true)
  assert.equal((await off.step(1, prompt)).messages.length, 1)
  assert.match(await off.call({ op: 'status' }), /forced off by config/)
})