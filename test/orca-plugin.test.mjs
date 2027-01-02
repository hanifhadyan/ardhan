// The Orca plugin (orca-plugin.json, hosts/orca/worker.mjs): the worker runs against a fake `orca`, with a real board on a
// throwaway ARDHAN_HOME, or a stand-in board where a test has to see each request or break the board.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import childProcess, { spawn } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import activate, { deactivate } from '../hosts/orca/worker.mjs'
import { newRun, Store } from '../src/store.js'
import { parseArgs } from '../bin/ardhan.mjs'

const dir = (name) => mkdtempSync(join(tmpdir(), `ardhan-orca-${name}-`))
process.env.ARDHAN_HOME = dir('home')
delete process.env.ARDHAN_ROLE // inside a run it is set, and such a board takes no decision
const WORKER = new URL('../hosts/orca/worker.mjs', import.meta.url).href
const CLI = new URL('../bin/ardhan.mjs', import.meta.url)

const until = async (what, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 25))) {
    const got = await what()
    if (got) return got
    if (Date.now() > end) throw new Error(`never: ${what}`)
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const refused = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(false) }).on('error', () => resolve(true))
})
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

/** The worker in this process; `bar` collects the status bar, `calls` every other host call. Stopped after the test. */
function plugin(t, { options, host = async () => ({}), update = async () => ({}) } = {}) {
  const handlers = {}
  const bar = []
  const calls = []
  activate({
    panels: { handle: (name, fn) => { handlers[name] = fn } },
    host: { call: async (method, params) => { if (method === 'statusBar.update') { bar.push(params); return update() } calls.push([method, params]); return host(method, params) } },
    log() {},
  }, options)
  t.after(deactivate)
  const board = (method, path, body) => handlers.board({ method, path, body })
  return { board, open: (run) => handlers.open({ run }), bar, calls, status: (text) => until(() => bar.at(-1)?.text === text) }
}

/** A program the worker starts instead of `ardhan ui`. Each start adds `{ pid, argv }` to `starts`. */
function entry(code) {
  const home = dir('entry')
  const starts = join(home, 'starts')
  const file = join(home, 'entry.mjs')
  writeFileSync(file, `import http from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\\n')
${code}`)
  return { file, home, starts: () => lines(starts) }
}

/** A board that records every request in `asked()`, answers /api/board from the file `board.json` and ends on /api/stop. */
function standIn(delayMs = 0) {
  const log = (home) => join(home, 'asked')
  const made = entry(`const here = new URL('.', import.meta.url)
const LOG = new URL('asked', here), BOARD = new URL('board.json', here)
let open = 0
const server = http.createServer((req, res) => {
  let body = ''
  open++
  req.on('data', (d) => { body += d }).on('end', () => {
    appendFileSync(LOG, JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, origin: req.headers.origin, type: req.headers['content-type'], secret: req.headers['x-ardhan-secret'], body, open }) + '\\n')
    const done = (type, out) => setTimeout(() => { open--; res.writeHead(200, { 'content-type': type }); res.end(out) }, ${delayMs})
    if (req.url === '/api/stop') return process.exit(0)
    if (existsSync(new URL('hang', here))) return // taken, and never answered
    if (req.url.endsWith('/huge.png')) return done('image/png', Buffer.alloc(3_000_000))
    if (req.url.endsWith('/big.png')) return done('image/png', Buffer.alloc(900_000))
    if (req.url.startsWith('/proof/')) return done('image/png', 'png')
    done('application/json', existsSync(BOARD) ? readFileSync(BOARD) : '{"runs":[]}')
  })
})
server.listen(0, '127.0.0.1', () => console.log('Ardhan board: http://localhost:' + server.address().port + '/ (Ctrl-C to stop)'))
appendFileSync(new URL('env', here), JSON.stringify(process.env))
process.stdin.on('data', (d) => appendFileSync(new URL('stdin', here), d)).on('end', () => process.exit(0))`)
  const read = (name) => readFileSync(join(made.home, name), 'utf8')
  return { ...made, read, asked: () => lines(log(made.home)), answers: (text) => writeFileSync(join(made.home, 'board.json'), text), hangs: (on) => (on ? writeFileSync(join(made.home, 'hang'), '') : rmSync(join(made.home, 'hang'))) }
}

/** The worker in a process of its own: one board request, whose answer it prints. */
function lonely(env = process.env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
const { default: activate, deactivate } = await import(${JSON.stringify(WORKER)})
const handlers = {}
activate({ panels: { handle: (n, f) => { handlers[n] = f } }, host: { call: async () => ({}) }, log() {} })
console.log(JSON.stringify(await handlers.board({ method: 'GET', path: '/api/board' })))
if (process.env.LONELY_END) deactivate()
else setInterval(() => {}, 1000)`], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const answer = new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) resolve(JSON.parse(out)) })
    child.on('exit', () => reject(new Error(`the worker ended: ${out}`)))
  })
  return { child, answer }
}

test('the manifest: the values Orca is given, and only the two workspace permissions', () => {
  const m = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual([m.manifestVersion, m.id, m.execution, m.pluginApi, m.engines.orca, m.main], [2, 'ardhan', 'trusted-worker', 1, '>=1.4.330', 'hosts/orca/worker.mjs'])
  assert.deepEqual(m.contributes.panels.map((p) => [p.entry, p.placement]), [['ui/index.html', 'page']])
  assert.equal(m.contributes.statusBarItems.length, 1)
  assert.equal(m.contributes.statusBarItems[0].command, undefined)
  assert.deepEqual(m.capabilities, [{ kind: 'workspace:read' }, { kind: 'workspace:write' }])
  assert.equal(m.publisher, undefined)
})

test('worker: five requests at once start one board, on a free port while 7311 is taken, and 7311 hears nothing', async (t) => {
  let heard = 0
  const other = net.createServer((s) => { heard++; s.destroy() })
  // already taken by somebody else: then the worker meets that program instead
  await new Promise((r) => other.once('error', r).listen(7311, '127.0.0.1', r))
  t.after(() => other.close())
  const p = plugin(t)
  const answers = await Promise.all(Array.from({ length: 5 }, () => p.board('GET', '/api/board')))
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200, 200])
  assert.equal(new Set(answers.map((a) => a.port)).size, 1)
  assert.notEqual(answers[0].port, 7311)
  assert.ok(Array.isArray(JSON.parse(answers[0].body).runs))
  assert.equal(heard, 0)
  const stop = await p.board('POST', '/api/stop', JSON.stringify({ run: 'A-nothing', action: 'pause' }))
  assert.deepEqual([stop.status, JSON.parse(stop.body)], [400, { error: 'bad request' }]) // past the board's Origin check
  // a real board read the worker's secret from stdin: the worker's decision gets past it, the same one from elsewhere does not
  const decision = JSON.stringify({ run: 'A-nothing', action: 'approve', sha: 'x' })
  assert.equal((await p.board('POST', '/api/decide', decision)).status, 409)
  const port = answers[0].port
  const direct = await fetch(`http://127.0.0.1:${port}/api/decide`, { method: 'POST', headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }, body: decision })
  assert.equal(direct.status, 403)
})

test('worker: its board ends by itself when the worker is killed', async () => {
  const { child, answer } = lonely()
  const { port, status } = await answer
  assert.equal(status, 200)
  child.kill('SIGKILL')
  await until(() => refused(port))
})

test('worker: without `node` on the PATH the answer says so in plain words', async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'))
  const { answer } = lonely({ ...env, PATH: dir('empty'), LONELY_END: '1' })
  assert.match((await answer).error, /Node\.js was not found/)
})

test('worker: refused calls never reach the board; the allowed ones carry its Host, Origin and content type', async (t) => {
  const stub = standIn()
  const p = plugin(t, { options: { entry: stub.file, pollMs: 3_600_000 } })
  await p.status('Ardhan')
  const before = stub.asked().length
  for (const [method, path, body] of [['constructor', '/api/board'], ['toString', '/api/board'], ['__proto__', '/api/board'], [['GET'], '/api/board'], [5, '/api/board'],
    ['GET', '/api/ask'], ['POST', '/api/ask', '{}'], ['POST', '/api/yes', '{}'], ['POST', '/api/passkey', '{}'], ['GET', '/office'], ['GET', '/'],
    ['GET', 'http://127.0.0.1:7311/api/board'], ['GET', '/proof/A-x/%2e%2e/%2e%2e/api/ask.png'], ['GET', '/proof/A-x/../../api/ask.png'], ['GET', '/proof/A-x/a%5cb.png'], ['GET', '/proof/A-x/index.html'],
    ['GET', '/proof/A-x/a.png?x=1'], ['POST', '/proof/A-x/a.png', '{}'], ['POST', '/api/board', '{}'], ['DELETE', '/api/stop'], ['POST', '/api/stop'], ['GET', undefined], ['GET', '/proof/A-x/\ud800.png']]) {
    assert.deepEqual(await p.board(method, path, body), { error: 'The Orca plugin does not relay this request.', refused: true }, `${method} ${path}`)
  }
  assert.equal(stub.asked().length, before)
  const { port } = await p.board('POST', '/api/roles', '{"a":1}')
  const got = stub.asked().at(-1)
  assert.deepEqual([got.method, got.url, got.host, got.origin, got.type, got.body], ['POST', '/api/roles', `127.0.0.1:${port}`, `http://127.0.0.1:${port}`, 'application/json', '{"a":1}'])
})

test('worker: a secret of its own goes to each board on stdin and to /api/decide only; never to argv, the environment or the page', async (t) => {
  const stub = standIn()
  const p = plugin(t, { options: { entry: stub.file, pollMs: 3_600_000 } })
  await p.status('Ardhan')
  const answered = [await p.board('POST', '/api/decide', '{"run":"A-x"}'), await p.board('POST', '/api/roles', '{}')]
  const secret = stub.read('stdin').split('\n')[0]
  assert.match(secret, /^[0-9a-f]{64}$/)
  assert.deepEqual(stub.asked().map((a) => [a.url, a.secret]), [['/api/board', undefined], ['/api/decide', secret], ['/api/roles', undefined]])
  for (const [what, text] of [['argv', JSON.stringify(stub.starts())], ['environment', stub.read('env')], ['answers', JSON.stringify(answered)], ['status bar', JSON.stringify(p.bar)]]) assert.ok(!text.includes(secret), what)
  await p.board('POST', '/api/stop', '{}') // the stand-in ends: the next request starts another board
  await until(async () => { await p.board('GET', '/api/board'); return stub.starts().length === 2 })
  await until(() => stub.read('stdin') === `${secret}\n${secret}\n`)
})

test('worker: a proof image is a data URL; only spaces and other letters are escaped; one too big for an answer says so', async (t) => {
  const stub = standIn()
  const p = plugin(t, { options: { entry: stub.file, pollMs: 3_600_000 } })
  const small = await p.board('GET', '/proof/A-x/my shot é%20.png')
  assert.equal(small.data, `data:image/png;base64,${Buffer.from('png').toString('base64')}`)
  assert.equal(stub.asked().at(-1).url, '/proof/A-x/my%20shot%20%C3%A9%20.png')
  for (const name of ['big', 'huge']) assert.deepEqual(await p.board('GET', `/proof/A-x/${name}.png`), { port: small.port, tooBig: true }, name)
})

test('worker: a board that ends during a stop gives no answer, the stop is not sent again, and the next request starts it', async (t) => {
  const kids = []
  const real = childProcess.spawn
  childProcess.spawn = (...args) => { const kid = real(...args); kids.push(kid); return kid }
  syncBuiltinESMExports() // the worker's `spawn` is now this one
  t.after(() => { childProcess.spawn = real; syncBuiltinESMExports() })
  const stub = standIn()
  const p = plugin(t, { options: { entry: stub.file, pollMs: 3_600_000 } })
  await p.status('Ardhan')
  const lost = await p.board('POST', '/api/stop', '{"run":"A-x","action":"pause"}')
  assert.deepEqual(Object.keys(lost).sort(), ['lost', 'port'])
  await until(() => kids[0].exitCode !== null) // set as the worker is told of the end
  assert.equal((await p.board('GET', '/api/board')).status, 200) // the first request after it, not a later one
  assert.equal(stub.starts().length, 2)
  assert.equal(stub.asked().filter((a) => a.url === '/api/stop').length, 1)
})

test('worker: a board that never answers is given up on, said in the status bar, and a POST to it is not sent again', async (t) => {
  const stub = standIn()
  const p = plugin(t, { options: { entry: stub.file, pollMs: 50, readMs: 500, relayMs: 500 } })
  await p.status('Ardhan')
  stub.hangs(true)
  await p.status('Ardhan: the board cannot be read')
  const { port, ...lost } = await p.board('POST', '/api/roles', '{}')
  assert.deepEqual(lost, { lost: true })
  // a decision whose command hangs before its claim is the same: given up on, never sent a second time
  const { port: at, ...stalled } = await p.board('POST', '/api/decide', '{"run":"A-x","action":"answer","sha":"q","text":"w"}')
  assert.deepEqual(stalled, { lost: true })
  stub.hangs(false)
  await p.status('Ardhan')
  assert.deepEqual(stub.asked().filter((a) => a.method === 'POST').map((a) => a.url), ['/api/roles', '/api/decide'])
  assert.equal(stub.starts().length, 1)
})

test('worker: a board that cannot start is tried once more on a free port, and the reason is told', async (t) => {
  const bad = entry(`console.error('ardhan: the store is broken'); process.exit(2)`)
  const p = plugin(t, { options: { entry: bad.file, pollMs: 3_600_000 } })
  await p.status('Ardhan: the board cannot be read')
  assert.match(p.bar.at(-1).tooltip, /The board could not start: ardhan: the store is broken/)
  assert.deepEqual(bad.starts().map((s) => s.argv), [['ui', '--port', '7311', '--until-stdin-ends'], ['ui', '--port', '0', '--until-stdin-ends']])
  assert.match((await p.board('GET', '/api/board')).error, /the store is broken/)
})

test('worker: a board that dies tells the line of stderr that names the error, not the tail of its trace', async (t) => {
  const reason = async (code) => {
    const p = plugin(t, { options: { entry: entry(code).file, pollMs: 3_600_000 } })
    const { error } = await p.board('GET', '/api/board')
    deactivate()
    return error.replace('The board could not start: ', '')
  }
  const says = (text) => `process.stderr.write(${JSON.stringify(text)}); process.exit(1)`
  // a real trace of Node's own: source line and caret first, the stack and `Node.js v…` last
  assert.equal(await reason(`import { createRequire } from 'node:module'\ncreateRequire(import.meta.url)('./nope')`), "Error: Cannot find module './nope'")
  assert.equal(await reason(says("(node:1) ExperimentalWarning: x\r\nardhan: EEXIST: file already exists, mkdir 'x'\r\n    at mkdirSync\r\n")), "ardhan: EEXIST: file already exists, mkdir 'x'")
  assert.equal(await reason(says('file:1\n\nUncaught TypeError [ERR_X]: bad\n')), 'TypeError [ERR_X]: bad')
  assert.equal(await reason(says(`\n\nsomething broke\n${'x\n'.repeat(3000)}`)), 'something broke')
  assert.equal(await reason(says(`ardhan: ${'y'.repeat(300)}\n`)), `ardhan: ${'y'.repeat(192)}`)
  assert.equal(await reason(`console.log('half a line'); process.exit(3)`), 'half a line')
  assert.equal(await reason('process.exit(3)'), 'it ended with code 3')
})

test('worker: a board that prints no address in time is ended, and the next request tries again', async (t) => {
  const mute = entry('setInterval(() => {}, 1000)')
  const p = plugin(t, { options: { entry: mute.file, startMs: 1000, pollMs: 3_600_000 } })
  await p.status('Ardhan: the board cannot be read')
  await until(() => !alive(mute.starts()[0].pid))
  assert.equal(mute.starts().length, 1)
  assert.match((await p.board('GET', '/api/board')).error, /printed no address within 1 seconds/)
  assert.equal(mute.starts().length, 2)
})

test('worker: a late first exit and a silent fallback share one deadline, so the reason arrives before Orca gives up', async (t) => {
  const slow = entry(`if (process.argv.includes('7311')) setTimeout(() => process.exit(2), 3000)
else setInterval(() => {}, 1000)`)
  const from = Date.now()
  const p = plugin(t, { options: { entry: slow.file, startMs: 5000, pollMs: 3_600_000 } })
  assert.match((await p.board('GET', '/api/board')).error, /printed no address within 5 seconds/)
  assert.ok(Date.now() - from < 7000, `${Date.now() - from} ms`) // a fresh timer for the fallback: 8000 ms or more
  assert.equal(slow.starts().length, 2)
  await until(() => !alive(slow.starts()[1].pid))
})

test('worker: stopped while the board starts, that process ends and no second start follows', async (t) => {
  const mute = entry('setInterval(() => {}, 1000)')
  const p = plugin(t, { options: { entry: mute.file } })
  const asked = p.board('GET', '/api/board')
  await until(() => mute.starts().length)
  deactivate()
  assert.ok((await asked).error)
  await until(() => !alive(mute.starts()[0].pid))
  assert.match((await p.board('GET', '/api/board')).error, /stopping/)
  assert.equal(mute.starts().length, 1)
})

test('status bar: counts the waiting runs of a real board, without a command to run', async (t) => {
  const was = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = dir('status')
  t.after(() => { process.env.ARDHAN_HOME = was })
  const store = new Store(process.env.ARDHAN_HOME)
  const waiting = (goal) => store.save({ ...newRun(store, { repo: process.env.ARDHAN_HOME, goal }), stage: 'blocked', blocked: { reason: 'needs_info' } })
  const runs = [waiting('one'), waiting('two')]
  const p = plugin(t, { options: { pollMs: 50 } })
  await p.status('Ardhan: 2 need you')
  store.save({ ...runs[0], stage: 'done' }) // a finished run waits for nothing
  await p.status('Ardhan: 1 needs you')
  store.save({ ...runs[1], stage: 'done' })
  await p.status('Ardhan')
  assert.deepEqual([...new Set(p.bar.map((b) => b.id))], ['needs'])
})

test('status bar: a board that cannot be read is said, and no old number stays; polls never overlap', async (t) => {
  const stub = standIn(100)
  stub.answers(JSON.stringify({ runs: [{ column: 'approve', wait: {} }, { column: 'done', wait: {} }, { column: 'build' }] }))
  let refusals = 1
  const p = plugin(t, { options: { entry: stub.file, pollMs: 5 }, update: async () => { if (refusals-- > 0) throw new Error('not yet') } }) // a refused update does not end the polls
  await p.status('Ardhan: 1 needs you')
  stub.answers('{"error":"board unavailable"}')
  await p.status('Ardhan: the board cannot be read')
  assert.deepEqual([...new Set(stub.asked().map((a) => a.open))], [1])
})

test('open workspace: the local Orca workspace at the run\'s worktree, whatever the case and slashes', async (t) => {
  const store = new Store(process.env.ARDHAN_HOME)
  const tree = join(dir('tree'), 'Work')
  mkdirSync(tree)
  const run = (worktree) => store.save({ ...newRun(store, { repo: tree, goal: 'open it' }), worktree }).id
  const other = process.platform === 'win32' ? `${tree.toUpperCase().replaceAll('\\', '/')}/` : `${tree}/`
  let rows = [{ id: 'remote', hostId: 'ssh:box', path: tree }, { id: 'mine', hostId: 'local', path: other }]
  let opens = async () => ({ opened: true })
  let lists = async () => ({ workspaces: rows })
  const p = plugin(t, { options: { entry: standIn().file, pollMs: 3_600_000 }, host: async (method) => (method === 'workspace.list' ? lists() : opens()) })
  const NONE = { error: 'No workspace for this run in Orca' }
  assert.deepEqual(await p.open(run({ path: tree })), {})
  assert.deepEqual(p.calls.at(-1), ['workspace.open', { workspaceId: 'mine' }])
  p.calls.length = 0
  for (const id of [run(null), run({ path: join(tree, 'gone') }), 'A-nothing', '../x', undefined]) assert.deepEqual(await p.open(id), NONE, String(id))
  assert.deepEqual(p.calls, [])
  rows = [rows[0]] // Orca lists the path only on another host
  assert.deepEqual(await p.open(run({ path: tree })), NONE)
  assert.deepEqual(p.calls.map(([m]) => m), ['workspace.list'])
  rows = [{ id: 'folder', hostId: null, path: tree }]
  opens = async () => { throw new Error('not in this Orca') }
  assert.deepEqual(await p.open(run({ path: tree })), { error: 'Orca could not open the workspace: not in this Orca' })
  p.calls.length = 0
  lists = async () => { throw new Error('no list') }
  assert.deepEqual(await p.open(run({ path: tree })), { error: 'Orca could not open the workspace: no list' })
  assert.deepEqual(p.calls.map(([m]) => m), ['workspace.list'])
})

test('ardhan ui: only --until-stdin-ends ties it to stdin, and a taken port still exits 1', async (t) => {
  assert.deepEqual(parseArgs(['ui', '--until-stdin-ends', 'next']), { _: ['ui', 'next'], flags: { 'until-stdin-ends': true } })
  const ui = (...args) => {
    const child = spawn(process.execPath, [fileURLToPath(CLI), 'ui', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    t.after(() => child.kill())
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const exit = new Promise((r) => child.on('exit', r))
    return { child, exit, port: () => until(() => /localhost:(\d+)\//.exec(out)?.[1]) }
  }
  const plain = ui('--port', '0')
  const tied = ui('--port', '0', '--until-stdin-ends')
  const port = Number(await plain.port())
  await tied.port()
  plain.child.stdin.end()
  tied.child.stdin.end()
  assert.equal(await tied.exit, 0)
  assert.equal(plain.child.exitCode, null)
  assert.equal(await refused(port), false)
  assert.equal(await ui('--port', String(port), '--until-stdin-ends').exit, 1)
})
