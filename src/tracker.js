// Tickets on the tracker: parse a reference, read the ticket, move it through the project's states, comment and
// assign. Every call is one of a fixed list of `glab api` / `gh api` argv built here (no generic pass-through);
// ticket text is data and never reaches an argv except as a `-f` field value. Functions take the runner (`this.d.run`
// in the engine, a fake in tests), return plain objects and never throw: a tracker that is down must not fail a run.
import { forgeOf } from './forge.js'
import { readTrello, readJira, readPlane } from './tracker-orca.js'

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/
const SEG_RE = /^[A-Za-z0-9._-]+$/
const SHORTLINK_RE = /^[A-Za-z0-9]{8}$/
const KEY_RE = /^[A-Z][A-Z0-9]+-\d+$/
const SITE_RE = /^[A-Za-z0-9-]+$/
const USER_RE = /^[A-Za-z0-9._-]+$/
const PLANE_PATH_RE = /^\/([A-Za-z0-9._-]+)\/projects\/([0-9a-f-]{36})\/(issues|work-items)\/([0-9a-f-]{36})\/?$/i
const FORMS = 'a number (#12), a GitLab issue URL (https://<host>/<group>/<name>/-/issues/12), a GitHub issue URL (https://github.com/<owner>/<repo>/issues/12), a Trello card URL (https://trello.com/c/<id>), a Jira issue URL (https://<site>.atlassian.net/browse/<KEY-12>) or a Plane work item URL (https://<host>/<workspace>/projects/<id>/issues/<id>)'
const NOTE_MAX = 20

/** `group/name` (two or more safe segments, none of them `.` or `..`) or null. */
const projectOk = (p) => {
  const segs = typeof p === 'string' ? p.split('/') : []
  return segs.length >= 2 && segs.every((s) => SEG_RE.test(s) && s !== '.' && s !== '..') ? segs.join('/') : null
}

/** `{ host, project }` of an origin URL (https, ssh:// or scp-like `git@host:group/name.git`), or null. */
function remoteParts(remote) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/i.exec(String(remote ?? '').trim())
  const project = m && projectOk(m[2])
  return project && HOST_RE.test(m[1]) ? { host: m[1].toLowerCase(), project } : null
}

const fail = (error) => ({ error })

/** Does this one word look like a ticket reference (a number, `#12`, a link, a ticket key)? It may still fail to resolve: readTicket then says why. */
export const looksLikeRef = (text) => !/\s/.test(text) && (/^(?:https?:\/\/|#)/.test(text) || /^\d{1,9}$/.test(text) || KEY_RE.test(text))

function parseNumber(ref, { remote, tracker }) {
  const number = Number(/^#?(\d{1,9})$/.exec(ref)?.[1])
  if (!number) return null
  const kind = tracker?.kind ?? forgeOf(remote)
  if (kind !== 'gitlab' && kind !== 'github') return fail(`no tracker for ${ref}: set "tracker" in the project settings or give the ticket URL. Accepted: ${FORMS}`)
  const origin = tracker?.kind || forgeOf(remote) === kind ? remoteParts(remote) : null // an explicit kind trusts the origin host
  const project = tracker?.project === undefined ? origin?.project : projectOk(tracker.project)
  if (!project) return fail(`no project for ${ref}: set tracker.project (group/name) in the project settings or give the ticket URL`)
  const host = kind === 'gitlab' ? origin?.host ?? 'gitlab.com' : 'github.com'
  return issue(kind, host, project, number)
}

function issue(kind, host, project, number) {
  if (kind === 'github' && project.split('/').length !== 2) return fail(`GitHub project must be <owner>/<repo>, got ${project}`)
  const url = kind === 'gitlab' ? `https://${host}/${project}/-/issues/${number}` : `https://${host}/${project}/issues/${number}`
  return { kind, ref: `#${number}`, url, host, project, number }
}

/**
 * Read a ticket reference: `#12` / `12` (the project's tracker, project from `tracker.project` or the origin), or an
 * issue / card URL. Returns { kind, ref, url, ... } (gitlab/github add host, project, number; trello shortLink; jira
 * site, key; plane host) or { error }. A Plane URL is accepted only on the hosts in `tracker.hosts`.
 * Every value is validated here, before it is used in a command or a URL.
 */
export function parseRef(ref, { remote, tracker } = {}) {
  const text = String(ref ?? '').trim()
  const byNumber = parseNumber(text, { remote, tracker })
  if (byNumber) return byNumber
  if (KEY_RE.test(text)) return fail(`${text} needs the full Plane link: this Plane version has no browse-by-key URL. Open the ticket in Plane and give its address. Accepted: ${FORMS}`)
  let u
  try { u = new URL(text) } catch { return fail(`not a ticket reference: ${JSON.stringify(text.slice(0, 80))}. Accepted: ${FORMS}`) }
  const host = u.hostname.toLowerCase()
  let m
  if (u.protocol === 'https:' && host === 'github.com' && (m = /^\/([^/]+\/[^/]+)\/issues\/(\d{1,9})\/?$/.exec(u.pathname)) && projectOk(m[1])) {
    return issue('github', host, m[1], Number(m[2]))
  }
  if (u.protocol === 'https:' && HOST_RE.test(host) && (m = /^\/(.+)\/-\/issues\/(\d{1,9})\/?$/.exec(u.pathname)) && projectOk(m[1])) {
    return issue('gitlab', host, m[1], Number(m[2]))
  }
  if (u.protocol === 'https:' && host === 'trello.com' && (m = /^\/c\/([^/]+)(?:\/|$)/.exec(u.pathname)) && SHORTLINK_RE.test(m[1])) {
    return { kind: 'trello', ref: m[1], url: `https://trello.com/c/${m[1]}`, shortLink: m[1] }
  }
  if (u.protocol === 'https:' && host.endsWith('.atlassian.net') && (m = /^\/browse\/([^/]+)\/?$/.exec(u.pathname))
    && KEY_RE.test(m[1]) && SITE_RE.test(host.slice(0, -'.atlassian.net'.length))) {
    const site = host.slice(0, -'.atlassian.net'.length)
    return { kind: 'jira', ref: m[1], url: `https://${host}/browse/${m[1]}`, site, key: m[1] }
  }
  if (u.protocol === 'https:' && !u.port && HOST_RE.test(host) && (m = PLANE_PATH_RE.exec(u.pathname))) {
    const planeHosts = (Array.isArray(tracker?.hosts) ? tracker.hosts : []).map((h) => String(h).toLowerCase())
    if (!planeHosts.includes(host)) return fail(`Plane host ${host} is not trusted yet: add "${host}" to tracker.hosts in the project settings (~/.ardhan/projects/<repo folder>.json). Accepted: ${FORMS}`)
    const url = `https://${host}/${m[1]}/projects/${m[2].toLowerCase()}/${m[3].toLowerCase()}/${m[4].toLowerCase()}`
    return { kind: 'plane', ref: url, url, host }
  }
  return fail(`not a supported ticket reference: ${JSON.stringify(text.slice(0, 80))}. Accepted: ${FORMS}`)
}

// ---------------------------------------------------------------- the calls

const oneLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? ''

/** A one-line hint for a failed call (never a stack trace). */
function hint(tool, text, code) {
  if (code === 127 || /could not start|ENOENT/i.test(text)) return `${tool} is not installed or not on PATH`
  if (/\b40[13]\b|not logged|log in|authenticat|token/i.test(text)) return `${tool} is not logged in or has no access: run \`${tool} auth login\``
  if (/\b404\b|not found/i.test(text)) return 'ticket not found, or no access: check the number and project'
  return `${tool} failed: ${oneLine(text) || `exit ${code}`}`
}

/** One tracker call: { ok: true, text } or { ok: false, error, text }. */
async function call(run, tool, argv, { cwd, stdin } = {}) {
  try {
    const r = await run(argv, { ...(cwd && { cwd }), timeoutMs: 60_000, ...(stdin !== undefined && { stdin }) })
    const text = `${r.stderr ?? ''}\n${r.stdout ?? ''}`
    if (r.code === 0) return { ok: true, text: r.stdout ?? '' }
    return { ok: false, text, error: hint(tool, text, r.code) }
  } catch (e) {
    return { ok: false, text: '', error: `${tool} failed: ${oneLine(e?.message ?? e)}` }
  }
}

async function getJson(run, tool, argv, opts) {
  const r = await call(run, tool, argv, opts)
  if (!r.ok) return r
  try { return { ok: true, json: JSON.parse(r.text) } } catch { return { ok: false, error: `${tool} gave a reply that is not JSON` } }
}

const enc = encodeURIComponent
const label = (l) => String(typeof l === 'string' ? l : l?.name ?? '')

/** Where the ticket lives: the same checks as parseRef, from the ticket's own url. Null for trello, jira or a bad url. */
function locate(ticket) {
  if (ticket?.kind !== 'gitlab' && ticket?.kind !== 'github') return null
  const p = parseRef(ticket.url, { remote: ticket.url })
  return p.kind === ticket.kind ? p : null
}

/** The api path under the issue and the argv builder, per kind. */
function api(t) {
  if (t.kind === 'gitlab') {
    // always the ticket's own host: without it glab uses the checkout's host, and a gitlab.com ticket would go to a self-hosted one
    const base = `projects/${enc(t.project)}/issues/${t.number}`
    return { base, tool: 'glab', argv: (...a) => ['glab', 'api', ...a, '--hostname', t.host] }
  }
  return { base: `repos/${t.project}/issues/${t.number}`, tool: 'gh', argv: (...a) => ['gh', 'api', ...a] }
}

const gitlabNote = (n) => ({ author: n.author?.username ?? n.author?.name ?? '', at: n.created_at ?? '', text: n.body ?? '' })
const githubNote = (c) => ({ author: c.user?.login ?? '', at: c.created_at ?? '', text: c.body ?? '' })

const PAGE = 100
const MAX_PAGES = 100

/**
 * The newest NOTE_MAX notes (GitLab, system notes dropped) or comments (GitHub), oldest first: follows the pages of
 * the fixed endpoint (`&page=N` is the only variable) and keeps a rolling window. → { comments } or { error }.
 */
async function lastComments(run, a, gl, cwd) {
  const path = gl ? `${a.base}/notes?sort=asc&per_page=${PAGE}` : `${a.base}/comments?per_page=${PAGE}`
  let comments = []
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) return { error: `${a.tool}: the ticket has more than ${MAX_PAGES * PAGE} comments; not read` }
    const r = await getJson(run, a.tool, a.argv(page > 1 ? `${path}&page=${page}` : path), { cwd })
    if (!r.ok) return { error: r.error }
    const list = Array.isArray(r.json) ? r.json : []
    comments = [...comments, ...(gl ? list.filter((n) => !n.system).map(gitlabNote) : list.map(githubNote))].slice(-NOTE_MAX)
    if (list.length < PAGE) return { comments }
  }
}

/**
 * Read a ticket: { kind, ref, url, number, host, project, title, body, labels, comments: [{ author, at, text }] (last 20),
 * state, milestone } or { error } with a one-line hint. Pass `remote` and `tracker` for a bare number. Trello, Jira and
 * Plane are read through the Orca browser by src/tracker-orca.js (read-only; no milestone).
 */
export async function readTicket(ref, { run, remote, tracker, cwd } = {}) {
  const t = parseRef(ref, { remote, tracker })
  if (t.error) return t
  if (t.kind === 'trello') return readTrello(t, { run, cwd })
  if (t.kind === 'jira') return readJira(t, { run, cwd })
  if (t.kind === 'plane') return readPlane(t, { run, cwd })
  const a = api(t)
  const gl = t.kind === 'gitlab'
  const head = await getJson(run, a.tool, a.argv(a.base), { cwd })
  if (!head.ok) return { error: head.error }
  if (!gl && head.json?.pull_request) return { error: `#${t.number} is a pull request, not an issue` } // the issues API also returns PRs
  const notes = await lastComments(run, a, gl, cwd)
  if (notes.error) return notes
  const i = head.json ?? {}
  return {
    kind: t.kind, ref: t.ref, url: i.web_url ?? i.html_url ?? t.url, number: t.number, host: t.host, project: t.project,
    title: String(i.title ?? ''), body: String(i.description ?? i.body ?? ''),
    labels: (i.labels ?? []).map(label).filter(Boolean),
    comments: notes.comments,
    state: gl ? (i.state === 'opened' ? 'open' : String(i.state ?? '')) : String(i.state ?? ''),
    milestone: i.milestone?.title ? String(i.milestone.title) : null,
  }
}

// ---------------------------------------------------------------- writes (GitLab and GitHub only)

const READ_ONLY = { ok: true, skipped: 'read-only' }
const done = (r) => (r.ok ? { ok: true } : { ok: false, error: r.error })

/** Run a write for a located ticket; trello, jira and plane are skipped, a bad ticket is an error. */
async function write(ticket, fn) {
  if (ticket?.kind === 'trello' || ticket?.kind === 'jira' || ticket?.kind === 'plane') return READ_ONLY
  try {
    const t = locate(ticket)
    return t ? await fn(t, api(t)) : { ok: false, error: 'ticket has no usable url' }
  } catch (e) {
    return { ok: false, error: oneLine(e?.message ?? e) }
  }
}

/**
 * Put the ticket in the state `toState`: remove the other configured state labels, add this one. The label names come
 * only from `config.tracker.states`; a state with no label is skipped.
 */
export function moveTicket(ticket, toState, { config, run, cwd } = {}) {
  const states = config?.tracker?.states ?? {}
  const to = states[toState]
  if (typeof to !== 'string' || !to) return write(ticket, async () => ({ ok: true, skipped: `no label for state ${toState}` }))
  const others = [...new Set(Object.values(states).filter((l) => typeof l === 'string' && l && l !== to))]
  return write(ticket, async (t, a) => {
    if (t.kind === 'gitlab') {
      const r = await call(run, a.tool, a.argv('-X', 'PUT', a.base, '-f', `add_labels=${to}`, ...(others.length ? ['-f', `remove_labels=${others.join(',')}`] : [])), { cwd })
      return done(r)
    }
    const added = await call(run, a.tool, a.argv('-X', 'POST', `${a.base}/labels`, '-f', `labels[]=${to}`), { cwd })
    if (!added.ok) return done(added)
    for (const name of others) {
      const r = await call(run, a.tool, a.argv('-X', 'DELETE', `${a.base}/labels/${enc(name)}`), { cwd })
      if (!r.ok && !/\b404\b|not found/i.test(r.text)) return done(r) // a label the issue does not have is already gone
    }
    return { ok: true }
  })
}

/** Post a note (GitLab) or comment (GitHub) with `text`. */
export const commentTicket = (ticket, text, { run, cwd } = {}) => write(ticket, async (t, a) =>
  done(await call(run, a.tool, a.argv('-X', 'POST', `${a.base}/${t.kind === 'gitlab' ? 'notes' : 'comments'}`, '-f', `body=${text}`), { cwd })))

/** Assign the ticket to `user` (a login, from `tracker.assignee`); no user is a no-op. GitLab needs the numeric id first. */
export const assignTicket = (ticket, user, { run, cwd } = {}) => write(ticket, async (t, a) => {
  if (!user) return { ok: true, skipped: 'no assignee' }
  if (!USER_RE.test(user)) return { ok: false, error: `bad assignee: ${JSON.stringify(String(user).slice(0, 40))}` }
  if (t.kind === 'github') return done(await call(run, a.tool, a.argv('-X', 'POST', `${a.base}/assignees`, '-f', `assignees[]=${user}`), { cwd }))
  const found = await getJson(run, a.tool, a.argv(`users?username=${enc(user)}`), { cwd })
  if (!found.ok) return done(found)
  const id = Array.isArray(found.json) ? found.json[0]?.id : undefined
  if (!Number.isInteger(id)) return { ok: false, error: `GitLab user ${user} not found` }
  return done(await call(run, a.tool, a.argv('-X', 'PUT', a.base, '-f', `assignee_ids=${id}`), { cwd }))
})
