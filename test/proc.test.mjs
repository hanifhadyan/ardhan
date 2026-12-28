// nodeRunner: an abort kills the command's whole process group; an aborted signal starts nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { runChecks } from '../src/runner.js'
import { commandArgv, dshRunner, git, learnCommand, nodeRunner, resolveCommand, scrubEnv } from '../src/proc.js'

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
/** The pid in `file` once it holds digits: a file that exists may still be empty (`>` creates it before `echo` writes), and Number('') is 0, the caller's own process group. */
async function pidIn(file) {
  for (let i = 0; i < 100; i++) {
    const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
    if (n > 0) return n
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.fail(`no pid in ${file}`)
}

test('nodeRunner: a timeout gives code 124, timedOut and a reason in stderr, even when the command printed nothing', async () => {
  const r = await nodeRunner()([process.execPath, '-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 })
  assert.equal(r.code, 124)
  assert.equal(r.timedOut, true)
  assert.match(r.stderr, /timed out after 300 ms$/)
})

test('nodeRunner: aborting kills the command and its grandchildren; an already aborted signal runs nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-proc-'))
  const run = nodeRunner()
  const c = new AbortController()
  const done = run(['sh', '-c', `sleep 300 & echo $! > ${join(dir, 'pid')}; wait`], { cwd: dir, signal: c.signal })
  const pid = await pidIn(join(dir, 'pid'))
  assert.ok(alive(pid))
  c.abort()
  const r = await done
  assert.deepEqual([r.code, r.aborted], [130, true])
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((x) => setTimeout(x, 50))
  assert.equal(alive(pid), false, 'the grandchild is gone')

  const marker = join(dir, 'ran')
  const again = await run(['sh', '-c', `echo x > ${marker}`], { cwd: dir, signal: c.signal })
  assert.equal(again.aborted, true)
  assert.equal(existsSync(marker), false)
  assert.equal((await run(['sh', '-c', 'exit 3'], { cwd: dir })).code, 3) // no signal: as before
})

/** A fake agent that ignores SIGTERM, writes its pid, and starts a child in its own session that also ignores SIGTERM and writes its pid. */
function stubbornAgent(dir) {
  const child = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'child.pid'))}, String(process.pid)); setInterval(() => {}, 1000)`
  const path = join(dir, 'agent.js')
  writeFileSync(path, `process.on('SIGTERM', () => {})
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'agent.pid'))}, String(process.pid))
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { detached: true, stdio: 'ignore' }).unref()
setInterval(() => {}, 1000)
`)
  return path
}

test('nodeRunner: an aborted call resolves only after the command and a SIGTERM-proof child in another session are dead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-proc-'))
  const c = new AbortController()
  const done = nodeRunner()([process.execPath, stubbornAgent(dir)], { cwd: dir, signal: c.signal })
  const pids = await Promise.all(['agent.pid', 'child.pid'].map((f) => pidIn(join(dir, f))))
  assert.ok(pids.every(alive))
  c.abort()
  const r = await done
  assert.equal(r.aborted, true)
  assert.deepEqual(pids.map(alive), [false, false], 'both are gone when the call resolves')
})

const GIT_EXE = 'D:\\PF\\Git\\cmd\\git.exe'

test('resolveCommand: git maps to Git for Windows only on win32 when the file exists', () => {
  const env = { ProgramFiles: 'D:\\PF' }
  const seen = []
  const exists = (p) => { seen.push(p); return true }
  assert.equal(resolveCommand('git', { platform: 'win32', env, exists }), GIT_EXE)
  assert.deepEqual(seen, [GIT_EXE])
  assert.equal(resolveCommand('git', { platform: 'win32', env, exists: () => false }), 'git')
  assert.equal(resolveCommand('git', { platform: 'linux', env, exists: () => true }), 'git')
  assert.equal(resolveCommand('git', { platform: 'win32', env: {}, exists: (p) => p === 'C:\\Program Files\\Git\\cmd\\git.exe' }), 'C:\\Program Files\\Git\\cmd\\git.exe')
})

test('resolveCommand: any other command comes back unchanged', () => {
  const opts = { platform: 'win32', env: { ProgramFiles: 'D:\\PF' }, exists: () => true }
  for (const cmd of ['node', 'npm', 'git.exe', 'C:\\x\\git']) assert.equal(resolveCommand(cmd, opts), cmd)
})

test('git(nodeRunner()): a broken git.exe first on PATH does not stop git --version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-proc-'))
  const bin = mkdtempSync(join(tmpdir(), 'ardhan-broken-git-'))
  writeFileSync(join(bin, 'git.exe'), '')
  const saved = process.env.PATH
  process.env.PATH = bin + delimiter + saved
  try {
    const r = await git(nodeRunner(), dir, ['--version'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /git version/)
  } finally {
    process.env.PATH = saved
  }
})

test('dshRunner: git starts the resolved path; other commands go through resolveExecutable', async () => {
  const argvs = []
  const subprocess = {
    resolveExecutable: async (cmd) => `/resolved/${cmd}`,
    spawn: ({ argv }) => { argvs.push(argv); return { done: Promise.resolve({ exitCode: 0 }), collected: {} } },
  }
  const run = dshRunner(subprocess, (cmd) => (cmd === 'git' ? GIT_EXE : cmd))
  await run(['git', 'status'], { cwd: '.' })
  await run(['node', '-v'], { cwd: '.' })
  assert.deepEqual(argvs, [[GIT_EXE, 'status'], ['/resolved/node', '-v']])
})

const SHIM = '@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\learn-your-project\\bin\\learn.js" %*\r\n'

test('learnCommand: plain `learn` off Windows; on Windows the npm link shim becomes node plus its script, no shell', () => {
  assert.deepEqual(learnCommand({ platform: 'linux', env: { PATH: '/x' } }), ['learn'])
  const dir = 'C:\\Users\\a\\AppData\\Roaming\\npm'
  const files = { [`${dir}\\learn.cmd`]: SHIM, [`${dir}\\node_modules\\learn-your-project\\bin\\learn.js`]: '' }
  const opts = { platform: 'win32', env: { PATH: `C:\\Windows;${dir}` }, node: 'C:\\node\\node.exe', exists: (p) => p in files, read: (p) => files[p] }
  assert.deepEqual(learnCommand(opts), ['C:\\node\\node.exe', `${dir}\\node_modules\\learn-your-project\\bin\\learn.js`])
  assert.deepEqual(learnCommand({ ...opts, env: { Path: dir } }), ['C:\\node\\node.exe', `${dir}\\node_modules\\learn-your-project\\bin\\learn.js`]) // Windows spells the variable Path
  assert.deepEqual(learnCommand({ ...opts, env: { PATH: 'C:\\Windows' } }), ['learn'], 'no shim on PATH')
  assert.deepEqual(learnCommand({ ...opts, exists: (p) => p.endsWith('learn.cmd') }), ['learn'], 'a shim whose script is gone')
  assert.deepEqual(learnCommand({ ...opts, read: () => { throw new Error('EACCES') } }), ['learn'], 'an unreadable shim')
})

test('commandArgv: a quote inside a word groups it, as a shell does', () => {
  assert.deepEqual(commandArgv('node --test --test-name-pattern="run defect" a.mjs', 'linux'), ['node', '--test', '--test-name-pattern=run defect', 'a.mjs'])
  assert.deepEqual(commandArgv("node -e 'a b' \"c d\" e", 'linux'), ['node', '-e', 'a b', 'c d', 'e'])
})

test('nodeRunner: a command that cannot be spawned gives 127 and spawnError; a run that only prints it does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-proc-'))
  const run = nodeRunner()
  const r = await run(commandArgv('VAR=x node -v'), { cwd: dir }) // no shell: `VAR=x` is taken for the program
  assert.equal(r.code, 127)
  assert.match(r.spawnError, /ENOENT/)
  const printed = await run([process.execPath, '-e', "console.log('spawn foo ENOENT'); process.exit(1)"], { cwd: dir })
  assert.equal(printed.code, 1)
  assert.equal(printed.spawnError, undefined)
  const gone = await run([process.execPath, '-e', "console.log('spawn foo ENOENT'); process.exit(127)"], { cwd: dir })
  assert.equal(gone.spawnError, undefined)
})

test('dshRunner: a spawn that throws, and one whose handle rejects, both carry spawnError; an exit does not', async () => {
  const thrown = dshRunner({ resolveExecutable: async (c) => c, spawn: () => { throw Object.assign(new Error('no such file'), { code: 'ENOENT' }) } })
  assert.deepEqual(await thrown(['x'], { cwd: '.' }), { code: 127, stdout: '', stderr: 'could not start x: no such file', ms: 0, timedOut: false, spawnError: 'ENOENT' })
  const rejected = dshRunner({ resolveExecutable: async (c) => c, spawn: () => ({ done: Promise.reject(new Error('boom')), collected: {} }) })
  const r = await rejected(['x'], { cwd: '.' })
  assert.equal(r.code, 127)
  assert.equal(r.spawnError, 'boom') // no code: the message
  const exited = dshRunner({ resolveExecutable: async (c) => c, spawn: () => ({ done: Promise.resolve({ exitCode: 127 }), collected: {} }) })
  assert.equal((await exited(['x'], { cwd: '.' })).spawnError, undefined)
})

test('nodeRunner: a JSON answer over 256 KiB (a large MR diff) comes back whole', async () => {
  const size = 400 * 1024
  const r = await nodeRunner()([process.execPath, '-e', `process.stdout.write(JSON.stringify([{ diff: 'x'.repeat(${size}) }]))`])
  assert.equal(r.code, 0)
  assert.equal(JSON.parse(r.stdout)[0].diff.length, size)
})

const SECRETS = { GH_TOKEN: 'a', GITHUB_TOKEN: 'a', GITLAB_TOKEN: 'a', GLAB_TOKEN: 'a', CI_JOB_TOKEN: 'a', NPM_TOKEN: 'a', NODE_AUTH_TOKEN: 'a', AWS_SECRET_ACCESS_KEY: 'a', AWS_PROFILE: 'a',
  GOOGLE_APPLICATION_CREDENTIALS: '/k.json', AZURE_CLIENT_ID: 'a', DATABASE_URL: 'postgres://u:p@h/d', FOO_TOKEN: 'a', FOO_SECRET: 'a', FOO_PASSWORD: 'a', FOO_API_KEY: 'a' }
const KEPT = { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 't', OPENAI_API_KEY: 'k', CODEX_HOME: '/c', HERMES_HOME: '/x', ARDHAN_HOME: '/a', LANG: 'C' }

test('scrubEnv: drops forge, registry, cloud, database and *_TOKEN/_SECRET/_PASSWORD/_API_KEY names; keeps the agents\' own credentials, PATH and HOME', () => {
  const out = scrubEnv({ ...SECRETS, ...KEPT, UNSET: undefined })
  assert.deepEqual(Object.keys(out).sort(), Object.keys(KEPT).sort())
  assert.equal(out.ANTHROPIC_API_KEY, 'k') // *_API_KEY, kept: a named agent credential
  assert.equal(out.CLAUDE_CODE_OAUTH_TOKEN, 't')
})

test('nodeRunner: scrub true starts the child without credentials and with PATH; without scrub the parent env is inherited', async () => {
  const saved = Object.fromEntries(Object.keys({ ...SECRETS, ...KEPT }).map((k) => [k, process.env[k]]))
  Object.assign(process.env, SECRETS, KEPT, { PATH: process.env.PATH, HOME: process.env.HOME })
  const show = `console.log(JSON.stringify(Object.keys(process.env)))`
  try {
    const run = nodeRunner()
    const scrubbed = JSON.parse((await run([process.execPath, '-e', show], { scrub: true })).stdout)
    for (const k of Object.keys(SECRETS)) assert.ok(!scrubbed.includes(k), `${k} leaked`)
    for (const k of ['PATH', 'HOME', 'ANTHROPIC_API_KEY']) assert.ok(scrubbed.includes(k), `${k} lost`)
    const plain = JSON.parse((await run([process.execPath, '-e', show])).stdout) // the engine's own git/gh path
    assert.ok(plain.includes('GH_TOKEN') && plain.includes('NPM_TOKEN'))
    const own = JSON.parse((await run([process.execPath, '-e', 'console.log(JSON.stringify(process.env.NPM_TOKEN))'], { scrub: true, env: { NPM_TOKEN: 'mine' } })).stdout)
    assert.equal(own, 'mine') // a caller's own env still wins
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('dshRunner: scrub true blanks the dropped keys it cannot remove; keeps the rest and the caller\'s env', async () => {
  const seen = []
  const subprocess = { resolveExecutable: async (c) => c, spawn: ({ env }) => { seen.push(env); return { done: Promise.resolve({ exitCode: 0 }), collected: {} } } }
  Object.assign(process.env, { ARDHAN_TEST_TOKEN: 'x', FOO_API_KEY: 'y' })
  try {
    const run = dshRunner(subprocess)
    await run(['x'], { cwd: '.', scrub: true, env: { FOO: '1' } })
    await run(['x'], { cwd: '.' })
  } finally { delete process.env.ARDHAN_TEST_TOKEN; delete process.env.FOO_API_KEY }
  assert.equal(seen[0].FOO_API_KEY, '') // blanked, not left out: the host merges env itself
  assert.equal(seen[0].ARDHAN_TEST_TOKEN, undefined) // a kept key is not copied: the host already has it
  assert.equal(seen[0].FOO, '1')
  assert.equal('FOO_API_KEY' in seen[1], false) // no scrub: nothing added
})

test('runChecks: a check runs without the parent\'s credentials', async () => {
  process.env.NPM_TOKEN = 'secret-token-value'
  try {
    const cmd = `node -e "process.exit(process.env.NPM_TOKEN === undefined && process.env.PATH ? 0 : 1)"`
    const { results } = await runChecks(nodeRunner(), tmpdir(), [{ name: 'env', command: cmd }])
    assert.equal(results[0].status, 'PASS')
  } finally { delete process.env.NPM_TOKEN }
})

test('git: a worktree with a path over 260 characters is removed whole (Windows stops halfway without core.longpaths)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-long-'))
  const repo = join(dir, 'repo')
  const wt = join(dir, 'wt')
  mkdirSync(repo)
  const ok = async (args) => { const r = await git(nodeRunner(), repo, args); assert.equal(r.code, 0, r.stderr) }
  await ok(['init', '-q'])
  await ok(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'init'])
  await ok(['worktree', 'add', '-q', '--detach', wt])
  const deep = join(wt, ...Array(6).fill('d'.repeat(50)))
  mkdirSync(deep, { recursive: true })
  writeFileSync(join(deep, 'f.txt'), 'x')
  await ok(['worktree', 'remove', '--force', wt])
  assert.equal(existsSync(wt), false)
})
