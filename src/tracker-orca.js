// Read a Trello card, a Jira issue or a Plane work item through the Orca browser, which holds the user's own login.
// Read-only: there is no write path. A script run with `orca eval` has no use of the site's login on its own, so each
// read opens the ticket's own page in a new tab, waits for it, reads, and always closes the tab:
//   Trello / Jira: one fixed same-origin API `fetch` in the tab; when that is not a 200, the page text instead.
//   Plane: the page text (`document.title` and the main region's text), no API.
// Every orca call is a fixed argv built here. The only variables are a URL that parseRef or the checks below validated
// (an argv element, never inside an expression) and the page id Orca returned. Page text is untrusted ticket data.
// `run` is the runner (`this.d.run` in the engine, a fake in tests). Every function returns the ticket or { error }
// with a one-line hint, and never throws.

const SHORT_LINK = /^[A-Za-z0-9]{8}$/
const SITE = /^[A-Za-z0-9-]+$/
const JIRA_KEY = /^[A-Z][A-Z0-9]+-\d+$/
const PAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const COMMENTS_MAX = 20
const TEXT_MAX = 30_000
const LOAD_MS = 15_000

/**
 * The Orca CLI executable, resolved the way Orca documents it: `ORCA_CLI_COMMAND` (Orca exports it for managed
 * sessions), else `orca-dev` in a dev checkout (`ORCA_DEV_REPO_ROOT`), else `orca-ide` on Linux (bare `orca` there is
 * the GNOME screen reader and would start speech), else `orca`.
 */
export const orcaCli = (env = process.env, platform = process.platform) =>
  env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : platform === 'linux' ? 'orca-ide' : 'orca')

/** The fixed GET: the page fetches `url` with the user's cookies; a non-2xx answer comes back as { __httpStatus }. */
const expression = (url) => `fetch(${JSON.stringify(url)}, { credentials: 'include' }).then((r) => r.ok ? r.json() : { __httpStatus: r.status })`

/** The fixed page read: one string, `[title, text]` as JSON, the text cut to TEXT_MAX characters. */
const PAGE_EXPRESSION = `JSON.stringify([document.title, (document.querySelector('main') || document.body).innerText.slice(0, ${TEXT_MAX})])`

const oneLine = (s) => String(s ?? '').split('\n')[0].trim().slice(0, 200)

/**
 * One orca call. `json` calls (`--json` in the argv) must answer { ok: true, result }. → { out } or { error }.
 * @param {string} fix what the user does when it fails
 */
async function step(run, { name, cwd, fix }, argv, json = true) {
  let r
  try {
    r = await run([orcaCli(), ...argv], { timeoutMs: 60_000, ...(cwd && { cwd }) })
  } catch (e) {
    return { error: `${name}: could not run orca: ${oneLine(e?.message)}. Start Orca.` }
  }
  let out
  if (r.code === 127) return { error: `${name}: Orca is not installed on this device. Install Orca and log in there, or paste the ticket text into \`ardhan run\`.` } // both runners answer 127 when the program cannot start
  if (json) { try { out = JSON.parse(r.stdout) } catch { /* answered below */ } }
  if (json ? !out : r.code !== 0) return { error: `${name}: Orca did not answer (${oneLine(r.stderr) || `exit ${r.code}`}). Start Orca and try again.` }
  if (json && !out.ok) return { error: `${name}: ${oneLine(out.error?.message) || 'orca failed'}. ${fix}` }
  return { out }
}

/** Evaluate `expr` in the tab and parse the string it returns. → { value } or { error }. */
async function evaluate(run, ctx, page, expr) {
  const r = await step(run, ctx, ['eval', '--page', page, '--json', '--expression', expr])
  if (r.error) return r
  let value = r.out.result?.result
  if (typeof value === 'string') { try { value = JSON.parse(value) } catch { return { error: `${ctx.name}: unreadable answer. ${ctx.fix}` } } }
  return { value }
}

/**
 * Open `url` in a new tab, wait for it, run `use(page)` and always close the tab, also after a failure.
 * @returns whatever `use` returns, or { error }
 */
async function inTab(run, ctx, url, use) {
  const made = await step(run, { ...ctx, fix: 'Start Orca and try again.' }, ['tab', 'create', '--url', url, '--json'])
  if (made.error) return made
  const page = made.out.result?.browserPageId
  if (typeof page !== 'string' || !PAGE_ID.test(page)) return { error: `${ctx.name}: Orca did not open a tab. Start Orca and try again.` }
  try {
    const waited = await step(run, ctx, ['wait', '--page', page, '--timeout', String(LOAD_MS)], false)
    return waited.error ? waited : await use(page)
  } finally {
    await step(run, ctx, ['tab', 'close', '--page', page], false) // never throws; a tab that will not close is not worth a failed read
  }
}

/** What the page shows: { title, text } or { error }. */
async function readPage(run, ctx, page) {
  const r = await evaluate(run, ctx, page, PAGE_EXPRESSION)
  if (r.error) return r
  if (!Array.isArray(r.value) || r.value.length !== 2) return { error: `${ctx.name}: unreadable answer. ${ctx.fix}` }
  return { title: String(r.value[0] ?? '').trim(), text: String(r.value[1] ?? '').slice(0, TEXT_MAX) }
}

/**
 * The fixed GET in the ticket's own tab. Resolves to { json } when the API answers 200, else the page's text
 * { page: { title, text }, error } (`error` says why the API failed), else { error }.
 * @param {string} name "Trello" or "Jira"
 * @param {string} host the site the user must be logged in to
 */
async function get(run, { name, host, pageUrl, apiUrl, cwd }) {
  const fix = `log in to ${name} in the Orca browser (open ${host} there)`
  const ctx = { name, cwd, fix }
  return inTab(run, ctx, pageUrl, async (page) => {
    const r = await evaluate(run, ctx, page, expression(apiUrl))
    let error = r.error
    if (!error) {
      const status = r.value?.__httpStatus
      if (status === 401 || status === 403) error = `${name}: HTTP ${status}. ${fix}`
      else if (status === 404) error = `${name}: not found (HTTP 404). Check the link, or ${fix}`
      else if (status) error = `${name}: HTTP ${status}. Try again later.`
      else if (!r.value || typeof r.value !== 'object') error = `${name}: unreadable answer. ${fix}`
      else return { json: r.value }
    } else if (/could not run orca|Orca did not answer/.test(error)) return { error } // Orca is gone: no use asking again
    // a fetch that fails outright (not a 200) falls back to what the page shows
    const p = await readPage(run, ctx, page)
    return p.error ? { error } : { page: p, error }
  })
}

// A page that shows no title, a 404 or a login page is not a ticket. A login page's title is only "Log in" (with
// "to continue", "with Atlassian account" or the site name); a ticket that merely says "login" ("Fix login flow") is one.
// shortcut: a login page with another title reads as a ticket; upgrade when a site shows one.
const ticketPage = (p) => p.title !== '' && !/^(404\b|(log ?in|sign ?in)\s*($|to continue|with atlassian|[|–-]\s*(trello|atlassian|jira)\b))/i.test(p.title)

// ---------------------------------------------------------------- Plane

const PLANE_KEY = /^\[?([A-Z][A-Z0-9]*-\d+)\]?\s*[-:–|]?\s*(.*)$/s

/**
 * @param {{ url: string, ref?: string }} p `url` comes from parseRef (a Plane host, workspace and ids it validated)
 * @returns {Promise<object>} the ticket, or { error }
 */
export async function readPlane({ url, ref }, { run, cwd }) {
  const fix = 'open Plane in the Orca browser and log in'
  const ctx = { name: 'Plane', cwd, fix }
  const p = await inTab(run, ctx, url, (page) => readPage(run, ctx, page))
  if (p.error) return { error: p.error }
  const m = PLANE_KEY.exec(p.title)
  if (!m || p.title === '404') return { error: `Plane: the page is not a ticket (title ${JSON.stringify(p.title.slice(0, 60))}). ${fix}` }
  return { kind: 'plane', ref: ref ?? url, url, number: null, key: m[1], title: m[2].trim(), body: p.text, labels: [], comments: [], state: null }
}

// ---------------------------------------------------------------- Trello

/**
 * @param {{ shortLink: string, ref?: string }} p `shortLink` is checked here again: it is the only variable in the URL
 * @returns {Promise<object>} the ticket, or { error }
 */
export async function readTrello({ shortLink, ref }, { run, cwd }) {
  if (!SHORT_LINK.test(String(shortLink))) return { error: 'Trello: bad card short link (8 letters or digits)' }
  const link = `https://trello.com/c/${shortLink}`
  const apiUrl = `https://trello.com/1/cards/${shortLink}?fields=name,desc,url,labels&actions=commentCard&actions_limit=${COMMENTS_MAX}`
  const { json: c, page, error } = await get(run, { name: 'Trello', host: 'trello.com', pageUrl: link, apiUrl, cwd })
  if (page && ticketPage(page)) return { kind: 'trello', ref: ref ?? link, url: link, title: page.title, body: page.text, labels: [], comments: [], state: '' }
  if (error) return { error }
  return {
    kind: 'trello',
    ref: ref ?? c.url ?? link,
    url: c.url ?? link,
    title: String(c.name ?? ''),
    body: String(c.desc ?? ''),
    labels: (c.labels ?? []).map((l) => l.name || l.color).filter(Boolean),
    // Trello answers newest first; the brief reads oldest first.
    comments: (c.actions ?? []).filter((a) => a.type === 'commentCard').slice(0, COMMENTS_MAX).reverse().map((a) => ({
      author: a.memberCreator?.fullName || a.memberCreator?.username || '',
      at: a.date ?? '',
      text: String(a.data?.text ?? ''),
    })),
    state: '', // shortcut: a card has no state we read (closed is not asked for); upgrade when a flow needs it
  }
}

// ---------------------------------------------------------------- Jira

const BLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'blockquote', 'listItem', 'panel', 'rule', 'tableRow', 'mediaSingle'])

/** Atlassian Document Format (a node tree) to plain text; a plain string passes through. */
export function adfText(node) {
  const walk = (n) => {
    if (typeof n === 'string') return n
    if (!n || typeof n !== 'object') return ''
    if (n.type === 'text') return n.text ?? ''
    if (n.type === 'hardBreak') return '\n'
    if (n.type === 'mention') return n.attrs?.text ?? ''
    if (n.type === 'emoji') return n.attrs?.text ?? n.attrs?.shortName ?? ''
    if (n.type === 'inlineCard') return n.attrs?.url ?? ''
    const inner = (n.content ?? []).map(walk).join('')
    if (n.type === 'listItem') return `- ${inner.trim()}\n`
    if (n.type === 'tableCell' || n.type === 'tableHeader') return `${inner.trim()}\t`
    return BLOCKS.has(n.type) ? `${inner}\n` : inner
  }
  return walk(node).replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * @param {{ site: string, key: string, ref?: string }} p `site` and `key` are checked here again: they are the only
 * variables in the URL
 * @returns {Promise<object>} the ticket, or { error }
 */
export async function readJira({ site, key, ref }, { run, cwd }) {
  if (!SITE.test(String(site)) || !JIRA_KEY.test(String(key))) return { error: 'Jira: bad site or issue key (like KEY-12)' }
  const host = `${site}.atlassian.net`
  const link = `https://${host}/browse/${key}`
  const apiUrl = `https://${host}/rest/api/3/issue/${key}?fields=summary,description,labels,status,comment`
  const { json: i, page, error } = await get(run, { name: 'Jira', host, pageUrl: link, apiUrl, cwd })
  if (page && ticketPage(page)) return { kind: 'jira', ref: ref ?? link, url: link, title: page.title, body: page.text, labels: [], comments: [], state: '' }
  if (error) return { error }
  const f = i.fields ?? {}
  return {
    kind: 'jira',
    ref: ref ?? link,
    url: link,
    title: String(f.summary ?? ''),
    body: adfText(f.description),
    labels: (f.labels ?? []).map(String),
    comments: (f.comment?.comments ?? []).slice(-COMMENTS_MAX).map((c) => ({
      author: c.author?.displayName ?? '',
      at: c.created ?? '',
      text: adfText(c.body),
    })),
    state: String(f.status?.name ?? ''),
  }
}
