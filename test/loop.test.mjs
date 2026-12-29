import './own-temp.mjs' // first: leftovers() reads the temp folder
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { evaluateStop, decideStop, baseFailuresAt, regressionGate } from '../src/loop.js'
import { isHarnessFailure, ranNoTest } from '../src/runner.js'
import { levelOf, isDoc, homeProjectFile } from '../src/checks.js'
import { baseline, changes, addedLines, lineMap, gitText, DIFF_FLAGS, UNREAD, uncommittedHashes } from '../src/repo.js'

const run = nodeRunner()

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  // A check that fails while src/app.js contains "BUG".
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('src/app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 2 }))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

test('uncommittedHashes: the review snapshot reads no link and no oversized file', { skip: process.platform === 'win32' }, async () => {
  const repo = await makeRepo()
  rmSync(join(repo, 'src/app.js'))
  symlinkSync('/dev/zero', join(repo, 'src/app.js'))
  rmSync(join(repo, 'check.mjs'))
  writeFileSync(join(repo, 'big.bin'), Buffer.alloc(16 * 1024 * 1024 + 1))
  writeFileSync(join(repo, 'new.js'), 'x\n')
  const x = '73cb3858a687a8494ca3323053016282f3dad39d42cf62ca4e79dda2aac7d9ac' // sha256 of "x\n"
  assert.deepEqual(await uncommittedHashes(run, repo), { 'src/app.js': null, 'check.mjs': 'missing', 'big.bin': null, 'new.js': x })
})

test('docs vs build files', () => {
  assert.equal(isDoc('README.md'), true)
  assert.equal(isDoc('requirements.txt'), false)
  assert.equal(isDoc('CMakeLists.txt'), false)
  assert.equal(levelOf({ 'README.md': 3 }).level, 0)
  assert.equal(levelOf({ 'src/a.ts': 3 }).level, 1)
  assert.equal(levelOf({ 'src/auth/login.ts': 3 }).level, 2)
  assert.equal(levelOf({ 'src/a.ts': 200 }).level, 2)
})

test('levelOf: the new default paths are risky, with or without added lines', () => {
  const paths = ['src/routes/user.ts', 'app/api/pay/route.ts', 'src/middleware.ts', 'src/webhooks/stripe.ts', 'src/uploads/img.ts', 'src/session.ts',
    'src/jwt.ts', 'src/oauth/cb.ts', 'db/rls.sql', 'db/x.sql', 'src/policies/a.ts', 'package.json', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json',
    '.github/workflows/ci.yml', '.gitlab-ci.yml', 'Dockerfile', 'docker-compose.dev.yml', '.env', '.env.example', 'src/App/App.csproj']
  for (const f of paths) {
    for (const opts of [undefined, { added: {} }]) {
      const lv = levelOf({ [f]: 1 }, opts)
      assert.equal(lv.level, 2, f)
      assert.deepEqual(lv.risky, [f])
    }
  }
  assert.equal(levelOf({ 'src/apix.ts': 1, 'src/a.ts': 1 }).level, 1) // a name that only starts like one is not
})

test('levelOf: an added risky construct makes a non-test code file risky, also with the project\'s own riskyPaths', () => {
  const bad = {
    sql: 'const r = await db.query(`select * from users where id = ${id}`)',
    sqlConcat: "db.query('select * from users where id = ' + id)",
    exec: 'exec(cmd)',
    execTpl: 'child_process.execSync(`git ${arg}`)',
    spawn: 'spawn(bin, args)',
    eval: 'eval(code)',
    fn: 'const f = new Function("a", body)',
    fetch: 'await fetch(url)',
    fetchTpl: 'await fetch(`${base}/x`)',
    axios: 'axios.get(target)',
    html: '<div dangerouslySetInnerHTML={{ __html: h }} />',
    vhtml: '<p v-html="msg"></p>',
    inner: 'el.innerHTML = msg',
    cookie: 'res.cookie("sid", sid)',
    jwt: 'const t = jwt.verify(token, key)',
    sqlColumns: 'db.query(`SELECT ${columns} FROM users`)',
    sqlColumnsConcat: "db.query('select ' + cols + ' from users')",
    sqlTable: 'db.query(`UPDATE ${table} SET a = 1`)',
    windowFetch: 'window.fetch(url)',
    globalEval: 'globalThis.eval(code)',
    spacedFetch: 'fetch (url)',
    optionalFetch: 'window?.fetch?.(url)',
    spacedCp: 'child_process . exec (cmd)',
  }
  for (const [name, text] of Object.entries(bad)) {
    const lv = levelOf({ 'src/a.ts': 1 }, { riskyPaths: 'never-matches', added: { 'src/a.ts': [text] } })
    assert.equal(lv.level, 2, name)
    assert.deepEqual(lv.risky, ['src/a.ts'], name)
  }
  // addedLines entries work too
  assert.equal(levelOf({ 'src/a.ts': 1 }, { added: { 'src/a.ts': [{ line: 3, text: 'eval(x)' }] } }).level, 2)
})

test('levelOf: safe added lines, test files and calls without added stay as they were', () => {
  const ok = ['const r = await db.query("select * from users where id = $1", [id])', 'exec("ls -la")', 'fetch("https://x.test/a")',
    'const m = re.exec(line)', 'el.innerHTML == ""', 'const evaluate = 1', "const q = 'select a from b'", 'run(`fixed`)',
    'client.fetch(url)', 'prefetch(url)', 'redis.eval(script)', 'const msg = `selected ${n} items from the list`', 'db.query("select a, b from t")']
  for (const text of ok) assert.equal(levelOf({ 'src/a.ts': 1 }, { added: { 'src/a.ts': [text] } }).level, 1, text)
  for (const f of ['test/a.test.mjs', 'tests/a.js', 'src/__tests__/a.ts', 'src/a.spec.ts', 'fixtures/a.js', 'src/fixtures/a.js']) {
    assert.equal(levelOf({ [f]: 1 }, { added: { [f]: ['eval(x)'] } }).level, 1, f)
  }
  assert.equal(levelOf({ 'src/a.ts': 1 }).level, 1) // no `added`: the path alone decides
  assert.equal(levelOf({ 'src/a.ts': 1 }, { added: {} }).level, 1)
  assert.equal(levelOf({ 'README.md': 1 }, { added: { 'README.md': ['eval(x)'] } }).level, 0) // docs stay docs
})

test('levelOf: a huge added line (minified bundle, SQL dump) is scanned in linear time', () => {
  const line = 'select a from b where x = '.repeat(5000) // 130KB; the old pattern needed minutes
  const t = Date.now()
  levelOf({ 'src/a.ts': 1 }, { added: { 'src/a.ts': [line] } })
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t}ms`)
  assert.equal(levelOf({ 'src/a.ts': 1 }, { added: { 'src/a.ts': ['select a from b where x = ' + '${id}'] } }).level, 2)
})

test('addedLines: added lines with numbers since base; untracked files, no binaries, no agent folders, no deleted files', async () => {
  const repo = await makeRepo()
  const base = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 1\nconst k = 2\nconst j = 3\n')
  writeFileSync(join(repo, 'src', 'new.js'), 'one\ntwo\n')
  writeFileSync(join(repo, 'src', 'bin.dat'), Buffer.from([1, 0, 2, 0]))
  writeFileSync(join(repo, 'src', 'with space "q".js'), 'sp\n')
  mkdirSync(join(repo, '.claude'))
  writeFileSync(join(repo, '.claude', 'x.md'), 'agent\n')
  await git(run, repo, ['add', 'src/app.js'])
  await git(run, repo, ['commit', '-q', '-m', 'two'])
  const got = await addedLines(run, repo, base)
  assert.deepEqual(got['src/app.js'], [{ line: 2, text: 'const k = 2' }, { line: 3, text: 'const j = 3' }])
  assert.deepEqual(got['src/new.js'], [{ line: 1, text: 'one' }, { line: 2, text: 'two' }])
  assert.deepEqual(got['src/with space "q".js'], [{ line: 1, text: 'sp' }])
  assert.equal('src/bin.dat' in got, false)
  assert.equal('.claude/x.md' in got, false)
  rmSync(join(repo, 'check.mjs'))
  assert.equal('check.mjs' in (await addedLines(run, repo, base)), false) // deleted: no added lines
  assert.deepEqual(Object.keys(await addedLines(run, repo, 'no-such-ref')).sort(), ['src/new.js', 'src/with space "q".js']) // unknown base: diffs against HEAD
})

test('lineMap: where each line of the old commit is in the new one; a changed or removed line is nowhere', async () => {
  const repo = await makeRepo()
  const put = async (text) => { writeFileSync(join(repo, 'src', 'app.js'), text); await git(run, repo, ['commit', '-q', '-am', 'x']); return (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim() }
  const old = await put('a\nb\nc\nd\ne\nf\n')
  await put('a\nnew\nb\nC\nd\nf\nlast\n') // inserted after 1, line 3 changed, line 5 removed, one appended
  const moved = lineMap(await gitText(run, repo, 'diff', [...DIFF_FLAGS, '--no-renames', old, 'HEAD']))
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => moved('src/app.js', n)), [1, 3, null, 5, null, 6])
  assert.equal(moved('check.mjs', 4), 4) // not in the diff: unchanged
  assert.equal(moved('constructor', 4), 4)
})

test('changes and lineMap: a file whose name holds a CR, a newline or U+2028 keeps its name, so levelOf sees it', async () => {
  const repo = await makeRepo()
  const names = ['\r', '\n', '\u2028'].map((c) => `src/auth/a${c}b.js`)
  const put = async (text) => {
    mkdirSync(join(repo, 'src', 'auth'), { recursive: true })
    for (const name of names) writeFileSync(join(repo, name), text)
    await git(run, repo, ['add', '-A'])
    await git(run, repo, ['commit', '-q', '-m', 'odd'])
    return (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  }
  const old = await put('a\n')
  await put('new\na\n')
  const files = await changes(run, repo, old)
  assert.deepEqual(Object.keys(files).sort(), [...names].sort())
  assert.equal(levelOf(files).level, 2)
  const moved = lineMap(await gitText(run, repo, 'diff', [...DIFF_FLAGS, '--no-renames', old, 'HEAD']))
  for (const name of names) assert.equal(moved(name, 1), 2, JSON.stringify(name))
})

test('addedLines: CRLF line ends are not part of the text, and .gitattributes cannot hide a file as binary', async () => {
  const repo = await makeRepo()
  const base = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  writeFileSync(join(repo, '.gitattributes'), '*.js binary\n')
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 1\r\nconst k = 2\r\n')
  writeFileSync(join(repo, 'src', 'new.js'), 'one\r\ntwo\r\n')
  const got = await addedLines(run, repo, base)
  assert.ok(got['src/app.js'].some((l) => l.text === 'const k = 2'), JSON.stringify(got['src/app.js']))
  assert.deepEqual(got['src/new.js'].map((l) => l.text), ['one', 'two'])
  assert.equal(got[UNREAD], undefined)
})

test('addedLines: a diff longer than the runner keeps is read whole', async () => {
  const repo = await makeRepo()
  const base = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  writeFileSync(join(repo, 'a-first.js'), 'first line\n')
  writeFileSync(join(repo, 'z-big.js'), `${'x'.repeat(99)}\n`.repeat(100_000)) // 10 MB of added lines
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'big'])
  const got = await addedLines(run, repo, base)
  assert.deepEqual(got['a-first.js'], [{ line: 1, text: 'first line' }])
  assert.equal(got['z-big.js'].length, 100_000)
})

test('addedLines: a failed diff throws; an untracked link or oversized file is listed as unread, never silently skipped', async () => {
  const repo = await makeRepo()
  const failing = async (argv, opts) => (argv.includes('diff') ? { code: 128, stdout: '', stderr: 'fatal: broken', ms: 0 } : run(argv, opts))
  await assert.rejects(addedLines(failing, repo, 'HEAD'), /git diff failed \(exit 128\)/)
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  writeFileSync(join(outside, 'k.js'), 'outside\n')
  symlinkSync(join(outside, 'k.js'), join(repo, 'link.js'))
  writeFileSync(join(repo, 'huge.js'), Buffer.alloc(17 * 1024 * 1024, 'x'))
  const got = await addedLines(run, repo, 'HEAD')
  assert.deepEqual(got[UNREAD].map((u) => u.file).sort(), ['huge.js', 'link.js'])
  assert.equal(got['link.js'], undefined)
})

test('loop: pass, fail → repair, repeat-stop without edit is not let through, then give up', async () => {
  const repo = await makeRepo()
  const state = { base: await baseline(run, repo) }
  // nothing changed
  assert.equal((await evaluateStop({ run, repo, state })).outcome, 'skip')
  // a good change passes
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 2\n')
  const pass = await evaluateStop({ run, repo, state })
  assert.equal(pass.outcome, 'pass', JSON.stringify(pass))
  // a bad change is sent back
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 3 // BUG\n')
  const fail = await evaluateStop({ run, repo, state })
  assert.equal(fail.outcome, 'repair')
  assert.match(fail.steer, /app\.js has a BUG/)
  // the agent stops again without editing: that is not let through
  const again = await evaluateStop({ run, repo, state })
  assert.equal(again.outcome, 'blocked')
  assert.match(again.steer, /still fail/)
  // ...but only once (no infinite loop)
  assert.equal((await evaluateStop({ run, repo, state })).outcome, 'gave-up')
  // more failing edits exhaust the rounds
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 4 // BUG\n')
  assert.equal((await evaluateStop({ run, repo, state })).outcome, 'repair')
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 5 // BUG\n')
  assert.equal((await evaluateStop({ run, repo, state })).outcome, 'gave-up')
})

test('user edits made before the prompt are not blamed on the agent', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 9 // BUG (the user is mid-edit)\n')
  const state = { base: await baseline(run, repo) }
  writeFileSync(join(repo, 'README.md'), 'docs\n')
  const r = await evaluateStop({ run, repo, state })
  assert.equal(r.outcome, 'skip')
  assert.equal(r.reason, 'docs only')
})

test('level 2 runs the review and a review error is reported as unverified', async () => {
  const repo = await makeRepo()
  const state = { base: await baseline(run, repo) }
  mkdirSync(join(repo, 'src', 'auth'))
  writeFileSync(join(repo, 'src', 'auth', 'login.js'), 'export const ok = true\n')
  let called = 0
  const r = await evaluateStop({ run, repo, state, review: async () => { called++; return { error: 'quota' } } })
  assert.equal(called, 1)
  assert.equal(r.outcome, 'unverified')
  writeFileSync(join(repo, 'src', 'auth', 'login.js'), 'export const ok = false\n')
  const r2 = await evaluateStop({ run, repo, state, review: async () => ({ items: [{ fp: 'review:x', text: 'auth bypass' }] }) })
  assert.equal(r2.outcome, 'repair')
  assert.match(r2.steer, /auth bypass/)
})

test('decideStop', () => {
  assert.equal(decideStop({}, 'a').action, 'skip')
  assert.equal(decideStop({ base: { fp: 'a' } }, 'a').action, 'skip')
  assert.equal(decideStop({ base: { fp: 'a' }, lastFp: 'b', lastResult: 'fail' }, 'b').action, 'repeat-fail')
  assert.equal(decideStop({ base: { fp: 'a' }, lastFp: 'b', lastResult: 'pass' }, 'b').action, 'skip')
  assert.equal(decideStop({ base: { fp: 'a' } }, 'c').action, 'check')
})

// --- baseFailuresAt: workspace repos get a real install in the base worktree ---
// A real temp git repo (committed `files`); `run` wraps nodeRunner and answers the install argv, so no network is used.
async function makeBase(files) {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-repo-'))
  await git(run, repo, ['init', '-q', '-b', 'main'])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(repo, f, '..'), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  const commit = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  return { repo, commit, cacheDir: mkdtempSync(join(tmpdir(), 'ardhan-cache-')) }
}
function installStub(installs, { code = 0, stderr = '' } = {}) {
  return async (argv, opts) => {
    if (!['pnpm', 'yarn', 'npm'].includes(argv[0])) return run(argv, opts)
    installs.push({ argv, cwd: opts.cwd, signal: opts.signal, timeoutMs: opts.timeoutMs })
    if (code === 0) {
      mkdirSync(join(opts.cwd, 'apps', 'web', 'node_modules'), { recursive: true })
      writeFileSync(join(opts.cwd, 'apps', 'web', 'node_modules', 'marker'), '')
    }
    return { code, stdout: '', stderr, ms: 1 }
  }
}
const wsCheck = "import {existsSync} from 'node:fs'; if (existsSync('node_modules')) { console.error('root node_modules is linked'); process.exit(1) } if (!existsSync('apps/web/node_modules/marker')) { console.error('apps/web has no install'); process.exit(1) }"
const unit = [{ name: 'unit', command: 'node apps/web/check.mjs', stage: 'fast' }]
/** Base checkout folders still in the temp folder, and checkouts left in the cache folder. */
const leftovers = (cacheDir) => [...readdirSync(tmpdir()).filter((f) => f.startsWith('ardhan-base-')), ...readdirSync(cacheDir).filter((f) => f.startsWith('wt-'))]

test('baseFailuresAt: pnpm workspace is installed in the base worktree, root node_modules is not linked', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': 'lockfileVersion: 9\n', 'apps/web/check.mjs': wsCheck })
  mkdirSync(join(repo, 'node_modules')) // the root one: must not be used
  const installs = []
  const ac = new AbortController()
  const notes = []
  const r = await baseFailuresAt(installStub(installs), repo, commit, unit, { cacheDir, signal: ac.signal, onNote: (t) => notes.push(t) })
  assert.deepEqual(r, {}, JSON.stringify(notes)) // {} + a cache file = the check passed on the base
  assert.equal(installs.length, 1)
  assert.deepEqual(installs[0].argv, ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'])
  assert.match(installs[0].cwd, /wt-[0-9a-f]+-\d+-[0-9a-f]+$/)
  assert.equal(dirname(dirname(installs[0].cwd)), tmpdir()) // in an ardhan-base- folder of the temp folder, not in the cache
  assert.match(basename(dirname(installs[0].cwd)), /^ardhan-base-/)
  assert.equal(installs[0].signal, ac.signal)
  assert.ok(installs[0].timeoutMs > 0)
  assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, 1)
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: a repo that is not a workspace links node_modules and installs nothing', async () => {
  const { repo, commit, cacheDir } = await makeBase({
    'package.json': '{"name":"x"}', 'package-lock.json': '{}',
    'check.mjs': "import {existsSync} from 'node:fs'; if (!existsSync('node_modules/marker')) { console.error('no node_modules'); process.exit(1) }",
  })
  mkdirSync(join(repo, 'node_modules'))
  writeFileSync(join(repo, 'node_modules', 'marker'), '')
  const installs = []
  const r = await baseFailuresAt(installStub(installs), repo, commit, [{ name: 'unit', command: 'node check.mjs', stage: 'fast' }], { cacheDir })
  assert.deepEqual(r, {})
  assert.equal(installs.length, 0)
  assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, 1)
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: a failed install returns {}, says why, writes no cache and removes the worktree', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': 'x\n', 'apps/web/check.mjs': wsCheck })
  const notes = []
  const r = await baseFailuresAt(installStub([], { code: 1, stderr: 'boom' }), repo, commit, unit, { cacheDir, onNote: (t) => notes.push(t) })
  assert.deepEqual(r, {})
  assert.equal(notes.length, 1)
  assert.match(notes[0], /baseline could not run/)
  assert.match(notes[0], /boom/)
  assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, 0)
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: a check that errors names itself in the reason', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'check.mjs': '' })
  const notes = []
  const r = await baseFailuresAt(run, repo, commit, [{ name: 'unit', command: 'definitely-not-a-command-xyz', stage: 'fast' }], { cacheDir, onNote: (t) => notes.push(t) })
  assert.deepEqual(r, {})
  assert.match(notes[0], /baseline could not run: check `unit` returned ERROR/)
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: yarn workspaces in package.json install with yarn', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'package.json': '{"workspaces":["apps/*"]}', 'yarn.lock': '\n', 'apps/web/check.mjs': wsCheck })
  const installs = []
  await baseFailuresAt(installStub(installs), repo, commit, unit, { cacheDir })
  assert.equal(installs.length, 1)
  assert.equal(installs[0].argv[0], 'yarn')
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: a JS workspace still links .venv and venv from the repo', async () => {
  const venvCheck = `${wsCheck}; if (!existsSync('.venv/marker') || !existsSync('venv/marker')) { console.error('venv not linked'); process.exit(1) }`
  const { repo, commit, cacheDir } = await makeBase({ 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': 'x\n', 'apps/web/check.mjs': venvCheck })
  for (const d of ['.venv', 'venv', 'node_modules']) mkdirSync(join(repo, d))
  for (const d of ['.venv', 'venv']) writeFileSync(join(repo, d, 'marker'), '')
  const notes = []
  const r = await baseFailuresAt(installStub([]), repo, commit, [{ name: 'unit', command: 'node apps/web/check.mjs', stage: 'fast' }], { cacheDir, onNote: (t) => notes.push(t) })
  assert.deepEqual(r, {}, JSON.stringify(notes))
  assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, 1) // check ran and passed on the base
  assert.deepEqual(leftovers(cacheDir), [])
})

// --- baseFailuresAt: one worktree folder per call, checked before the result is cached ---
// A slow check that fails with a fixed message. It marks "started", counts its runs (both files live outside the repo),
// sleeps, then reads a committed file: a folder removed under it gives a different message or an ERROR.
// `tolerant` swallows a failed read so a removed folder still ends in the same FAIL record (only the tree check can catch it).
async function slowBase({ tolerant = false } = {}) {
  const base = await makeBase({
    'src/app.js': 'export const x = 1\n',
    'check.mjs': `import {readFileSync, appendFileSync, writeFileSync} from 'node:fs'
const [started, counter] = process.argv.slice(2)
writeFileSync(started, 'x'); appendFileSync(counter, 'x')
await new Promise((r) => setTimeout(r, 400))
${tolerant ? "try { readFileSync('src/app.js', 'utf8') } catch {}" : "readFileSync('src/app.js', 'utf8')"}
console.error('slow check failed on purpose'); process.exit(1)`,
  })
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-slow-'))
  const started = join(dir, 'started')
  const counter = join(dir, 'counter')
  const checks = [{ name: 'unit', command: `node check.mjs ${JSON.stringify(started)} ${JSON.stringify(counter)}`, stage: 'fast' }]
  const waitStarted = async () => { for (let i = 0; i < 200 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(existsSync(started), 'check never started') }
  return { ...base, checks, counter, started, waitStarted }
}
const jsonFiles = (cacheDir) => readdirSync(cacheDir).filter((f) => f.endsWith('.json'))
const tmpFiles = (cacheDir) => readdirSync(cacheDir).filter((f) => f.endsWith('.tmp'))

test('baseFailuresAt: overlapping calls for the same key each use their own worktree', async () => {
  const { repo, commit, cacheDir, checks, waitStarted } = await slowBase()
  const notesA = []
  const notesB = []
  const a = baseFailuresAt(run, repo, commit, checks, { cacheDir, onNote: (t) => notesA.push(t) })
  await waitStarted()
  const b = baseFailuresAt(run, repo, commit, checks, { cacheDir, onNote: (t) => notesB.push(t) })
  const [ra, rb] = await Promise.all([a, b])
  assert.deepEqual(notesA, [])
  assert.deepEqual(notesB, [])
  assert.deepEqual(ra, rb)
  assert.deepEqual(Object.keys(ra), ['unit'])
  assert.equal(jsonFiles(cacheDir).length, 1)
  assert.deepEqual(tmpFiles(cacheDir), [])
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: a worktree removed during the check gives {} and caches nothing', async () => {
  const { repo, commit, cacheDir, checks, waitStarted } = await slowBase({ tolerant: true })
  const notes = []
  const p = baseFailuresAt(run, repo, commit, checks, { cacheDir, onNote: (t) => notes.push(t) })
  await waitStarted()
  const boxes = leftovers(cacheDir)
  assert.equal(boxes.length, 1)
  rmSync(join(tmpdir(), boxes[0]), { recursive: true, force: true })
  assert.deepEqual(await p, {})
  assert.equal(notes.length, 1)
  assert.match(notes[0], /baseline tree was disturbed/)
  assert.deepEqual(jsonFiles(cacheDir), [])
  assert.deepEqual(tmpFiles(cacheDir), [])
  assert.deepEqual(leftovers(cacheDir), [])
})

test('baseFailuresAt: a second call reads the cache without running the check', async () => {
  const { repo, commit, cacheDir, checks, counter } = await slowBase()
  const first = await baseFailuresAt(run, repo, commit, checks, { cacheDir })
  assert.deepEqual(Object.keys(first), ['unit'])
  assert.equal(jsonFiles(cacheDir).length, 1)
  const second = await baseFailuresAt(run, repo, commit, checks, { cacheDir })
  assert.deepEqual(second, first)
  assert.equal(readFileSync(counter, 'utf8'), 'x') // the check ran exactly once
  assert.deepEqual(tmpFiles(cacheDir), [])
  assert.deepEqual(leftovers(cacheDir), [])
})

// --- isHarnessFailure: a failing test command that is no test result ---

test('isHarnessFailure: load, compile and no-run failures are harness failures, an assertion is a real RED', () => {
  const harness = [
    ['module or import not found', "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/x/math.js' imported from /x/a.test.mjs", 1],
    ['module or import not found', 'E   ModuleNotFoundError: No module named foo', 1],
    ['module or import not found', 'Error: Failed to resolve import "./math" from "a.test.js". Does the file exist?', 1],
    ['module or import not found', 'FAIL pkg [setup failed]\n  cannot find package "x" in any of', 1],
    ['missing export', "SyntaxError: The requested module './math.js' does not provide an export named 'add'", 1],
    ['syntax or compile error', 'a.test.mjs:3\nSyntaxError: Unexpected token }', 1],
    ['syntax or compile error', 'src/a.test.ts(3,5): error TS2304: Cannot name', 1],
    ['syntax or compile error', 'FAIL\tpkg [build failed]\n./a_test.go:9:14: undefined: Add', 1],
    ['no test ran', 'No test files found, exiting with code 1', 1],
    ['no test ran', 'ERROR: file or directory not found: test_a.py\n\nno tests ran in 0.01s', 4],
    ['no test ran', 'ℹ tests 0\nℹ pass 0\nℹ fail 0', 1],
    ['no test ran', '# tests 0\n# pass 0', 1],
    ['the test command did not run', 'sh: 1: nope: not found', 127],
    ['the test command did not run', '', 127],
    ['the test command did not run', 'x\ntimed out after 5000 ms', 124],
  ]
  for (const [why, output, code] of harness) assert.match(isHarnessFailure(output, code) ?? '', new RegExp(`^${why}`), output)
  assert.match(isHarnessFailure('Cannot find module', 1), /Cannot find module/) // the reason quotes the line
  for (const output of ["✖ sum adds (0.5ms)\n  AssertionError: Expected values to be strictly equal:\n  -1 !== 5\nℹ tests 1\nℹ fail 1", '--- FAIL: TestAdd (0.00s)\n    a_test.go:12: got 1, want 5', 'FAILED test_a.py::test_add - assert 1 == 5', '']) {
    assert.equal(isHarnessFailure(output, 1), null, output)
  }
})

// Captured from `node --test` (TAP and spec reporters) on: describe('suite', () => { it('loads', async () => { await import('./missing.js') }) })
const TAP_SUITE = `TAP version 13
# Subtest: suite
    # Subtest: loads
    not ok 1 - loads
      ---
      duration_ms: 2.954798
      type: 'test'
      location: '/x/m.test.mjs:2:27'
      failureType: 'testCodeFailure'
      error: "Cannot find module '/x/missing.js' imported from /x/m.test.mjs"
      code: 'ERR_MODULE_NOT_FOUND'
      stack: |-
        finalizeResolution (node:internal/modules/esm/resolve:272:11)
      ...
    1..1
not ok 1 - suite
  ---
  duration_ms: 5.445118
  type: 'suite'
  location: '/x/m.test.mjs:2:1'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  code: 'ERR_TEST_FAILURE'
  ...
1..1
# tests 1
# suites 1
# pass 0
# fail 1
`
const SPEC_SUITE = `▶ suite
  ✖ loads (1.488488ms)
✖ suite (2.796199ms)
ℹ tests 1
ℹ suites 1
ℹ pass 0
ℹ fail 1

✖ failing tests:

test at m.test.mjs:2:27
✖ loads (1.488488ms)
  Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/x/missing.js' imported from /x/m.test.mjs
      at finalizeResolution (node:internal/modules/esm/resolve:272:11)
`

test('isHarnessFailure: a test that ran and failed is a real RED even when its error is a SyntaxError or a module error; a file that cannot load is not', () => {
  const real = [
    ['node', 'ℹ tests 2\nℹ pass 0\nℹ fail 1\nℹ skipped 1\n✖ failing tests:\ntest at t/rt.test.mjs:3:1\n✖ parse empty (0.6ms)\n  SyntaxError: Unexpected end of JSON input'],
    ['node tap', 'not ok 1 - parse empty\n  SyntaxError: Unexpected end of JSON input\n# tests 1\n# pass 0\n# fail 1'],
    ['node title ending in .js', '✖ parses config.js (5ms)\n AssertionError\nℹ tests 1\nℹ pass 0\nℹ fail 1'],
    ['node title with a slash and a space, ending in .js', '✖ reads a/b config.js (5ms)\n AssertionError\nℹ tests 1\nℹ pass 0\nℹ fail 1'],
    ['node import error beside an assertion', '✖ a (5ms)\n  Error [ERR_MODULE_NOT_FOUND]: Cannot find module x\n✖ b (5ms)\n  AssertionError: 1 !== 2\nℹ tests 2\nℹ pass 0\nℹ fail 2'],
    ['node import error beside another error', '✖ a (5ms)\n  Error [ERR_MODULE_NOT_FOUND]: Cannot find module x\n✖ b (5ms)\n  TypeError: f is not a function\nℹ tests 2\nℹ pass 0\nℹ fail 2'],
    ['jest', 'FAIL a.test.js\n  ● parse\n    SyntaxError: Unexpected end of JSON input\nTests:       1 failed, 1 total'],
    ['vitest', ' FAIL  a.test.js > parse\nSyntaxError: Unexpected end of JSON input\n Tests  1 failed | 1 passed (2)'],
    ['pytest', 'E   ModuleNotFoundError: No module named \'x\'\n=========== 1 failed in 0.02s ==========='],
    ['go', '--- FAIL: TestAdd (0.00s)\n    a_test.go:12: got 1, want 5\nFAIL\nFAIL\tpkg\t0.002s'],
  ]
  for (const [runner, output] of real) assert.equal(isHarnessFailure(output, 1), null, runner)
  const harness = [
    ['node file load', 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module \'/x/nope.js\'\n✖ t/imp.test.mjs (30ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1\n✖ failing tests:\n✖ t/imp.test.mjs (30ms)', /^module or import not found/],
    ['node file syntax', 'SyntaxError: Unexpected end of input\n✖ t/syn.test.mjs (30ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1', /^syntax or compile error/],
    ['jest suite', 'FAIL a.test.js\n  ● Test suite failed to run\n    Cannot find module \'./math\' from \'a.test.js\'\nTests:       0 total', /^module or import not found/],
    ['pytest collect', 'ERROR collecting test_a.py\nE   ModuleNotFoundError: No module named \'x\'\n=========== 1 error in 0.02s ===========', /^module or import not found/],
    ['go build', 'FAIL\tpkg [build failed]\n./a_test.go:9:14: undefined: Add', /^syntax or compile error/],
    ['npm script', 'npm error Missing script: "regress"\nnpm error\nnpm error To see a list of scripts, run:', /^missing script: .*regress/],
    ['pnpm script', ' ERR_PNPM_NO_SCRIPT  Missing script: regress', /^missing script/],
    ['node no file', "Could not find 't/none.test.mjs'", /^no test ran/],
    ['node dynamic import in a test body', '✖ handles input (5ms)\n  Error [ERR_MODULE_NOT_FOUND]: Cannot find module x\nℹ tests 1\nℹ pass 0\nℹ fail 1', /^module or import not found: .*Cannot find module x/],
    ['node dynamic import, errors in the failing tests section', '✖ cm (1.0ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1\n✖ failing tests:\ntest at t/a.test.mjs:3:1\n✖ cm (1.0ms)\n  Error [ERR_MODULE_NOT_FOUND]: Cannot find module \'/x/zzz.js\'', /^module or import not found/],
    ['node tap missing export in a test body', 'not ok 1 - cm\n  ---\n  error: \'The requested module ./m.js does not provide an export named add\'\n  ...\n# tests 1\n# pass 0\n# fail 1', /^missing export/],
    ['node bare file name that the spec names', '✖ foo.test.mjs (5ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1', /^the test file failed to load/, ['foo.test.mjs']],
    ['node bare file name that the command names', '✖ foo.test.mjs (5ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1', /^the test file failed to load/, ['node', '--test', 'test/foo.test.mjs']],
    ['node tap module error inside describe: the parent suite block is no error of its own', TAP_SUITE, /^module or import not found: .*Cannot find module/],
    ['node spec module error inside describe', SPEC_SUITE, /^module or import not found: .*Cannot find module/],
    ['node file with a path', '✖ test/foo.test.mjs (5ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1', /^the test file failed to load/],
  ]
  for (const [what, output, re, named] of harness) assert.match(isHarnessFailure(output, 1, named) ?? '', re, what)
})

test('ranNoTest: a passing run where no test passed (none ran, all skipped) proved nothing', () => {
  for (const out of ['﹣ s (0.7ms) # SKIP\nℹ tests 1\nℹ pass 0\nℹ fail 0\nℹ skipped 1', 'ℹ tests 0\nℹ pass 0', 'Tests:       1 skipped, 1 total', ' Tests  1 skipped (1)', '=== 1 skipped in 0.01s ===', '=== no tests ran in 0.01s ===', '?   \tpkg\t[no test files]', 'ok  \tpkg\t0.002s [no tests to run]', 'ok  \tpkg\t(cached) [no tests to run]', 'ok  \tpkg\t0.004s\tcoverage: 0.0% of statements [no tests to run]']) assert.match(ranNoTest(out) ?? '', /no test passed/, out)
  for (const out of ['✔ sum (0.5ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0', 'Tests:       1 passed, 1 total', '=== 2 passed, 1 skipped in 0.01s ===', 'ok  \tpkg\t0.002s', 'ok  \tpkg\t(cached)', 'ok  \tpkg\t0.006s\tcoverage: 100.0% of statements', 'ok  \tpkg\t(cached)\tcoverage: 100.0% of statements', 'whatever', '']) assert.equal(ranNoTest(out), null, out)
})

// --- regressionGate: the spec's test must fail on the base for a real reason and pass on the head ---

// the test command is `node --test`: inside this test run the child must not think it is a nested test run
const rt = (argv, o) => run(argv, { ...o, env: { ...o.env, NODE_TEST_CONTEXT: undefined } })
const SUM_TEST = (call, want) => `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { sum } from '../sum.js'\ntest('sum', () => assert.equal(${call}, ${want}))\n`
const GATE_CMD = 'node --test test/sum.test.mjs'

/** A repo with a base commit (`base` files) and a head commit on top (`head` files); the head is the worktree. */
async function gateRepo({ base, head }) {
  const r = await makeBase({ 'package.json': '{"type":"module"}', ...base })
  for (const [f, text] of Object.entries(head)) { mkdirSync(join(r.repo, f, '..'), { recursive: true }); writeFileSync(join(r.repo, f), text) }
  await git(run, r.repo, ['add', '-A'])
  await git(run, r.repo, ['commit', '-q', '-m', 'fix'])
  return { ...r, opts: { worktree: r.repo, baseCommit: r.commit, files: ['test/sum.test.mjs'], command: GATE_CMD, cacheDir: r.cacheDir } }
}
const BUGGY = 'export const sum = (a, b) => a - b\n'
const FIXED = 'export const sum = (a, b) => a + b\n'
/** A runner that counts the node commands run inside a base checkout (a folder `wt-…` of the cache). */
function onBase(counts) { return (argv, o) => { if (argv[0] === 'node' && /wt-/.test(o.cwd)) counts.n++; return rt(argv, o) } }
const sha = (s) => s.slice(0, 10)

test('regressionGate: fails on base, passes on head → ok, no item; the base result is cached, a changed test runs on base again', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const counts = { n: 0 }
  const notes = []
  const out = await regressionGate(onBase(counts), g.repo, { ...g.opts, onNote: (t) => notes.push(t) })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.notEqual(out.baseCode, 0)
  assert.equal(out.headCode, 0)
  assert.deepEqual(out.items, [])
  assert.equal(out.head, (await git(run, g.repo, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.equal(counts.n, 1)
  assert.equal(jsonFiles(g.cacheDir).length, 1)
  assert.deepEqual(leftovers(g.cacheDir), [])
  assert.deepEqual(notes, [])
  const again = await regressionGate(onBase(counts), g.repo, g.opts)
  assert.deepEqual(again, out)
  assert.equal(counts.n, 1) // nothing ran on base the second time
  writeFileSync(join(g.repo, 'test/sum.test.mjs'), SUM_TEST('sum(1, 1)', 2)) // other contents of the test: another key
  await git(run, g.repo, ['commit', '-qam', 'other test'])
  await regressionGate(onBase(counts), g.repo, g.opts)
  assert.equal(counts.n, 2)
  assert.equal(jsonFiles(g.cacheDir).length, 2)
})

test('regressionGate: a quoted multi-word --test-name-pattern selects the named test (base fails, head passes) → ok', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5).replace("test('sum'", "test('sum adds'") } })
  const out = await regressionGate(rt, g.repo, { ...g.opts, command: 'node --test --test-name-pattern="sum adds" test/sum.test.mjs' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.notEqual(out.baseCode, 0)
  assert.equal(out.headCode, 0)
})

test('regressionGate: a test that passes on base is one item "passes on base <sha10>: it does not reproduce the bug"', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(0, 0)', 0) } })
  const out = await regressionGate(rt, g.repo, g.opts)
  assert.equal(out.ok, false)
  assert.equal(out.baseCode, 0)
  assert.equal(out.headCode, 0) // the head runs too
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].fp, 'repro:base')
  assert.match(out.items[0].text, new RegExp(`passes on base ${sha(g.commit)}: it does not reproduce the bug`))
  assert.equal(out.reason, `passes on base ${sha(g.commit)}: it does not reproduce the bug`)
  assert.deepEqual(leftovers(g.cacheDir), [])
})

test('regressionGate: a base failure that is a harness failure is "not reproduced" with its reason, not a RED', async () => {
  const importing = (what, from) => `import test from 'node:test'\nimport { ${what} } from '${from}'\ntest('t', () => ${what}())\n`
  const cases = [
    [{ 'sum.js': BUGGY }, { 'math.js': 'export const add = () => {}\n', 'test/sum.test.mjs': importing('add', '../math.js') }, /module or import not found: .*math\.js/s],
    [{ 'sum.js': BUGGY, 'math.js': 'export const other = 1\n' }, { 'math.js': 'export const add = () => {}\n', 'test/sum.test.mjs': importing('add', '../math.js') }, /missing export: .*export named 'add'/],
    [{ 'sum.js': BUGGY }, { 'test/sum.test.mjs': 'test(\n' }, /syntax or compile error: .*/],
  ]
  for (const [base, head, why] of cases) {
    const g = await gateRepo({ base, head })
    const out = await regressionGate(rt, g.repo, g.opts)
    assert.equal(out.ok, false, JSON.stringify(out))
    assert.notEqual(out.baseCode, 0)
    assert.equal(typeof out.headCode, 'number') // the head ran too: both codes are recorded
    assert.equal(out.items[0].fp, 'repro:base')
    assert.match(out.reason, new RegExp(`^not reproduced on base ${sha(g.commit)}: `))
    assert.match(out.items[0].text, /not reproduced/)
    assert.match(out.reason, why)
  }
})

test('regressionGate: a long cache path does not push the module name out of the harness reason', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'math.js': 'export const add = () => {}\n', 'test/sum.test.mjs': 'import test from \'node:test\'\nimport { add } from \'../math.js\'\ntest(\'t\', () => add())\n' } })
  const long = join(tmpdir(), 'x'.repeat(150)) // the checkout lives under the temp folder
  mkdirSync(long)
  const before = [process.env.TMPDIR, process.env.TEMP, process.env.TMP]
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = long
  try {
    const out = await regressionGate(rt, g.repo, g.opts)
    assert.match(out.reason, /module or import not found: .*math\.js/s, out.reason)
  } finally { [process.env.TMPDIR, process.env.TEMP, process.env.TMP] = before }
})

test('regressionGate: a timeout on base is a harness failure and is not cached', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const out = await regressionGate(rt, g.repo, { ...g.opts, command: 'node -e "setTimeout(() => {}, 60000)"', timeoutMs: 400 })
  assert.equal(out.ok, false)
  assert.equal(out.baseCode, 124)
  assert.match(out.reason, /not reproduced on base .*timed out/)
  assert.deepEqual(jsonFiles(g.cacheDir), [])
  assert.deepEqual(leftovers(g.cacheDir), [])
})

test('regressionGate: a harness result on base is not cached: the next call runs the base again', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const counts = { n: 0 }
  const opts = { ...g.opts, command: 'node -e "console.error(\'Cannot find module x\'); process.exit(1)"' }
  for (const n of [1, 2]) {
    const out = await regressionGate(onBase(counts), g.repo, opts)
    assert.match(out.reason, /^not reproduced on base .*module or import not found/)
    assert.equal(counts.n, n)
  }
  assert.deepEqual(jsonFiles(g.cacheDir), [])
})

test('regressionGate: a credential in the quoted base output is not in the reason', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const out = await regressionGate(rt, g.repo, { ...g.opts, command: 'node -e "console.error(\'Cannot find module curl: 401 Authorization: Bearer FAKEtok123\'); process.exit(1)"' })
  assert.match(out.reason, /^not reproduced on base .*Cannot find module/)
  assert.doesNotMatch(out.reason, /FAKEtok123/)
})

test('regressionGate: a test that also fails on head is one item "fails on head <sha10>"', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': BUGGY + '// still wrong\n', 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const out = await regressionGate(rt, g.repo, g.opts)
  const head = (await git(run, g.repo, ['rev-parse', 'HEAD'])).stdout.trim()
  assert.equal(out.ok, false)
  assert.notEqual(out.baseCode, 0)
  assert.notEqual(out.headCode, 0)
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].fp, 'repro:head')
  assert.match(out.items[0].text, new RegExp(`fails on head ${sha(head)}`))
  assert.match(out.items[0].text, /sum/) // the output of the failing run is in the item
})

test('regressionGate: a test file that is not in the worktree is a repro:head item and nothing runs on base', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED } })
  const counts = { n: 0 }
  const out = await regressionGate(onBase(counts), g.repo, g.opts)
  assert.equal(out.ok, false)
  assert.equal(out.items[0].fp, 'repro:head')
  assert.match(out.reason, /test file test\/sum\.test\.mjs is not committed at head/)
  assert.equal(counts.n, 0)
  assert.deepEqual(readdirSync(g.cacheDir), [])
})

test('regressionGate: a base that cannot be checked is ok null with the reason and no item (worktree add fails, install fails, tree disturbed)', async () => {
  const files = { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) }
  const failAdd = (argv, o) => (argv[0] === 'git' && argv.includes('worktree') && argv.includes('add') ? { code: 128, stdout: '', stderr: 'fatal: cannot create worktree', ms: 1 } : rt(argv, o))
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: files })
  const notes = []
  const out = await regressionGate(failAdd, g.repo, { ...g.opts, onNote: (t) => notes.push(t) })
  assert.equal(out.ok, null)
  assert.match(out.reason, /^git worktree add failed$/)
  assert.doesNotMatch(JSON.stringify(out), /cannot create worktree/) // the raw stderr is not in the record
  assert.deepEqual(out.items, [])
  assert.equal(notes.length, 1)
  assert.match(notes[0], /regression test not checked on base: git worktree add failed/)
  assert.deepEqual(jsonFiles(g.cacheDir), [])
  const ws = await gateRepo({ base: { 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': 'x\n', 'sum.js': BUGGY }, head: files })
  const inst = await regressionGate(installStub([], { code: 1, stderr: 'boom' }), ws.repo, ws.opts)
  assert.equal(inst.ok, null)
  assert.match(inst.reason, /pnpm.*failed \(exit 1\)$/)
  assert.doesNotMatch(inst.reason, /boom/)
  assert.deepEqual(leftovers(ws.cacheDir), [])
  // the base folder is removed while the test runs: the result is not about the commit
  const slow = await gateRepo({ base: { 'sum.js': BUGGY }, head: files })
  const removing = (argv, o) => { if (argv[0] === 'node' && /wt-/.test(o.cwd)) rmSync(o.cwd, { recursive: true, force: true }); return rt(argv, o) }
  const gone = await regressionGate(removing, slow.repo, slow.opts)
  assert.equal(gone.ok, null)
  assert.match(gone.reason, /baseline tree was disturbed/)
  assert.deepEqual(jsonFiles(slow.cacheDir), [])
})

test('regressionGate: a test file path that leaves the repo is not copied: not checked', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  for (const bad of ['../x.test.mjs', join(g.repo, 'test/sum.test.mjs'), 'test/../../x.mjs']) {
    const out = await regressionGate(rt, g.repo, { ...g.opts, files: [bad] })
    assert.equal(out.ok, null, bad)
    assert.match(out.reason, /leaves the repo/)
  }
  assert.deepEqual(readdirSync(g.cacheDir), [])
})

// --- regressionGate: the harder cases ---

test('regressionGate: a real RED that throws a SyntaxError inside the test is a RED (the bug itself), not a harness failure', async () => {
  const t = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { parse } from '../parse.js'\ntest('parse empty', () => assert.deepEqual(parse(''), {}))\n"
  const g = await gateRepo({ base: { 'parse.js': 'export const parse = (s) => JSON.parse(s)\n' }, head: { 'parse.js': 'export const parse = (s) => (s ? JSON.parse(s) : {})\n', 'test/parse.test.mjs': t } })
  const out = await regressionGate(rt, g.repo, { ...g.opts, files: ['test/parse.test.mjs'], command: 'node --test test/parse.test.mjs' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.notEqual(out.baseCode, 0)
  assert.equal(out.headCode, 0)
})

test('regressionGate: an npm script that only the head has is a harness failure on base, not a RED', async () => {
  const pkg = (scripts) => JSON.stringify({ type: 'module', ...(scripts && { scripts }) })
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'package.json': pkg({ regress: GATE_CMD }), 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(0, 0)', 0) } }) // passes on both versions of the code
  const out = await regressionGate(rt, g.repo, { ...g.opts, command: 'npm run regress' })
  assert.equal(out.ok, false, JSON.stringify(out))
  assert.equal(out.items[0].fp, 'repro:base')
  assert.match(out.reason, /^not reproduced on base .*missing script/)
  assert.equal(out.headCode, 0) // the head side ran
})

test('regressionGate: a silent parent npm (npm run … --silent) does not hide the missing script of the base', async () => {
  const was = process.env.npm_config_loglevel
  process.env.npm_config_loglevel = 'silent'
  try {
    const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'package.json': JSON.stringify({ type: 'module', scripts: { regress: GATE_CMD } }), 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
    const out = await regressionGate(rt, g.repo, { ...g.opts, command: 'npm run regress' })
    assert.equal(out.ok, false, JSON.stringify(out))
    assert.equal(out.items[0].fp, 'repro:base')
    assert.match(out.reason, /^not reproduced on base .*missing script/)
  } finally {
    if (was === undefined) delete process.env.npm_config_loglevel
    else process.env.npm_config_loglevel = was
  }
})

test('regressionGate: a test that is skipped on head is not a pass', async () => {
  const t = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { existsSync } from 'node:fs'\nimport { sum } from '../sum.js'\ntest('sum', { skip: existsSync(new URL('../fixed', import.meta.url)) }, () => assert.equal(sum(2, 3), 5))\n"
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, fixed: '', 'test/sum.test.mjs': t } })
  const out = await regressionGate(rt, g.repo, g.opts)
  assert.notEqual(out.baseCode, 0) // a real RED on base
  assert.equal(out.headCode, 0)
  assert.equal(out.ok, false)
  assert.equal(out.items[0].fp, 'repro:head')
  assert.match(out.reason, /ran no passing test on head/)
})

test('regressionGate: a test file that is ignored (in the worktree, not in the commit) is not accepted', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { '.gitignore': 'test/sum.test.mjs\n', 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  assert.ok(existsSync(join(g.repo, 'test/sum.test.mjs')))
  const counts = { n: 0 }
  const out = await regressionGate(onBase(counts), g.repo, g.opts)
  assert.equal(out.ok, false)
  assert.equal(out.items[0].fp, 'repro:head')
  assert.match(out.reason, /is not committed at head/)
  assert.equal(counts.n, 0)
  // a committed file that was edited since is not the commit's either
  writeFileSync(join(g.repo, 'sum.js'), FIXED)
  const edited = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  writeFileSync(join(edited.repo, 'test/sum.test.mjs'), SUM_TEST('sum(1, 1)', 2))
  assert.match((await regressionGate(rt, edited.repo, edited.opts)).reason, /differs from its committed content/)
})

test('regressionGate: a linked test directory on base is never written through (an outside file stays as it is)', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  writeFileSync(join(outside, 'sum.test.mjs'), 'SENTINEL')
  const b = await makeBase({ 'package.json': '{"type":"module"}', 'sum.js': BUGGY })
  symlinkSync(outside, join(b.repo, 'test')) // on base `test` is a link to a folder outside the repo
  await git(run, b.repo, ['add', '-A'])
  await git(run, b.repo, ['commit', '-q', '-m', 'linked test dir'])
  const baseCommit = (await git(run, b.repo, ['rev-parse', 'HEAD'])).stdout.trim()
  rmSync(join(b.repo, 'test')) // the head makes it a real folder
  mkdirSync(join(b.repo, 'test'))
  writeFileSync(join(b.repo, 'test/sum.test.mjs'), SUM_TEST('sum(2, 3)', 5))
  writeFileSync(join(b.repo, 'sum.js'), FIXED)
  await git(run, b.repo, ['add', '-A'])
  await git(run, b.repo, ['commit', '-q', '-m', 'fix'])
  const out = await regressionGate(rt, b.repo, { worktree: b.repo, baseCommit, files: ['test/sum.test.mjs'], command: GATE_CMD, cacheDir: b.cacheDir })
  assert.equal(out.ok, null, JSON.stringify(out))
  assert.match(out.reason, /link/)
  assert.deepEqual(out.items, [])
  assert.equal(readFileSync(join(outside, 'sum.test.mjs'), 'utf8'), 'SENTINEL')
  assert.deepEqual(readdirSync(outside), ['sum.test.mjs'])
  assert.deepEqual(leftovers(b.cacheDir), [])
})

test('regressionGate: the regression command runs on the scrubbed env, on the head and on the base', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const seen = []
  const out = await regressionGate((argv, o) => { if (argv[0] === 'node') seen.push(o.scrub); return rt(argv, o) }, g.repo, g.opts)
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(seen, [true, true])
})

test('regressionGate: a head test file that is a link is refused', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'real.test.mjs': SUM_TEST('sum(2, 3)', 5).replace('../sum.js', './sum.js') } })
  mkdirSync(join(g.repo, 'test'), { recursive: true })
  symlinkSync(join(g.repo, 'real.test.mjs'), join(g.repo, 'test/sum.test.mjs'))
  await git(run, g.repo, ['add', '-A'])
  await git(run, g.repo, ['commit', '-q', '-m', 'link'])
  const out = await regressionGate(rt, g.repo, g.opts)
  assert.equal(out.ok, false)
  assert.equal(out.items[0].fp, 'repro:head')
  assert.match(out.reason, /is not a regular file/)
  assert.deepEqual(readdirSync(g.cacheDir), [])
  const dotGit = await regressionGate(rt, g.repo, { ...g.opts, files: ['.git/hooks/post-checkout'] })
  assert.equal(dotGit.ok, null)
  assert.match(dotGit.reason, /git metadata/)
})

test('regressionGate: a command that changes a tracked source file of the base leaves no verdict about the base commit', async () => {
  const t = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { appendFileSync } from 'node:fs'\nimport { sum } from '../sum.js'\nappendFileSync(new URL('../sum.js', import.meta.url), '// rewritten\\n')\ntest('sum', () => assert.equal(sum(2, 3), 5))\n"
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': t } })
  const out = await regressionGate(rt, g.repo, g.opts)
  assert.equal(out.ok, null, JSON.stringify(out))
  assert.match(out.reason, /changed tracked files of the base/)
  assert.deepEqual(out.items, [])
  assert.deepEqual(jsonFiles(g.cacheDir), []) // nothing cached as the base's RED
})

test('regressionGate: a test that rewrites a tracked file of the head while it runs gives no verdict', async () => {
  // only the head has the fix: on base the assertion fails before the write
  const t = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { appendFileSync } from 'node:fs'\nimport { sum } from '../sum.js'\ntest('sum', () => { assert.equal(sum(2, 3), 5); appendFileSync(new URL('../sum.js', import.meta.url), '// touched\\n') })\n"
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': t } })
  const out = await regressionGate(rt, g.repo, g.opts)
  assert.equal(out.ok, null, JSON.stringify(out))
  assert.match(out.reason, /the head changed while its test ran/)
  assert.equal(out.headCode, 0)
  assert.deepEqual(out.items, [])
})

test('regressionGate: a base whose dependency files differ from the checkout installs its own; the same files link the checkout', async () => {
  const files = { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) }
  const installing = (installs, code = 0) => (argv, o) => (argv[0] === 'npm' && argv[1] === 'ci' ? (installs.push(o.cwd), { code, stdout: '', stderr: 'npm error x', ms: 1 }) : rt(argv, o))
  const differ = await gateRepo({ base: { 'sum.js': BUGGY }, head: { ...files, 'package.json': '{"type":"module","description":"newer deps"}' } })
  mkdirSync(join(differ.repo, 'node_modules'))
  const installs = []
  const out = await regressionGate(installing(installs), differ.repo, differ.opts)
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(installs.length, 1)
  assert.match(installs[0], /wt-/) // in the base checkout, not in the repo
  const failed = await regressionGate(installing([], 1), differ.repo, { ...differ.opts, cacheDir: mkdtempSync(join(tmpdir(), 'ardhan-cache-')) })
  assert.equal(failed.ok, null)
  assert.match(failed.reason, /npm ci .* failed \(exit 1\)$/)
  assert.deepEqual(failed.items, [])
  const same = await gateRepo({ base: { 'sum.js': BUGGY }, head: files })
  mkdirSync(join(same.repo, 'node_modules'))
  const none = []
  assert.equal((await regressionGate(installing(none), same.repo, same.opts)).ok, true)
  assert.deepEqual(none, [])
})

test('regressionGate: a Python base whose dependency files differ from the checkout cannot reuse its .venv: not checked', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY, 'pyproject.toml': 'old\n' }, head: { 'sum.js': FIXED, 'pyproject.toml': 'new\n', 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  mkdirSync(join(g.repo, '.venv'))
  const out = await regressionGate(rt, g.repo, g.opts)
  assert.equal(out.ok, null, JSON.stringify(out))
  assert.match(out.reason, /dependency files differ[^]*\.venv/)
  assert.deepEqual(out.items, [])
})

test('regressionGate: a command that ignores SIGTERM is ended at its deadline: timeout verdict, not a hang; a stop is not a timeout', async () => {
  const g = await gateRepo({ base: { 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const stubborn = 'node -e "if (process.cwd().includes(\'wt-\')) { process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000) }"'
  const started = Date.now()
  const out = await regressionGate(rt, g.repo, { ...g.opts, command: stubborn, timeoutMs: 400 })
  assert.ok(Date.now() - started < 30_000)
  assert.equal(out.baseCode, 124)
  assert.equal(out.ok, false)
  assert.match(out.reason, /not reproduced on base .*timed out/)
  assert.deepEqual(leftovers(g.cacheDir), [])
  const ac = new AbortController()
  const stop = (argv, o) => { if (argv[0] === 'node' && /wt-/.test(o.cwd)) ac.abort(); return rt(argv, o) }
  const stopped = await regressionGate(stop, g.repo, { ...g.opts, signal: ac.signal, cacheDir: mkdtempSync(join(tmpdir(), 'ardhan-cache-')) })
  assert.equal(stopped.ok, null)
  assert.match(stopped.reason, /stopped/)
})

test('regressionGate: setup stderr (a credential in an install hook) never reaches the reason or the note', async () => {
  const ws = await gateRepo({ base: { 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': 'x\n', 'sum.js': BUGGY }, head: { 'sum.js': FIXED, 'test/sum.test.mjs': SUM_TEST('sum(2, 3)', 5) } })
  const notes = []
  const out = await regressionGate(installStub([], { code: 1, stderr: 'npm error Authorization: Bearer abc123secretvalue\nnpm error multi\nline' }), ws.repo, { ...ws.opts, onNote: (t) => notes.push(t) })
  assert.equal(out.ok, null)
  assert.doesNotMatch(JSON.stringify([out, notes]), /abc123secretvalue|Bearer/)
  assert.doesNotMatch(out.reason, /\n/)
  assert.ok(out.reason.length <= 200)
  const failAdd = (argv, o) => (argv[0] === 'git' && argv.includes('worktree') && argv.includes('add') ? { code: 128, stdout: '', stderr: 'fatal: Authorization: Bearer abc123secretvalue', ms: 1 } : rt(argv, o))
  const add = await regressionGate(failAdd, ws.repo, { ...ws.opts, onNote: (t) => notes.push(t) })
  assert.doesNotMatch(JSON.stringify([add, notes]), /abc123secretvalue/)
})

test('baseFailuresAt: turning install scripts on runs the base again instead of reading the cache made without them', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': 'lockfileVersion: 9\n', 'apps/web/check.mjs': wsCheck })
  const had = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  try {
    const installs = []
    await baseFailuresAt(installStub(installs), repo, commit, unit, { cacheDir })
    mkdirSync(join(homeProjectFile(repo), '..'), { recursive: true })
    writeFileSync(homeProjectFile(repo), '{"installScripts":true}')
    await baseFailuresAt(installStub(installs), repo, commit, unit, { cacheDir })
    assert.equal(installs.length, 2)
    assert.ok(!installs[1].argv.includes('--ignore-scripts'))
  } finally {
    if (had === undefined) delete process.env.ARDHAN_HOME
    else process.env.ARDHAN_HOME = had
  }
})

test('baseFailuresAt: a checkout git could not remove goes with its folder, and the linked node_modules stays', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'check.mjs': '' })
  mkdirSync(join(repo, 'node_modules'))
  writeFileSync(join(repo, 'node_modules', 'marker'), '')
  const noRemove = async (argv, o) => (argv.includes('worktree') && argv.includes('remove') ? { code: 1, stdout: '', stderr: 'locked' } : run(argv, o))
  await baseFailuresAt(noRemove, repo, commit, [{ name: 'unit', command: 'node check.mjs', stage: 'fast' }], { cacheDir })
  assert.deepEqual(leftovers(cacheDir), [])
  assert.ok(existsSync(join(repo, 'node_modules', 'marker')))
  const rejects = async (argv, o) => {
    if (argv.includes('worktree') && argv.includes('remove')) throw new Error('runner gone')
    return run(argv, o)
  }
  await baseFailuresAt(rejects, repo, commit, [{ name: 'other', command: 'node check.mjs', stage: 'fast' }, { name: 'unit', command: 'node check.mjs', stage: 'fast' }], { cacheDir })
  assert.deepEqual(leftovers(cacheDir), [])
  assert.ok(existsSync(join(repo, 'node_modules', 'marker')))
})

test('baseFailuresAt: no temp folder for the checkout gives {} and says why', async () => {
  const { repo, commit, cacheDir } = await makeBase({ 'check.mjs': '' })
  const notes = []
  const before = [process.env.TMPDIR, process.env.TEMP, process.env.TMP]
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = join(repo, 'check.mjs', 'below')
  try {
    assert.deepEqual(await baseFailuresAt(run, repo, commit, [{ name: 'unit', command: 'node check.mjs', stage: 'fast' }], { cacheDir, onNote: (t) => notes.push(t) }), {})
  } finally { [process.env.TMPDIR, process.env.TEMP, process.env.TMP] = before }
  assert.equal(notes.length, 1)
  assert.match(notes[0], /no folder for the base checkout/)
  assert.deepEqual(readdirSync(cacheDir), [])
})
