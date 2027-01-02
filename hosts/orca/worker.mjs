// The worker of the Ardhan plugin for Orca (orca-plugin.json). It starts the normal board (`ardhan ui`) and relays the page's
// requests to it, because a plugin frame cannot reach a server. It alone can send the user's decisions (approve, answer, ship,
// resume, post): it gives each board it starts a secret on stdin and adds it to those requests only. It also keeps the status
// bar count and opens a run's workspace.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { hostHome } from '../../src/host.js'
import { Store } from '../../src/store.js'

const ENTRY = fileURLToPath(new URL('../../bin/ardhan.mjs', import.meta.url))
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const ANSWER_MAX = 1000 * 1024 // Orca refuses an answer over 1 MiB; the rest is room for its envelope
const NO_WORKSPACE = 'No workspace for this run in Orca'
const RELAYED = { GET: ['/api/board', '/api/settings'], POST: ['/api/stop', '/api/roles', '/api/decide'] }

/** The path to request for a call the page may make, else null. Only spaces and non-ASCII are escaped: a `%` escape stays. */
function relayed(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string') return null
  if (Object.hasOwn(RELAYED, method) && RELAYED[method].includes(path)) return path
  if (method !== 'GET' || !path.startsWith('/proof/') || !/\.(png|jpe?g|gif|webp)$/i.test(path)) return null
  if (/[\\?#]|%2e|%5c|(^|\/)\.\.?(\/|$)/i.test(path)) return null
  try { return path.replace(/[^\x21-\x7e]+/g, encodeURIComponent) } catch { return null } // half a surrogate pair
}

/** One request, never repeated: `{ status, type, raw }`, `{ tooBig: true }` past `max` bytes, or `{ lost: true }` without a whole answer. */
function send(port, method, path, { body, secret, max = Infinity, timeoutMs }) {
  return new Promise((resolve) => {
    const lost = () => resolve({ lost: true })
    const headers = method === 'POST' ? { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(secret && { 'x-ardhan-secret': secret }) } : {}
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => { // node:http: fetch would normalise the path
      const chunks = []
      let size = 0
      res.on('data', (d) => {
        chunks.push(d)
        if ((size += d.length) > max) { resolve({ tooBig: true }); req.destroy() }
      })
      res.on('end', () => (res.complete ? resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '', raw: Buffer.concat(chunks) }) : lost()))
      res.on('error', lost).on('close', lost)
    })
    req.setTimeout(timeoutMs, () => req.destroy())
    req.on('error', lost)
    req.end(method === 'POST' ? body : undefined)
  })
}

/** Why a board ended, from its stderr: the line that names the error, else the first line with text; `''` without one. */
function reasonOf(stderr) {
  const lines = stderr.split(/\r?\n/).map((l) => l.replace(/^Uncaught /, ''))
  return (lines.find((l) => /^(ardhan: |\w*Error( \[\w+\])?: .)/.test(l)) ?? lines.find((l) => l.trim()) ?? '').trim()
}

/** The one `ardhan ui` of this worker. `port()` starts it when none runs; simultaneous calls share the start. */
function boardProcess(entry, startMs, secret) {
  let started = null // the promise of the port
  let child = null
  let stopped = false
  const boot = (port, deadline) => new Promise((resolve, reject) => {
    // stdin stays open for as long as this worker lives: the board ends when it closes, also when the worker is killed
    const proc = child = spawn('node', [entry, 'ui', '--port', port, '--until-stdin-ends'], { cwd: ROOT, stdio: 'pipe', windowsHide: true })
    let out = ''
    let err = ''
    let up = false
    const fail = (message, ended = false) => { clearTimeout(timer); reject(Object.assign(new Error(message), { ended })) }
    const timer = setTimeout(() => { fail(`The board printed no address within ${startMs / 1000} seconds.`); proc.kill() }, deadline - Date.now())
    proc.stdin.on('error', () => {})
    proc.stdin.write(`${secret}\n`) // never in argv or the environment, which other programs can read
    proc.stderr.on('data', (d) => { err = (err + d).slice(0, 4000) }) // from the start: a stack trace ends in nothing useful
    proc.stdout.on('data', (d) => {
      if (up) return
      out = (out + d).slice(-400)
      const found = /Ardhan board: http:\/\/localhost:(\d+)\//.exec(out)
      if (found) { up = true; clearTimeout(timer); resolve(Number(found[1])) }
    })
    proc.on('error', (e) => fail(e.code === 'ENOENT' ? 'Node.js was not found. Install it, or put `node` on the PATH that Orca runs with.' : `The board could not start: ${e.message}`))
    proc.on('exit', () => { if (up && child === proc) started = null })
    proc.on('close', (code) => fail(`The board could not start: ${(reasonOf(err) || out.trim() || `it ended with code ${code}`).slice(0, 200)}`, true))
  })
  return {
    port() {
      if (stopped) return Promise.reject(new Error('The Ardhan plugin is stopping.'))
      if (!started) {
        const deadline = Date.now() + startMs // for both attempts: the page gives a request 30 s
        started = boot('7311', deadline)
          .catch((e) => { if (!e.ended || stopped) throw e; return boot('0', deadline) }) // it ended at once: 7311 is taken
          .catch((e) => { started = null; throw e })
      }
      return started
    },
    stop() { stopped = true; child?.kill() },
  }
}

const samePath = (path) => {
  const p = String(path).replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? p.toLowerCase() : p
}

let stop = null

/** The second argument is for the tests; Orca passes none. */
export default function activate(orca, { entry = ENTRY, startMs = 20_000, pollMs = 30_000, relayMs = 110_000, readMs = 20_000 } = {}) {
  const secret = randomBytes(32).toString('hex')
  const board = boardProcess(entry, startMs, secret)

  orca.panels.handle('board', async (input) => {
    const { method = 'GET', path, body } = input ?? {}
    const target = relayed(method, path)
    if (!target || (method === 'POST' && typeof body !== 'string')) return { error: 'The Orca plugin does not relay this request.', refused: true } // says nothing about the board
    let port
    try { port = await board.port() } catch (e) { return { error: e.message } }
    const { status, type, raw, ...failed } = await send(port, method, target, { body, secret: target === '/api/decide' ? secret : undefined, max: ANSWER_MAX, timeoutMs: relayMs })
    // every answer names the port: a click must open a link at once, with no request before it
    if (!raw) return { port, ...failed }
    const answer = !target.startsWith('/proof/') ? { port, status, body: raw.toString('utf8') }
      : status === 200 && type.startsWith('image/') ? { port, status, data: `data:${type};base64,${raw.toString('base64')}` } : { port, status }
    return Buffer.byteLength(JSON.stringify(answer)) > ANSWER_MAX ? { port, tooBig: true } : answer
  })

  orca.panels.handle('open', async (input) => {
    try {
      const run = typeof input?.run === 'string' ? new Store(hostHome()).get(input.run) : null // `get` refuses a bad id
      const path = run?.worktree?.path
      if (!path || !existsSync(path)) return { error: NO_WORKSPACE }
      const { workspaces } = await orca.host.call('workspace.list', {})
      // `null`: a folder workspace of this machine records no host
      const row = workspaces.find((w) => (w.hostId === 'local' || w.hostId === null) && samePath(w.path) === samePath(path))
      if (!row) return { error: NO_WORKSPACE }
      await orca.host.call('workspace.open', { workspaceId: row.id })
      return {}
    } catch (e) { return { error: `Orca could not open the workspace: ${e.message}` } }
  })

  let timer
  let stopped = false
  const poll = async () => {
    let status
    try {
      const res = await send(await board.port(), 'GET', '/api/board', { timeoutMs: readMs })
      if (res.status !== 200) throw new Error(res.lost ? 'No answer from the board.' : `The board answered ${res.status}.`)
      const n = JSON.parse(res.raw).runs.filter((r) => r.column !== 'done' && r.wait).length // as the page counts them
      status = { text: n ? `Ardhan: ${n} ${n === 1 ? 'needs' : 'need'} you` : 'Ardhan', tooltip: 'Runs that wait for you', tone: n ? 'warning' : 'neutral' }
    } catch (e) {
      status = { text: 'Ardhan: the board cannot be read', tooltip: String(e.message).slice(0, 256), tone: 'danger' }
    }
    if (stopped) return
    await orca.host.call('statusBar.update', { id: 'needs', ...status }).catch((e) => orca.log(`status bar: ${e.message}`))
    if (!stopped) timer = setTimeout(poll, pollMs) // after this one: polls never overlap
  }
  poll()

  stop = () => { stopped = true; clearTimeout(timer); board.stop() }
}

export function deactivate() {
  stop?.()
}
