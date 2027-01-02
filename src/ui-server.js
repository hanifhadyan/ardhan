// `ardhan ui`: every run as an animated office on a local web page. GET / (ui/index.html) with its artwork, GET /api/board (board.js JSON), GET /api/settings (the settings in force, never a file or a path),
// GET /proof/<run>/<file> (a run's proof images and videos and its report page), and these writes: POST /api/roles sets which model a role uses;
// /api/decide is the user's click in the Orca page (approve, answer, ship, resume, post), taken only with the secret of the plugin's worker;
// /api/stop pauses or cancels a run. Binds 127.0.0.1 only and checks Host, so a web page on another origin cannot read it through DNS rebinding.
import { alive } from './proc.js'
import { createServer } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { pipeline } from 'node:stream'
import { basename, extname, isAbsolute, join, relative } from 'node:path'
import { board, CHANGED, decisionOf } from './board.js'
import { engineGone } from './queue.js'
import { releaseLock, takeLock } from './lock.js'
import { IMAGES, RECORDINGS, SCRIPT_SHA256, proofDir } from './proof-report.js'
import { loadReview } from './review.js'
import { configRevision, hostHome, loadCatalog, loadConfig, readQuota, saveRoles } from './host.js'
import { CLAUDE_TIGHT, crossCheckRoute, DEFAULT_EFFORT, DEFAULT_ROLES, resolveRoles, roleAdvice, roleOptions } from './models.js'
import { projectConfig } from './checks.js'
import { RUN_DEFAULTS } from './engine.js'

const PAGE = new URL('../ui/index.html', import.meta.url)
// the office's artwork: these names only, so no request path ever reaches the disk
const ART = new Map(['cast', 'day', 'rain', 'rail-day', 'rail-rain'].map((n) => [`/office/${n}.png`, new URL(`../ui/office/${n}.png`, import.meta.url)]))
const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  // the page is one file with inline CSS and JS and talks to this server only; img-src and media-src let it show /proof/ screenshots and videos
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; media-src 'self'; frame-ancestors 'none'",
}
// A proof page is a file the tester can write, so it never gets the board's policy: its own origin is opaque (sandbox, no
// allow-same-origin: it cannot read /api/board), it may run the report's one script (by hash) and load only images and videos, and it
// has no connect, form, frame or base. Images stay served under the board's policy.
const PROOF_PAGE_CSP = `default-src 'none'; sandbox allow-scripts; script-src 'sha256-${SCRIPT_SHA256}'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'`
const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.html': 'text/html; charset=utf-8' }

/**
 * The real file behind `<proof folder of run id>/<segments>`, or null. Only an image, a video or the root index.html, and only when
 * its real path (symlinks followed) stays inside the run's folder, which must itself be a real directory: a symlinked run folder
 * would make wherever it points the trusted root. Any failure is null: the caller says 404, no detail.
 */
function proofFile(id, segments) {
  if (!/^A-[\w-]+$/.test(id) || !segments.length || segments.some((s) => !s || s === '.' || s === '..' || /[/\\\0]/.test(s))) return null
  try {
    if (!lstatSync(proofDir(id)).isDirectory()) return null // lstat does not follow: a symlink is not a directory here
    const dir = realpathSync(proofDir(id))
    const file = realpathSync(join(dir, ...segments))
    const rel = relative(dir, file)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
    const ext = extname(file).toLowerCase()
    if (!IMAGES.has(ext) && !RECORDINGS[ext] && rel !== 'index.html') return null
    return statSync(file).isFile() ? file : null
  } catch { return null }
}

/** A video in parts as the player asks for them (`Range`): without them a browser cannot jump to a moment in it. `head(code, headers)` writes the head and gives the response back. */
function sendVideo(req, file, head) {
  const { size } = statSync(file)
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (!m || (!m[1] && !m[2])) return void stream(createReadStream(file), head(200, { 'content-length': size, 'accept-ranges': 'bytes' }))
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  if (start > end) return void head(416, { 'content-range': `bytes */${size}` }).end()
  stream(createReadStream(file, { start, end }), head(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' }))
}
const stream = (from, res) => pipeline(from, res, () => {}) // a player that closes early, or a file that went away: the answer just ends

/**
 * What board.js reads from disk: the review draft, the run's uploads.json, whether /proof/ serves a file, and quota.json as it is
 * (host.js readQuota hides an entry older than 15 minutes; the plan pills show how old it is).
 */
const READERS = {
  draft: (id) => loadReview(id),
  uploads: (id) => {
    const map = JSON.parse(readFileSync(join(proofDir(id), 'uploads.json'), 'utf8'))
    return map && typeof map === 'object' && !Array.isArray(map) ? map : undefined
  },
  alive,
  manifest: (id) => JSON.parse(readFileSync(join(proofDir(id), 'manifest.json'), 'utf8')),
  exists: (id, rel) => proofFile(id, String(rel).split('/')) !== null,
  quota: () => {
    const file = JSON.parse(readFileSync(join(hostHome(), 'quota.json'), 'utf8'))
    return file && typeof file === 'object' && !Array.isArray(file) ? file : undefined
  },
}

/**
 * The settings in force: each model role with what it resolves to now, what it can be set to and advice, how full each plan is, which model the next cross-check gets and why, and the run
 * rules of every project that has a run. A project's settings file that cannot be read says so; its error text (it names a path) stays here.
 */
async function settingsView(store, usage) {
  const revision = configRevision() // before the read: a write in between makes a later save refuse, never overwrite
  const config = loadConfig()
  const { catalog, source } = loadCatalog(config)
  const roles = resolveRoles(catalog, undefined, config.roles)
  const [claude, codex] = await Promise.all(['claude', 'codex'].map((p) => usage(p)))
  const { route, reason } = crossCheckRoute(roles, codex, RUN_DEFAULTS.gptMaxUsedPercent)
  const claudeUsed = claude?.windows?.length ? Math.max(...claude.windows.map((w) => w.usedPercent)) : undefined
  const repos = [...new Set(store.list(Infinity).map((r) => r.repo).filter(Boolean))]
  return {
    revision,
    source,
    plans: [['Claude Max', claude], ['ChatGPT Plus', codex]].map(([name, u]) => ({ name, windows: (u?.windows ?? []).map((w) => ({ name: w.name, usedPercent: w.usedPercent })) })),
    tight: claudeUsed >= CLAUDE_TIGHT,
    roles: Object.entries(roles).map(([role, r]) => ({ role, spec: r.spec, model: r.model ?? null, effort: DEFAULT_EFFORT[role] ?? null, changed: r.spec !== DEFAULT_ROLES[role], options: Object.hasOwn(DEFAULT_ROLES, role) ? roleOptions(role, catalog) : [], advice: roleAdvice(role, roles, catalog, claudeUsed), ...(r.error && { error: 'no matching model' }) })),
    crossCheck: { model: route?.model ?? null, reason },
    projects: repos.map((repo) => {
      const cfg = projectConfig(repo)
      const { maxRounds, crossCheck } = { ...RUN_DEFAULTS, ...cfg }
      return cfg.error ? { name: basename(repo), error: 'its settings file cannot be read' } : { name: basename(repo), maxRounds, crossCheck, lessons: cfg.lessons !== false }
    }),
  }
}

const MAX_BODY = 4096
const MAX_DECISION = 65_536 // /api/decide alone: an answer or a note of MAX_TEXT characters
const MAX_TEXT = 10_000 // Windows takes a command line of at most 32,767 characters
/** The JSON body of a request; throws when it is longer than `max` bytes or no JSON. */
async function bodyOf(req, max) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > max) throw new Error('too long')
    chunks.push(c)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** The JSON body of a POST only this page may send: a page of another origin cannot forge Origin, a proof page has the origin `null`. Answers a refusal itself (→ undefined). */
async function ownBody(req, json, max = MAX_BODY) {
  if (req.headers.origin !== `http://${req.headers.host}` || !/^application\/json\b/.test(req.headers['content-type'] ?? '')) return void json(403, { error: 'only the Ardhan page can send this' })
  try {
    const body = await bodyOf(req, max)
    if (body && typeof body === 'object') return body
  } catch { /* answered below */ }
  json(400, { error: 'bad request' }, { connection: 'close' })
}

/** POST /api/roles `{ revision, roles: { role: spec } }`. A program of the same user could send it too, but it can write config.json itself, and a model is no approval. */
function saveRolesRequest(body, json) {
  try { return json(200, { backup: saveRoles(body.roles, body.revision) }) } catch (e) {
    const status = { STALE: 409, INVALID: 400 }[e.code] ?? 500
    return json(status, { error: status === 500 ? 'could not be saved' : e.message }) // no paths or details leave
  }
}

/** Does the request carry the worker's secret? `secret`: the string, or a promise of it (`ardhan ui` reads it from stdin as it starts). */
async function fromWorker(req, secret) {
  const given = req.headers['x-ardhan-secret']
  if (!given || !secret) return false
  const want = await Promise.race([secret, new Promise((resolve) => setTimeout(resolve, 5000).unref())]) // a board that got no line must still answer
  const hash = (s) => createHash('sha256').update(s).digest() // equal lengths for timingSafeEqual
  return Boolean(want) && timingSafeEqual(hash(given), hash(want))
}

/**
 * POST /api/decide `{ run, action, sha, text? }`: the user's click in the Orca page. It is carried out only while the run still offers
 * exactly that decision (board.js decisionOf), one at a time per run across every board of this store; `ardhan approve|ship|...`
 * then check it once more.
 */
async function decideRequest(body, { store, act }, json) {
  const text = body.text ?? ''
  if (typeof text !== 'string' || text.includes('\0')) return json(400, { error: 'bad request' })
  const id = store.get(String(body.run))?.id
  if (!id) return json(409, { error: CHANGED })
  // the run is read only once the claim is ours: a second board must not act on what the first one is changing
  // shortcut: a board killed mid-decision frees the claim while its command may still run
  let claim
  try { claim = takeLock(`${id}.decide`) } catch (e) {
    if (e.code) throw e // a real fs error, not another click
    return json(409, { error: 'Another click on this run is being carried out, so nothing was done.' })
  }
  try {
    const r = store.get(id)
    const now = decisionOf(r, Boolean(r) && engineGone(r), READERS)
    if (!now || now.action !== body.action || now.sha !== body.sha) return json(409, { error: CHANGED })
    if (text.length > MAX_TEXT) return json(400, { error: `The text has ${text.length} characters; the limit is ${MAX_TEXT}. Nothing was done.` })
    if (!text.trim() && (now.action === 'answer' || now.note)) return json(400, { error: now.note ? 'A note is needed: this run asked a question. Nothing was done.' : 'Write your answers first. Nothing was done.' })
    const { ok, text: said } = await act({ action: now.action, run: now.run, sha: now.sha, ...(text.trim() && { text }) })
    return json(ok ? 200 : 409, ok ? { text: said } : { error: said })
  } finally { releaseLock(claim) }
}

/** POST /api/stop `{ run, action: 'pause'|'cancel' }`. No secret: it only ends work, its worktree is kept, and any program of the user can run `ardhan stop`. */
async function stopRequest(body, { store, act }, json) {
  const run = typeof body.run === 'string' && store.get(body.run)?.id
  if (!run || !['pause', 'cancel'].includes(body.action)) return json(400, { error: 'bad request' })
  const { ok, text } = await act({ action: body.action, run })
  return json(ok ? 200 : 409, ok ? { text } : { error: text })
}

/**
 * @param {{ store: import('./store.js').Store, port?: number, settle?: () => Promise<unknown>, usage?: (provider: string) => Promise<object|undefined>, act?: (decision: { action: string, run: string, sha?: string, text?: string }) => Promise<{ ok: boolean, text: string }>, secret?: string|Promise<string|undefined> }} o  port 0 picks a free one;
 *   `usage` (host.js quotaUsage) gives a plan's quota for the settings; without it the last reading of 15 minutes counts;
 *   `act` carries out a decision the user clicked, or a stop; without it the page cannot decide or stop;
 *   `secret` is what /api/decide asks for; without it every decision is refused;
 *   `settle` (the engine's settleWaitingRuns) starts on /api/board, fire and forget: one at a time per server, a rejection is
 *   ignored, and the response never waits for it (the next poll shows what it settled)
 * @returns {Promise<import('node:http').Server>} listening; rejects with the listen error (EADDRINUSE when taken)
 */
export function startUi({ store, port = 7311, settle, usage = async (provider) => readQuota(provider), act, secret }) {
  const page = readFileSync(PAGE) // once, like this code: after an update the old server must not serve a new page with old data
  let inFlight = false
  // The response is already written when this runs, and the settle starts on a later turn of the event loop: the real one scans
  // the records and takes file locks before its first await, and none of that may delay a poll.
  const settleOnce = () => {
    if (!settle || inFlight) return
    inFlight = true // at once, so a request in the same turn does not schedule a second one
    setImmediate(() => {
      // a settle that throws at once or rejects is dropped: the board is read-only and the next poll tries again
      new Promise((resolve) => resolve(settle())).catch(() => {}).finally(() => { inFlight = false })
    })
  }
  const server = createServer((req, res) => {
    const send = (code, type, body, extra = {}) => { res.writeHead(code, { ...HEADERS, 'content-type': type, ...extra }); res.end(body) }
    const text = (code, body, extra) => send(code, 'text/plain; charset=utf-8', body, extra)
    const json = (code, value, extra) => send(code, 'application/json; charset=utf-8', JSON.stringify(value), extra)
    const { port: bound } = server.address()
    if (req.headers.host !== `127.0.0.1:${bound}` && req.headers.host !== `localhost:${bound}`) return text(403, 'Forbidden host\n')
    if (req.method === 'POST' && (req.url === '/api/roles' || (act && (req.url === '/api/stop' || req.url === '/api/decide')))) {
      const post = async () => {
        const decide = req.url === '/api/decide'
        if (decide && !(await fromWorker(req, secret))) return json(403, { error: 'only the Ardhan page in Orca can send a decision' }, { connection: 'close' })
        const body = await ownBody(req, json, decide ? MAX_DECISION : MAX_BODY)
        if (!body) return
        if (decide) return decideRequest(body, { store, act }, json)
        return req.url === '/api/roles' ? saveRolesRequest(body, json) : stopRequest(body, { store, act }, json)
      }
      return void post().catch(() => json(500, { error: 'Something went wrong in Ardhan. Check the run before you try again.' }))
    }
    if (req.method !== 'GET') return text(405, 'Method not allowed\n', { allow: 'GET' })
    // /proof/ is read from the raw target: a URL parser first turns `deep/%2e%2e/shot.png` into `shot.png`, so a dot segment, plain
    // or escaped, would reach a file the request never named. The segments are decoded one by one and proofFile refuses `.` and `..`.
    const raw = req.url.split(/[?#]/)[0]
    if (raw.startsWith('/proof/')) {
      try { // a bad %-escape, a missing or unreadable file: all just 404
        const [id, ...segments] = raw.slice('/proof/'.length).split('/').map(decodeURIComponent)
        const file = proofFile(id, segments)
        if (file) {
          const ext = extname(file).toLowerCase()
          const isPage = ext === '.html'
          if (RECORDINGS[ext]) return sendVideo(req, file, (code, extra) => { res.writeHead(code, { ...HEADERS, 'content-type': TYPES[ext], ...extra }); return res })
          return send(200, TYPES[ext], readFileSync(file), isPage ? { 'content-security-policy': PROOF_PAGE_CSP } : {})
        }
      } catch { /* 404 below */ }
      return text(404, 'Not found\n')
    }
    let path
    try { path = new URL(req.url, 'http://x').pathname } catch { return text(400, 'Bad request\n') } // e.g. `//[`
    try {
      if (path === '/' || path === '/office') return send(200, 'text/html; charset=utf-8', page) // /office: where the page was first
      if (ART.has(path)) return send(200, 'image/png', readFileSync(ART.get(path)))
      if (path === '/api/settings') return void settingsView(store, usage).then((s) => json(200, s), () => json(500, { error: 'settings unavailable' })) // no paths or details leave
      if (path === '/api/board') {
        const body = JSON.stringify(board(store, { readers: READERS }))
        send(200, 'application/json; charset=utf-8', body)
        return settleOnce() // after the response
      }
    } catch {
      return json(500, { error: 'board unavailable' }) // no paths or details leave
    }
    return text(404, 'Not found\n')
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server) })
  })
}
