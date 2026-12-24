import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { failureNames, failureFiles, onlyTests } from '../src/checks.js'
import { checkItems, isConfigError, runChecks } from '../src/runner.js'
import { commandArgv, nodeRunner } from '../src/proc.js'

test('failure names from node --test, TAP and Jest', () => {
  const spec = '✖ sum (1.039093ms)\n✖ shout (0.39ms)\nℹ tests 2\n\n✖ failing tests:\n\ntest at all.test.mjs:3:1\n✖ sum (1.039093ms)\n  AssertionError'
  assert.deepEqual([...failureNames(spec)], ['sum', 'shout'])
  assert.deepEqual([...failureNames('ok 1 - a\nnot ok 2 - b # TODO\nnot ok 3 - c')], ['b', 'c'])
  assert.deepEqual([...failureNames('  ● Cart › adds an item\n  ● Cart › removes')], ['Cart › adds an item', 'Cart › removes'])
})

test('a test that also fails on the base is pre-existing when the output format is node --test', () => {
  const base = { unit: { fp: 'x', names: ['sum', 'shout'] } }
  const now = [{ name: 'unit', status: 'FAIL', fp: 'y', failures: [...failureNames('✖ sum (1ms)')], output: '✖ sum (1ms)' }]
  assert.deepEqual(checkItems(now, base), { items: [], preexisting: ['unit'] })
})

const NODE = 'ℹ tests 3\n✖ sum (1.1ms)\n✖ shout (0.4ms)\n\n✖ failing tests:\n\ntest at test/sum.test.mjs:3:1\n✖ sum (1.039093ms)\n  AssertionError\n\ntest at test/ui/shout.test.mjs:9:27\n✖ shout (0.39ms)\n  AssertionError'

test('failureFiles: node --test reads the test at line above each summary failure', () => {
  assert.deepEqual([...failureFiles(NODE)], [['sum', 'test/sum.test.mjs'], ['shout', 'test/ui/shout.test.mjs']])
})

test('failureFiles: vitest FAIL and pytest FAILED lines', () => {
  assert.deepEqual([...failureFiles(' FAIL  src/cart.test.ts > Cart > adds\nFAILED tests/test_a.py::test_x - assert 1 == 2')],
    [['src/cart.test.ts > Cart > adds', 'src/cart.test.ts'], ['tests/test_a.py::test_x', 'tests/test_a.py']])
})

test('failureFiles: an absolute or file:// path inside the repo is made repo-relative, one outside the repo is left out', () => {
  const out = 'test at /w/repo/test/a.test.mjs:1:1\n✖ a (1ms)\ntest at file:///w/repo/test/b.test.mjs:2:2\n✖ b (1ms)\ntest at /elsewhere/c.test.mjs:1:1\n✖ c (1ms)\ntest at ../d.test.mjs:1:1\n✖ d (1ms)'
  assert.deepEqual([...failureFiles(out, '/w/repo')], [['a', 'test/a.test.mjs'], ['b', 'test/b.test.mjs']])
  assert.deepEqual([...failureFiles(out)], []) // no repo to be relative to: unknown, never a guess
})

test('failureFiles: an inline failure with no test at line, a name in two files, and no output give no file', () => {
  assert.deepEqual([...failureFiles('✖ lone (1ms)')], [])
  assert.deepEqual([...failureFiles('test at a.test.mjs:1:1\n✖ same (1ms)\ntest at b.test.mjs:1:1\n✖ same (1ms)')], [])
  assert.deepEqual([...failureFiles(undefined)], [])
})

const owns = (p) => p === 'test/sum.test.mjs'
const fail = (over = {}) => ({ name: 'unit', status: 'FAIL', fp: 'f', command: 'npm test', output: NODE, failures: [...failureNames(NODE)], ...over })

test('checkItems with owns: a failure in a file the task does not own is handed over, an owned one stays a repair item', () => {
  const r = checkItems([fail()], {}, { owns })
  assert.deepEqual(r.handed, [{ file: 'test/ui/shout.test.mjs', name: 'shout' }])
  assert.equal(r.items.length, 1)
  assert.match(r.items[0].text, /1 NEW failure\(s\) this change caused \(1 more fail[^\n]*handed to the integration round[^\n]*\):\n- sum\n/)
  assert.ok(!r.items[0].text.includes('shout')) // neither its name nor its output
  assert.match(r.items[0].text, /\ntest at test\/sum\.test\.mjs:3:1\n✖ sum \(1\.039093ms\)\n {2}AssertionError\n```$/) // the owned failure's block of the summary
  assert.match(r.items[0].fp, /^check:unit:sum$/)
})

test('checkItems with owns: every failure handed over is no item and no preexisting entry', () => {
  const r = checkItems([fail()], {}, { owns: () => false })
  assert.deepEqual(r, { items: [], preexisting: [], handed: [{ file: 'test/sum.test.mjs', name: 'sum' }, { file: 'test/ui/shout.test.mjs', name: 'shout' }] })
})

test('checkItems with owns: unknown files, ERROR status and no names stay repair items', () => {
  const inline = '✖ sum (1ms)' // no test at line: the file cannot be read
  const a = checkItems([fail({ output: inline, failures: ['sum'] })], {}, { owns: () => false })
  assert.equal(a.items.length, 1)
  assert.deepEqual(a.handed, [])
  const b = checkItems([fail({ status: 'ERROR' })], {}, { owns: () => false })
  assert.equal(b.items.length, 1)
  assert.deepEqual(b.handed, [])
  const c = checkItems([fail({ output: 'boom', failures: [] })], {}, { owns: () => false })
  assert.equal(c.items.length, 1)
  assert.deepEqual(c.handed, [])
})

test('checkItems with owns: nothing to hand over gives the same item as without owns', () => {
  const r = checkItems([fail()], {}, { owns: () => true })
  assert.deepEqual({ items: r.items, preexisting: r.preexisting }, checkItems([fail()], {}))
  assert.deepEqual(r.handed, [])
})

test('checkItems with owns: a failure that already fails on the base stays preexisting, not handed', () => {
  const base = { unit: { fp: 'x', names: ['shout'] } }
  const r = checkItems([fail()], base, { owns })
  assert.deepEqual(r.handed, [])
  assert.equal(r.items.length, 1)
  assert.match(r.items[0].text, /1 other failure\(s\) already fail on the base commit/)
  const all = checkItems([fail()], { unit: { fp: 'x', names: ['sum', 'shout'] } }, { owns: () => false })
  assert.deepEqual(all, { items: [], preexisting: ['unit'], handed: [] })
})

test('checkItems with owns: files in the result (failureFiles) win over the output', () => {
  const r = checkItems([fail({ failureFiles: { sum: 'src/x.test.mjs', shout: 'test/sum.test.mjs' } })], {}, { owns })
  assert.deepEqual(r.handed, [{ file: 'src/x.test.mjs', name: 'sum' }])
})

test('checkItems with owns: a mixed item without a block it can filter shows no raw output', () => {
  const out = '✖ sum (1ms)\n✖ shout (1ms)\ntest at test/ui/shout.test.mjs:9:27\n✖ shout (1ms)\n  AssertionError'
  const r = checkItems([fail({ output: out, failures: ['sum', 'shout'], failureFiles: { shout: 'test/ui/shout.test.mjs' } })], {}, { owns })
  assert.deepEqual(r.handed, [{ file: 'test/ui/shout.test.mjs', name: 'shout' }])
  assert.ok(!r.items[0].text.includes('shout (') && !r.items[0].text.includes('```'), r.items[0].text)
})

test('failureFiles: a name that also fails at a location that cannot be read is unknown, whichever comes first', () => {
  const at = (f, n) => `test at ${f}:1:1\n✖ ${n} (1ms)\n`
  assert.deepEqual([...failureFiles(at('test/other.test.mjs', 'same') + at('/external/test.test.mjs', 'same'), '/w/repo')], [])
  assert.deepEqual([...failureFiles(at('/external/test.test.mjs', 'same') + at('test/other.test.mjs', 'same'), '/w/repo')], [])
})

test('failureFiles: a repo path with an accent or parentheses is a file; a control character is not', () => {
  const at = (f) => `test at ${f}:1:1\n✖ n (1ms)\n`
  assert.deepEqual([...failureFiles(at('test/café.test.mjs'))], [['n', 'test/café.test.mjs']])
  assert.deepEqual([...failureFiles(at('test/(legacy)/smoke [x].test.mjs'))], [['n', 'test/(legacy)/smoke [x].test.mjs']])
  assert.deepEqual([...failureFiles(at('test/a\u0001.test.mjs'))], [])
})

test('failureFiles: a relative path is relative to the folder the reporter ran in; an unknown folder leaves it unknown', () => {
  const out = 'test at test/smoke.test.mjs:1:1\n✖ n (1ms)\ntest at /w/repo/test/abs.test.mjs:1:1\n✖ m (1ms)'
  assert.deepEqual([...failureFiles(out, '/w/repo', '/w/repo/packages/web')], [['n', 'packages/web/test/smoke.test.mjs'], ['m', 'test/abs.test.mjs']])
  assert.deepEqual([...failureFiles(out, '/w/repo', null)], [['m', 'test/abs.test.mjs']])
  assert.deepEqual([...failureFiles(out, '/w/repo', '/w/repo')], [['n', 'test/smoke.test.mjs'], ['m', 'test/abs.test.mjs']])
})

test('checkItems: a failure with no fingerprint and no names is not a baseline match, with or without a baseline record', () => {
  const r = [{ name: 'unit', status: 'FAIL', output: 'boom', command: 'npm test' }]
  assert.equal(checkItems(r, {}).items.length, 1)
  assert.deepEqual(checkItems(r, {}).preexisting, [])
  assert.equal(checkItems(r, { unit: {} }).items.length, 1)
  assert.equal(checkItems(r, {}, { owns: () => false }).items.length, 1)
  assert.deepEqual(checkItems([{ ...r[0], fp: 'f' }], { unit: { fp: 'f', names: [] } }).preexisting, ['unit']) // a real match still is
})

test('runChecks: a command that runs from another folder leaves relative test paths unknown; a plain one reads them', async () => {
  const stdout = 'test at test/smoke.test.mjs:1:1\n✖ n (1ms)'
  const go = async (command) => (await runChecks(async () => ({ stdout, stderr: '', code: 1, ms: 1 }), '/w/repo', [{ name: 'unit', command }])).results[0].failureFiles
  assert.deepEqual(await go('npm --prefix packages/web test'), {})
  assert.deepEqual(await go('cd packages/web && node --test'), {})
  assert.deepEqual(await go('node --test'), { n: 'test/smoke.test.mjs' })
})

test('failureFiles: a vitest project label means the path is relative to that project root, so the file is unknown and an owned failure stays a repair item', () => {
  // packages/web/src/x.test.ts in a vitest.workspace project "web": vitest prints the path from packages/web, not from the repo
  const out = ' FAIL  |web| src/x.test.ts > Cart > adds\n FAIL  src/y.test.ts > Cart > removes'
  assert.deepEqual([...failureFiles(out, '/w/repo')], [['src/y.test.ts > Cart > removes', 'src/y.test.ts']])
  const one = ' FAIL  |web| src/x.test.ts > Cart > adds'
  const r = checkItems([{ name: 'unit', status: 'FAIL', fp: 'f', command: 'vitest run', output: one, failures: [...failureNames(one)], failureFiles: Object.fromEntries(failureFiles(one, '/w/repo')) }], {}, { owns: (p) => p === 'packages/web/src/x.test.ts' })
  assert.equal(r.items.length, 1)
  assert.deepEqual(r.handed, [])
})

test('runChecks: in a JS workspace relative test paths stay unknown, whatever command ran the tests', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'ws-'))
  try {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    const stdout = 'test at test/smoke.test.mjs:1:1\n✖ n (1ms)'
    const go = async (command) => (await runChecks(async () => ({ stdout, stderr: '', code: 1, ms: 1 }), repo, [{ name: 'unit', command }])).results[0].failureFiles
    for (const c of ['pnpm -F web test', 'yarn workspace web test', 'lerna run test', 'npm test']) assert.deepEqual(await go(c), {}, c)
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

test('runChecks: spawnError of the runner reaches the result; a test that only prints ENOENT has none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-'))
  try {
    const real = nodeRunner()
    const [bad] = (await runChecks(real, dir, [{ name: 'unit', command: 'NOPE_VAR=1 node x.mjs' }])).results
    assert.equal(bad.status, 'ERROR')
    assert.match(bad.spawnError, /ENOENT/)
    // a runner that reports nothing (a test printing the same words, exit 1): a plain FAIL
    const printed = (await runChecks(real, dir, [{ name: 'unit', command: `node -e "console.log('spawn foo ENOENT');process.exit(1)"` }])).results[0]
    assert.equal(printed.status, 'FAIL')
    assert.equal(printed.spawnError, undefined)
    // exit 127 after printing it: the child's own exit, no launch failure: a normal FAIL too
    const gone = (await runChecks(real, dir, [{ name: 'unit', command: `node -e "console.log('spawn foo ENOENT');process.exit(127)"` }])).results[0]
    assert.equal(gone.status, 'FAIL')
    assert.equal(gone.spawnError, undefined)
    // exit 127 whose output says a program was not found is still no test result
    const shell = (await runChecks(real, dir, [{ name: 'unit', command: `node -e "console.error('bash: foo: command not found');process.exit(127)"` }])).results[0]
    assert.equal(shell.status, 'ERROR')
    assert.equal(shell.spawnError, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runChecks: a check that cannot start ends the batch at once: a hanging sibling is stopped, not waited for', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-'))
  try {
    writeFileSync(join(dir, 'hang.mjs'), 'setInterval(() => {}, 1000)')
    const t0 = Date.now()
    const { results } = await runChecks(nodeRunner(), dir, [{ name: 'hang', command: 'node hang.mjs' }, { name: 'unit', command: 'NOPE_VAR=1 node x.mjs' }], { timeoutMs: 60_000, stopOnConfigError: true })
    assert.ok(Date.now() - t0 < 20_000, `${Date.now() - t0} ms`)
    const [hang, unit] = results
    assert.match(unit.spawnError, /ENOENT/)
    assert.equal(hang.status, 'ERROR')
    assert.equal(hang.cancelled, true)
    // an outside stop is no cancel of ours: its checks stay as they came back
    const stop = new AbortController()
    stop.abort()
    const { results: stopped } = await runChecks(nodeRunner(), dir, [{ name: 'a', command: 'node hang.mjs' }, { name: 'b', command: 'node hang.mjs' }], { signal: stop.signal })
    assert.ok(stopped.every((r) => r.cancelled === undefined && r.status === 'FAIL'), JSON.stringify(stopped))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runChecks: without stopOnConfigError a check that cannot start leaves its siblings to run to their own result (MR review, hook loop, resolve)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-'))
  try {
    writeFileSync(join(dir, 'fail.mjs'), 'console.log("real regression");process.exit(1)')
    const { results } = await runChecks(nodeRunner(), dir, [{ name: 'unit', command: 'node fail.mjs' }, { name: 'lint', command: 'NOPE_VAR=1 node x.mjs' }])
    const [unit, lint] = results
    assert.match(lint.spawnError, /ENOENT/)
    assert.equal(unit.status, 'FAIL')
    assert.equal(unit.cancelled, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runChecks: only a not-found, not-allowed or not-executable launch error is a config error; EMFILE is not', async () => {
  assert.deepEqual(['ENOENT', 'EACCES', 'ENOEXEC', 'spawn x ENOENT', 'x: not found'].map(isConfigError), [true, true, true, true, true])
  assert.deepEqual(['EMFILE', 'EAGAIN', 'spawn EMFILE', undefined].map(isConfigError), [false, false, false, false])
  const run = async (argv) => (argv[0] === 'a' ? { code: 127, stdout: '', stderr: 'spawn a EMFILE', ms: 1, spawnError: 'EMFILE' } : { code: 0, stdout: '', stderr: '', ms: 1 })
  const { results } = await runChecks(run, '/w', [{ name: 'a', command: 'a' }, { name: 'b', command: 'b' }])
  assert.deepEqual(results.map((r) => [r.status, r.cancelled]), [['ERROR', undefined], ['PASS', undefined]]) // no batch stop for it
})

// onlyTests: a check command that runs only the named Jest or Vitest tests (real names from one run)
const JEST_NAMES = [
  "ContactForm — Story 2.4 › Save › clears the label when 'None' is picked",
  'ContactForm — Story 2.4 › Save › calls PUT and shows success toast on submit',
  'ContactForm — Story 2.4 › Validation › does NOT call PUT when required fields are empty',
]
const pkg = (scripts) => { const d = mkdtempSync(join(tmpdir(), 'only-')); writeFileSync(join(d, 'package.json'), JSON.stringify({ scripts })); return d }
const only = (command, names = JEST_NAMES, repo = '/nowhere', opts) => onlyTests({ name: 'unit', command }, names, repo, opts)
const pattern = (c) => commandArgv(c.command).at(-1)

test('onlyTests: a direct jest call gets one anchored -t pattern that matches each Jest full name', () => {
  for (const command of ['node jest.mjs', 'npx jest', 'pnpm exec jest --ci']) {
    const c = only(command)
    assert.deepEqual(Object.keys(c), ['name', 'command', 'stage'])
    assert.equal(c.name, 'unit')
    assert.equal(c.stage, 'fast')
    const argv = commandArgv(c.command)
    assert.deepEqual(argv.slice(-2, -1), ['-t'], c.command)
    assert.equal(argv.length, commandArgv(command).length + 2) // the pattern is one argv entry
    const re = new RegExp(pattern(c), 'i')
    for (const n of JEST_NAMES) assert.ok(re.test(n.replaceAll(' › ', ' ')), n) // Jest joins the titles with a space
    assert.ok(!re.test('ContactForm — Story 2.4 Save clears the label')) // anchored: a prefix is not a match
  }
  assert.equal(pattern(only('node jest.mjs')), `^(${JEST_NAMES.map((n) => n.replaceAll(' › ', ' ').replace('.', '\\.')).join('|')})$`)
})

test('onlyTests: vitest drops the file segment and turns " > " into a space; a quote becomes a dot', () => {
  const c = only('pnpm exec vitest run', ['src/cart.test.ts > Cart > adds "x" (1)', '|web| src/a.test.ts > Cart > $5+'])
  assert.equal(pattern(c), '^(Cart adds .x. \\(1\\)|Cart \\$5\\+)$')
  assert.equal(c.command.startsWith('pnpm exec vitest run -t "'), true)
})

test('onlyTests: through a package script npm gets " -- -t", pnpm and yarn get " -t"; the script is read from package.json', () => {
  const repo = pkg({ test: 'jest --ci', 'test:v': 'vitest run', lint: 'eslint .', both: 'jest && eslint', pre: 'prisma generate && jest', filtered: 'turbo run test' })
  try {
    assert.match(only('npm run test --silent', JEST_NAMES, repo).command, /^npm run test --silent -- -t "\^\(.*\)\$"$/)
    assert.match(only('npm test', JEST_NAMES, repo).command, /^npm test -- -t "/)
    assert.match(only('pnpm run test:v', JEST_NAMES, repo).command, /^pnpm run test:v -t "/)
    assert.match(only('yarn test', JEST_NAMES, repo).command, /^yarn test -t "/)
    assert.match(only('npm run pre', JEST_NAMES, repo).command, / -- -t "/) // the runner is the last command of the script
    // no known runner, the runner is not the last command, a turbo script, a missing script or package.json: today's behaviour
    for (const c of ['npm run lint', 'npm run both', 'npm run filtered', 'npm run nope', 'make test']) assert.equal(only(c, JEST_NAMES, repo), null, c)
    assert.equal(only('npm run test', JEST_NAMES, '/no/such/repo'), null)
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

test('onlyTests: null for a --filter command, for a command that takes {files}, for no name and for more than 50 names', () => {
  assert.equal(only('pnpm --filter web exec vitest run'), null)
  assert.equal(only('pnpm exec vitest related --run {files}'), null)
  assert.equal(only('node jest.mjs', []), null)
  const many = (n) => Array.from({ length: n }, (_, i) => `Suite › test ${i}`)
  assert.equal(only('node jest.mjs', many(51)), null)
  assert.ok(only('node jest.mjs', many(50)))
})

test('onlyTests: a runner other than Jest and Vitest is null (node --test, pytest, go)', () => {
  for (const c of ['node --test', 'python -m pytest -q', 'go test ./...', 'cargo test']) assert.equal(only(c, ['a', 'b']), null, c)
})

test('onlyTests: a runner name that is only an argument or a file name is null (node --test test/jest.test.mjs, echo jest)', () => {
  for (const c of ['node --test test/jest.test.mjs', 'node --test jest.mjs', 'echo jest', 'node build.mjs jest', 'npx eslint vitest.config.js', 'python -m pytest jest']) assert.equal(only(c), null, c)
  const repo = pkg({ a: 'echo jest', b: 'node --test test/vitest.test.mjs', c: 'CI=1 jest', d: 'cross-env CI=1 jest', e: 'jest > out.txt', f: 'jest -t one', g: 'jest -- src', h: 'jest &' })
  try { for (const s of 'abcdefgh') assert.equal(only(`npm run ${s}`, JEST_NAMES, repo), null, s) } finally { rmSync(repo, { recursive: true, force: true }) }
  assert.equal(only('node jest.mjs -t one'), null) // already filtered
  assert.equal(only('node jest.mjs --testNamePattern=one'), null)
  assert.equal(only('node jest.mjs -- src'), null) // what follows `--` is positional
})

test('onlyTests: an npm command that already forwards arguments gets the option after them, never a second `--`', () => {
  const repo = pkg({ test: 'jest' })
  try {
    for (const command of ['npm run test -- --runInBand', 'npm test --silent -- --runInBand --ci']) {
      const c = only(command, JEST_NAMES, repo)
      const argv = commandArgv(c.command)
      assert.equal(argv.filter((a) => a === '--').length, 1, c.command)
      assert.deepEqual(argv.slice(0, -2), commandArgv(command), c.command) // the forwarded arguments are kept as they were
      assert.equal(argv.at(-2), '-t')
      assert.ok(new RegExp(argv.at(-1), 'i').test(JEST_NAMES[0].replaceAll(' › ', ' ')))
    }
    assert.match(only('pnpm run test --runInBand', JEST_NAMES, repo).command, /^pnpm run test --runInBand -t "/)
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

test('onlyTests: the script comes from the manifest given (the commit the command runs on), not from the repo folder', () => {
  const head = pkg({ test: 'jest' }) // head's script is a bare jest; the base's one ends in `true`
  try {
    const base = JSON.stringify({ scripts: { test: 'jest && true' } })
    assert.equal(only('npm run test', JEST_NAMES, head, { manifest: base }), null)
    assert.ok(only('npm run test', JEST_NAMES, head, { manifest: JSON.stringify({ scripts: { test: 'jest' } }) }))
    assert.equal(only('npm run test', JEST_NAMES, head, { manifest: '' }), null) // no package.json at that commit
    assert.ok(only('node jest.mjs', JEST_NAMES, head, { manifest: '' })) // a direct call needs none
  } finally { rmSync(head, { recursive: true, force: true }) }
})

test('onlyTests: on win32 a package-manager shim is null (cmd /c re-reads % in the pattern); a direct node call is not', () => {
  const repo = pkg({ test: 'jest' })
  try {
    const names = ["Suite › shows %PATH% as typed"]
    for (const command of ['npm run test', 'pnpm exec jest', 'npx jest', 'yarn test']) assert.equal(only(command, names, repo, { platform: 'win32' }), null, command)
    const c = only('node jest.mjs', names, repo, { platform: 'win32' })
    assert.equal(commandArgv(c.command, 'win32').at(-1), '^(Suite shows %PATH% as typed)$') // spawn without a shell keeps it as it is
    assert.ok(only('npm run test', names, repo, { platform: 'linux' }))
  } finally { rmSync(repo, { recursive: true, force: true }) }
})
