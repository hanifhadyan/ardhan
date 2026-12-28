import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomicWrite, parseCriteria, checkSpec, realTestCases, specSections, normalizeTodos, mergeTodos, todoItem, upcomingSteps, summary, runName, newRun, Store, EDGE_CASES_QUESTION, hasEdgeCases } from '../src/store.js'

test('runName: ticket key, else project-N for an issue number, else the project', () => {
  assert.equal(runName({ repo: '/p/shop-app', goal: 'x', ticket: { key: 'PROJ-97' } }), 'PROJ-97')
  assert.equal(runName({ repo: '/p/shop-app', goal: 'x', ticket: { url: 'https://s.atlassian.net/browse/AB-12' } }), 'AB-12')
  assert.equal(runName({ repo: '/p/shop-app', goal: 'x', ticket: { number: 12 } }), 'shop-app-12')
  assert.equal(runName({ repo: '/p/shop-app', goal: 'Fix PROJ-97: login after UTF-8 names' }), 'PROJ-97')
  assert.equal(runName({ repo: '/p/shop-app', goal: 'store names as UTF-8 and SHA-256 hashes' }), 'shop-app')
  assert.equal(runName({ repo: '/p/shop-app', goal: 'follow-up on #42, phase-2' }), 'shop-app-42')
  assert.equal(runName({ repo: '/p/agent-ardhan', goal: 'fix the AC5-1-follow-status.json case' }), 'agent-ardhan') // an acceptance criterion id is not a ticket key
  assert.equal(runName({ repo: '/p/agent-ardhan', goal: 'AC5-1 and AC12-3 fail; see PROJ-97' }), 'PROJ-97')
  assert.equal(runName({ repo: '/p/shop-app/', goal: 'set a to 2' }), 'shop-app')
})

test('newRunId: A-<name> lowercased, then -2, -3; a reserved id is never handed out twice', () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-ids-')))
  const ids = [store.newRunId('PROJ-97'), store.newRunId('PROJ-97'), store.newRunId('PROJ-97')]
  assert.deepEqual(ids, ['A-proj-97', 'A-proj-97-2', 'A-proj-97-3'])
  assert.equal(store.newRunId('My App.v2'), 'A-my-app-v2')
  assert.equal(store.newRunId(''), 'A-run')
  // a reserved id that was never saved: get and list skip it
  assert.equal(store.get('A-proj-97'), null)
  assert.deepEqual(store.list(), [])
  const r = store.save(newRun(store, { sessionId: 's', repo: '/p/shop-app', goal: 'x' }))
  assert.equal(r.id, 'A-shop-app')
  assert.equal(store.save(newRun(store, { sessionId: 's', repo: '/p/shop-app', goal: 'x', name: 'shop-app-review-20' })).id, 'A-shop-app-review-20')
  assert.deepEqual(store.list().map((x) => x.id).sort(), ['A-shop-app', 'A-shop-app-review-20'])
})

test('parseCriteria reads the AC list and stops at the next section', () => {
  const spec = '# T\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: first thing\n- [x] AC2: second thing\n\n## Scope\n- [ ] not a criterion\n'
  assert.deepEqual(parseCriteria(spec), [
    { id: 'AC1', text: 'first thing', status: 'pending' },
    { id: 'AC2', text: 'second thing', status: 'pending' },
  ])
})

test('parseCriteria numbers lines without an ACn prefix; no section → []', () => {
  assert.deepEqual(parseCriteria('## Acceptance criteria\n- [ ] it works\n- [ ] AC7: and this\n').map((c) => c.id), ['AC1', 'AC7'])
  assert.deepEqual(parseCriteria('# no criteria here'), [])
  assert.deepEqual(parseCriteria(undefined), [])
})

const withSections = (assumptions, questions) => `# T\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: works\n${assumptions === undefined ? '' : `## Assumptions\n${assumptions}\n`}${questions === undefined ? '' : `## Open questions\n${questions}\n`}## Scope\n- In: a.js\n`

test('specSections: a line with a source keeps its place; each source is returned with it', () => {
  const lines = [
    '- Tax is 10% — source: src/tax.js:12',
    '- The route is public — source: `src/routes.js:30-41`',
    '- Docs live in the wiki folder — source: docs/wiki/',
    '- Config is read once — source: README.md',
    '- Rate is on the issue — source: ticket',
    '- Same as the earlier run — source: A-shop-app-12',
    '- Two sources — source: src/a.js:1, ticket',
    '- Keep the old route as decided — source: goal',
  ].join('\n')
  const spec = withSections(lines, '- Which currency?')
  const out = specSections(spec)
  assert.equal(out.text, spec, 'nothing moved: the text is byte-identical')
  assert.deepEqual(out.assumptions, [
    { text: 'Tax is 10%', source: 'src/tax.js:12' },
    { text: 'The route is public', source: 'src/routes.js:30-41' },
    { text: 'Docs live in the wiki folder', source: 'docs/wiki/' },
    { text: 'Config is read once', source: 'README.md' },
    { text: 'Rate is on the issue', source: 'ticket' },
    { text: 'Same as the earlier run', source: 'A-shop-app-12' },
    { text: 'Two sources', source: 'src/a.js:1, ticket' },
    { text: 'Keep the old route as decided', source: 'goal' },
  ])
  assert.deepEqual(out.questions, ['Which currency?'])
})

test('specSections: a line with no source, or a source of another shape, moves to Open questions and the text is rewritten', () => {
  const spec = withSections([
    '- Tax is 10% — source: src/tax.js:12',
    '- Users are in Indonesia — source: none',
    '- Orders are never negative — source: common sense',
    '- Prices include VAT',
    '- Currency is rupiah — source: n/a',
    '- The user wants it — source: user',
    '- Wrapped line that has',
    '  no source at all',
  ].join('\n'), '- Which currency?')
  const out = specSections(spec)
  assert.deepEqual(out.assumptions, [{ text: 'Tax is 10%', source: 'src/tax.js:12' }])
  assert.deepEqual(out.questions, ['Which currency?', 'Confirm or correct: Users are in Indonesia', 'Confirm or correct: Orders are never negative', 'Confirm or correct: Prices include VAT', 'Confirm or correct: Currency is rupiah', 'Confirm or correct: The user wants it', 'Confirm or correct: Wrapped line that has no source at all'])
  assert.equal(out.text, `# T\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: works\n## Assumptions\n- Tax is 10% — source: src/tax.js:12\n\n## Open questions\n- Which currency?\n- Confirm or correct: Users are in Indonesia\n- Confirm or correct: Orders are never negative\n- Confirm or correct: Prices include VAT\n- Confirm or correct: Currency is rupiah\n- Confirm or correct: The user wants it\n- Confirm or correct: Wrapped line that has no source at all\n\n## Scope\n- In: a.js\n`)
  assert.deepEqual(specSections(out.text).questions, out.questions, 'normalizing twice changes nothing')
  assert.equal(specSections(out.text).text, out.text)
})

test('specSections: no Open questions section yet → one is added after Assumptions; all moved → Assumptions is dropped', () => {
  const out = specSections(withSections('- Tax is 10%\n- Rate is fixed — source: nothing', undefined))
  assert.equal(out.text, `# T\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: works\n## Open questions\n- Confirm or correct: Tax is 10%\n- Confirm or correct: Rate is fixed\n\n## Scope\n- In: a.js\n`)
  assert.deepEqual(out.assumptions, [])
  assert.deepEqual(out.questions, ['Confirm or correct: Tax is 10%', 'Confirm or correct: Rate is fixed'])
})

test('specSections: "none" lines are no assumption and no question; no sections, no text, a plain number or a spec at the end of the text all work', () => {
  for (const none of ['none', '- none', '(none)', '- None.', '']) {
    const out = specSections(withSections(none, none))
    assert.deepEqual([out.assumptions, out.questions], [[], []], JSON.stringify(none))
    assert.equal(out.text, withSections(none, none))
  }
  assert.deepEqual(specSections('# T\n## Goal\nx\n'), { text: '# T\n## Goal\nx\n', assumptions: [], questions: [] })
  for (const bad of [undefined, null, '', 7, {}]) assert.deepEqual(specSections(bad).assumptions.concat(specSections(bad).questions), [])
  const last = specSections('# T\n## Open questions\n1. Which rate?\n2) And the cap?')
  assert.deepEqual(last.questions, ['Which rate?', 'And the cap?'])
  const lastMoved = specSections('# T\n## Assumptions\n- a guess')
  assert.equal(lastMoved.text, '# T\n## Open questions\n- Confirm or correct: a guess\n')
})

test('specSections: a section heading inside another section name is not read (Assumptions-like headings, Scope bullets)', () => {
  const spec = '# T\n## Scope\n- Assumptions: none\n## Acceptance criteria\n- [ ] AC1: x\n'
  assert.deepEqual(specSections(spec), { text: spec, assumptions: [], questions: [] })
})

test('specSections: a longer heading (Open questions policy) is not the Open questions section; the real one is read and kept', () => {
  const spec = '# T\n## Acceptance criteria\n- [ ] AC1: x\n## Open questions policy\n\n## Open questions\n- Which rate?\n## Scope\n- In: a.js\n'
  const out = specSections(spec)
  assert.deepEqual(out.questions, ['Which rate?'])
  assert.equal(out.text, spec)
  const moved = specSections('# T\n## Assumptions notes\n- not read\n## Assumptions\n- a guess\n## Open questions policy\nx\n')
  assert.deepEqual(moved.questions, ['Confirm or correct: a guess'])
  assert.match(moved.text, /## Assumptions notes\n- not read\n/)
  assert.match(moved.text, /## Open questions\n- Confirm or correct: a guess\n/)
})

test('specSections: a duplicate section keeps every question; an unsourced line of a later Assumptions section moves too', () => {
  const out = specSections('# T\n## Open questions\n- Q1?\n## Scope\n- In: a\n## Open questions\n- Q2?\n## Assumptions\n- ok — source: README.md\n## Assumptions\n- guess\n')
  assert.deepEqual(out.questions, ['Q1?', 'Confirm or correct: guess', 'Q2?'])
  assert.deepEqual(out.assumptions, [{ text: 'ok', source: 'README.md' }])
})

test('specSections: a heading inside a fenced block is not a section', () => {
  const spec = '# T\n## Scope\n- In: a\n```md\n## Open questions\n- fake?\n```\n## Assumptions\n- guess\n'
  const out = specSections(spec)
  assert.deepEqual(out.questions, ['Confirm or correct: guess'])
  assert.match(out.text, /```md\n## Open questions\n- fake\?\n```/)
})

test('specSections: a source must be a repo-relative path: absolute, parent and home paths are refused; root files are kept', () => {
  const good = ['Dockerfile', 'Makefile', 'LICENSE', 'Dockerfile:3', '.gitignore', 'src/a.js', './src/a.js:4', 'docs/', '.', './', 'repo root']
  const bad = ['/tmp/rules.md:12', '/etc/hosts', '../other/README.md', 'src/../../x.md', '~/notes.md', 'C:/x/a.md', 'https://x.io/a.md', 'a b.md', 'common', 'guess', 'repo root listing', '..', '...']
  const lines = [...good, ...bad].map((s) => `- fact ${s} — source: ${s}`).join('\n')
  const out = specSections(withSections(lines, undefined))
  assert.deepEqual(out.assumptions.map((a) => a.source), good)
  assert.deepEqual(out.questions.length, bad.length)
  // a sentence's closing full stop is not part of the source
  assert.deepEqual(specSections(withSections('- fact — source: src/a.js:12.', undefined)).assumptions.map((a) => a.source), ['src/a.js:12'])
})

test('specSections: the repo root is a source (real planner line); \'repo root listing\' is not, and its line becomes a question to confirm', () => {
  const line = 'Repo has no rule files (AGENTS.md, CLAUDE.md, .cursorrules) at its root'
  const kept = specSections(withSections(`- ${line} — source: .`, undefined))
  assert.deepEqual(kept.assumptions, [{ text: line, source: '.' }])
  assert.deepEqual(kept.questions, [])
  const out = specSections(withSections(`- ${line} — source: repo root listing`, undefined))
  assert.deepEqual(out.assumptions, [])
  assert.deepEqual(out.questions, [`Confirm or correct: ${line}`])
  assert.deepEqual(specSections(out.text).questions, out.questions, 'normalizing twice changes nothing')
})

test('normalizeTodos takes a JSON string or an object, caps at 50, limits status, and never throws', () => {
  const todos = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'weird' }, { content: '' }, { status: 'pending' }]
  const want = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }]
  assert.deepEqual(normalizeTodos(JSON.stringify({ todos })), want)
  assert.deepEqual(normalizeTodos({ todos }), want)
  assert.equal(normalizeTodos({ todos: Array.from({ length: 80 }, (_, i) => ({ content: `t${i}`, status: 'pending' })) }).length, 50)
  for (const bad of [undefined, null, '', '{bad json', 42, '{}', { todos: 'x' }, { todos: [null, 3] }]) assert.deepEqual(normalizeTodos(bad), [])
})

test('upcomingSteps lists what is left while active, nothing once finished', () => {
  assert.deepEqual(upcomingSteps({ stage: 'implement' }).map((s) => s.key), ['checks', 'review', 'ready'])
  assert.deepEqual(upcomingSteps({ stage: 'repair' }).map((s) => s.key), ['checks', 'review', 'ready'])
  assert.deepEqual(upcomingSteps({ stage: 'checks' }).map((s) => s.key), ['review', 'ready'])
  assert.deepEqual(upcomingSteps({ stage: 'review' }).map((s) => s.key), ['ready'])
  for (const stage of ['ready', 'done', 'blocked', 'cancelled', 'ship']) assert.deepEqual(upcomingSteps({ stage }), [])
})

test('summary carries criteria, steps and upcoming', () => {
  const s = summary({ stage: 'checks', spec: { title: 't', text: 'x' }, history: [], criteria: [{ id: 'AC1' }], steps: [{ key: 'k' }] })
  assert.equal(s.criteria.length, 1)
  assert.equal(s.steps.length, 1)
  assert.deepEqual(s.upcoming.map((u) => u.key), ['review', 'ready'])
  assert.equal(s.spec, undefined)
})

test('update: two processes writing one run never lose each other\'s fields (the executor finishing while `follow` marks the draft shown)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ardhan-race-'))
  const store = new Store(root)
  const r = store.save(newRun(store, { sessionId: 's', repo: '/p/x', goal: 'x' }))
  const N = 60
  const script = `import { Store } from ${JSON.stringify(new URL('../src/store.js', import.meta.url).href)}
    const s = new Store(process.argv[1]); const who = process.argv[2]
    for (let i = 0; i < ${N}; i++) s.update(process.argv[3], (x) => { x[who + i] = i })`
  const child = (who) => new Promise((res, rej) => spawn(process.execPath, ['--input-type=module', '-e', script, root, who, r.id], { stdio: 'inherit' }).on('exit', (c) => (c === 0 ? res() : rej(new Error(`child ${who} exit ${c}`)))))
  await Promise.all(['a', 'b', 'c'].map(child))
  const got = store.get(r.id)
  const missing = ['a', 'b', 'c'].flatMap((who) => Array.from({ length: N }, (_, i) => who + i)).filter((k) => got[k] === undefined)
  assert.deepEqual(missing, [])
})

test('realTestCases: AC bullets under ### flows, in order, n counting per AC; indented lines join expected; odd bullets and other sections are skipped', () => {
  const spec = `# T
## Acceptance criteria
- [ ] AC1: x
## Risks
none
## Real test
### Login flow
- AC1 · browser (open /login) · input: a good password · expected: the dashboard shows "Hi"
- AC2 · API (POST /x) · input: {"a": 1} · expected: 201
  and a Location header
- a bullet without a case shape
- AC1 · CLI · input: a bad password · expected: an error line
### Other
* ac3 · Swagger · input: empty · expected: 400
## Notes
- AC9 · x · input: y · expected: z
`
  assert.deepEqual(realTestCases(spec), [
    { id: 'AC1', n: 1, key: 'AC1#1', flow: 'Login flow', surface: 'browser (open /login)', input: 'a good password', expected: 'the dashboard shows "Hi"' },
    { id: 'AC2', n: 1, key: 'AC2#1', flow: 'Login flow', surface: 'API (POST /x)', input: '{"a": 1}', expected: '201 and a Location header' },
    { id: 'AC1', n: 2, key: 'AC1#2', flow: 'Login flow', surface: 'CLI', input: 'a bad password', expected: 'an error line' },
    { id: 'AC3', n: 1, key: 'AC3#1', flow: 'Other', surface: 'Swagger', input: 'empty', expected: '400' },
  ])
})

test('a real-test bullet that names several criteria is one case under the first, before the sha; a second pass changes nothing', () => {
  const spec = (id, tail = '') => `# T\r\n## Real test\r\n- ${id} · web UI · input: i · expected: e${tail}\r\n  and f\r\n- AC6 · CLI · input: i · expected: e\r\n`
  for (const [ids, also] of [['AC6, AC7', 'AC7'], ['AC6/AC7', 'AC7'], ['AC6 and AC7', 'AC7'], ['ac6 & ac7', 'AC7'], ['AC6–AC8', 'AC7, AC8'], ['AC6-AC8, AC10', 'AC7, AC8, AC10']]) {
    const { text } = specSections(spec(ids))
    assert.equal(text, spec('AC6', ` (also proves ${also})`), ids)
    assert.equal(specSections(text).text, text)
    assert.deepEqual(realTestCases(text).map((c) => [c.key, c.also]), [['AC6#1', also.split(', ')], ['AC6#2', undefined]])
    assert.doesNotThrow(() => checkSpec(text))
  }
  for (const same of [spec('AC6'), `\`\`\`\n${spec('AC6, AC7')}\`\`\`\n`, '## Goal\n- AC1, AC2 · UI · input: i · expected: e\n']) assert.equal(specSections(same).text, same)
  assert.deepEqual(realTestCases(spec('AC6, AC7')).map((c) => c.key), ['AC6#1'], 'an already approved spec keeps its keys')
})

test('checkSpec refuses a Real test list item that is no case, naming each one; prose, "none" and other sections pass', () => {
  const ok = '- AC1 · UI · input: i · expected: e\n'
  for (const bad of ['- Spec AC4 · web · input: i · expected: e', '- AC2 · HTTP DELETE /x · expected: 409', '- AC6 · CLI · input: i · expected:', '- AC5, AC6 · CLI · input: i · expected:', '  - a nested line', '- the cases of the earlier phase', '1. AC1 · UI · input: i · expected: e']) {
    const { text } = specSections(`## Real test\n${ok}${bad}\n`)
    assert.throws(() => checkSpec(text), (e) => e.message.includes('## Real test') && e.message.includes(JSON.stringify(bad.trim())), bad)
  }
  for (const good of [`## Real test\nStart the app first.\n### Flow\n${ok}  and more\n`, '## Real test\n- none\n', '## Risks\n- a risk\n', `## Real test\n\`\`\`\n- x\n\`\`\`\n${ok}`, '']) assert.doesNotThrow(() => checkSpec(good), good)
})

test('realTestCases: a case before any ### is in the flow "Real test"; no section, empty or non-string spec → []', () => {
  assert.deepEqual(realTestCases('## Real test\n- AC1 · UI · input: i · expected: e\n').map((c) => [c.flow, c.key]), [['Real test', 'AC1#1']])
  for (const s of ['# T\n## Goal\nx\n', '## Real test\n', '## Real test\n### F\nno bullets\n', '', undefined, null, 7]) assert.deepEqual(realTestCases(s), [], String(s))
})

test('realTestCases: the first <w>x<h> in the surface is the case viewport; no size, no viewport key', () => {
  const cases = realTestCases('## Real test\n- AC1 · extension popup 320x600 · input: i · expected: e\n- AC2 · web UI · input: i · expected: e\n- AC3 · UI 1280x800 and 320x600 · input: i · expected: e\n- AC4 · CLI v2x3 · input: i · expected: e\n- AC5 · API · input: 1920x1080 · expected: e\n')
  assert.deepEqual(cases[0].viewport, { width: 320, height: 600 })
  assert.deepEqual(cases[0], { id: 'AC1', n: 1, key: 'AC1#1', flow: 'Real test', surface: 'extension popup 320x600', input: 'i', expected: 'e', viewport: { width: 320, height: 600 } })
  assert.ok(!('viewport' in cases[1]))
  assert.deepEqual(cases[2].viewport, { width: 1280, height: 800 })
  assert.ok(!('viewport' in cases[3]), 'a one-digit size or a word glued to it is no viewport')
  assert.ok(!('viewport' in cases[4]), 'only the surface is read, not the input')
})

test('realTestCases: a heading that only starts with "Real test", and a fenced example, are no test section', () => {
  const bullet = '- AC1 · UI · input: i · expected: e\n'
  assert.deepEqual(realTestCases(`## Real test examples\n${bullet}`), [])
  assert.deepEqual(realTestCases(`## Goal\n\`\`\`md\n## Real test\n${bullet}\`\`\`\n`), [])
  assert.deepEqual(realTestCases(`## Goal\n~~~\n## Real test\n${bullet}~~~\n## Real test\n- AC2 · CLI · input: i · expected: e\n`).map((c) => c.key), ['AC2#1'])
  assert.deepEqual(realTestCases(`## Real test  \n\`\`\`\n${bullet}\`\`\`\n${bullet}`).map((c) => c.key), ['AC1#1'], 'a fenced bullet inside the section is no case either')
})

// Fakes fs.renameSync (store.js imports it by name, so the ESM exports are re-synced); put back after fn.
function withRename(fake, fn) {
  const real = fs.renameSync
  fs.renameSync = fake(real)
  syncBuiltinESMExports()
  try { return fn() } finally { fs.renameSync = real; syncBuiltinESMExports() }
}
// Throws err on the first `times` renames (Infinity: all), then renames for real; calls.n counts them.
const failing = (err, times, calls) => (real) => (from, to) => { calls.n++; if (calls.n <= times) throw err; return real(from, to) }
const lockError = (code) => Object.assign(new Error(`${code}: rename`), { code })
const tmpFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith('.tmp'))
const tmpDir = () => mkdtempSync(join(tmpdir(), 'ardhan-retry-'))

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`atomicWrite retries a transient ${code} rename`, () => {
    const dir = tmpDir()
    const path = join(dir, 'A-x.json')
    const calls = { n: 0 }
    withRename(failing(lockError(code), 2, calls), () => atomicWrite(path, 'data'))
    assert.equal(calls.n, 3)
    assert.equal(readFileSync(path, 'utf8'), 'data')
    assert.deepEqual(tmpFiles(dir), [])
  })
}

test('atomicWrite throws ENOENT on the first try, without a wait', () => {
  const dir = tmpDir()
  const err = lockError('ENOENT')
  const calls = { n: 0 }
  // Counts sleeps, not time: the disk writes in atomicWrite can take 500 ms under a Windows virus scan.
  const wait = Atomics.wait
  let sleeps = 0
  Atomics.wait = (...a) => { sleeps++; return wait(...a) }
  try { assert.throws(() => withRename(failing(err, Infinity, calls), () => atomicWrite(join(dir, 'A-x.json'), 'data')), (e) => e === err) } finally { Atomics.wait = wait }
  assert.equal(calls.n, 1)
  assert.equal(sleeps, 0, 'no sleep before the throw')
  assert.deepEqual(tmpFiles(dir), [])
})

test('atomicWrite gives up on a rename that stays locked: the original error, under 5 s, no .tmp left', () => {
  const dir = tmpDir()
  const err = lockError('EPERM')
  const calls = { n: 0 }
  const t0 = Date.now()
  assert.throws(() => withRename(failing(err, Infinity, calls), () => atomicWrite(join(dir, 'A-x.json'), 'data')), (e) => e === err)
  assert.ok(calls.n > 1, 'it retried')
  assert.ok(Date.now() - t0 < 5000, 'total wait under 5 s')
  assert.deepEqual(tmpFiles(dir), [])
})

test('Store.update and Store.save survive a transient EPERM on the run file rename', () => {
  const store = new Store(tmpDir())
  const r = store.save(newRun(store, { sessionId: 's', repo: '/p/x', goal: 'x' }))
  withRename(failing(lockError('EPERM'), 1, { n: 0 }), () => store.update(r.id, (x) => { x.goal = 'changed' }))
  assert.equal(store.get(r.id).goal, 'changed')
  withRename(failing(lockError('EPERM'), 1, { n: 0 }), () => store.save({ ...store.get(r.id), stage: 'implement' }))
  assert.equal(store.get(r.id).stage, 'implement')
  assert.deepEqual(tmpFiles(store.runsDir), [])
})

test('mergeTodos: a new list replaces, merge changes items by id, a cancelled item leaves, a read or malformed call changes nothing', () => {
  const list = mergeTodos([], { todos: [{ id: '1', content: 'AC1 write it', status: 'in_progress' }, { id: '2', content: 'AC2 test it', status: 'pending' }] })
  assert.deepEqual(list, [{ id: '1', content: 'AC1 write it', status: 'in_progress' }, { id: '2', content: 'AC2 test it', status: 'pending' }])
  const next = mergeTodos(list, { merge: true, todos: [{ id: '1', status: 'completed' }, { id: '2', status: 'cancelled' }, { id: '3', content: 'AC2 again', status: 'in_progress' }, null] })
  assert.deepEqual(next, [{ id: '1', content: 'AC1 write it', status: 'completed' }, { id: '3', content: 'AC2 again', status: 'in_progress' }])
  for (const read of [undefined, {}, { merge: true }, { todos: 'x' }]) assert.equal(mergeTodos(next, read), next)
  assert.deepEqual(mergeTodos(next, { todos: [{ content: 'only this', status: 'pending' }] }), [{ content: 'only this', status: 'pending' }])
})

test('todoItem: the criterion, test case or Done-when line a todo names', () => {
  const of = (content, id) => todoItem({ content, id })
  assert.deepEqual([of('AC1 write the file'), of('ac2: test'), of('Run AC1#2 on a phone'), of('T1.3 commit'), of('AC10 last'), of('write it', 'AC4')], ['AC1', 'AC2', 'AC1#2', 'T1.3', 'AC10', 'AC4'])
  for (const none of [of('read the code'), of('MAC1 address'), of('T1 task'), todoItem(undefined)]) assert.equal(none, undefined)
})

test('specSections: needEdgeCases asks one question when the plan decides no edge case; `none: why` is an answer, a bare none is not', () => {
  const need = (s) => specSections(s, { needEdgeCases: true })
  const spec = (edge, rest = '## Open questions\nnone\n') => `# T\n## Scope\n- In: a.js\n${edge}${rest}## Risks\nnone\n`
  for (const edge of ['', '## Edge cases\n', '## Edge cases\nnone\n', '```\n## Edge cases\n- E1: x → y\n```\n']) {
    const out = need(spec(edge))
    assert.deepEqual(out.questions, [EDGE_CASES_QUESTION], edge)
    assert.ok(out.text.includes(EDGE_CASES_QUESTION)) // in the text that is hashed and shown
    assert.deepEqual(need(out.text).questions, [EDGE_CASES_QUESTION]) // still open, never twice
    assert.deepEqual(specSections(spec(edge)).questions, [])
  }
  for (const edge of ['## Edge cases\n- E1: retry → one row\n', '## Edge cases\n- none: docs only\n']) assert.deepEqual(need(spec(edge)), specSections(spec(edge)))
  assert.deepEqual(need(spec('', '## Open questions\n- Which rate?\n')).questions, ['Which rate?', EDGE_CASES_QUESTION])
  assert.match(need('# T\n## Goal\nx').text, /^# T\n## Goal\nx\n## Open questions\n- The plan/) // no section to put it after
  assert.deepEqual([hasEdgeCases(spec('## Edge cases\n- E1: a → b\n')), hasEdgeCases(spec('## Edge cases\n- none: docs\n')), hasEdgeCases(spec('')), hasEdgeCases(undefined)], [true, false, false, false])
})
