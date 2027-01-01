// `ardhan proof-report`: a JSON manifest of real-test evidence becomes one offline page per run (index.html), a short MP4 and
// GIF per flow, and mr-section.md for the MR description. Nothing here touches the network: the agent uploads the files
// mr-section.md names, after the user's yes.
//
// Manifest: { flows: [{ name, recording?, steps?: [{ image, caption }] or, on a flow with a recording, [{ at, caption, image? }] (`at`: seconds
//             into the recording), cases: [{ criterion, surface, input, expected, actual,
//             status: pass|fail|not-run, reason?, mr?: boolean, media?: [{ path, caption }] }] }] }
// A case's media item may be a video (RECORDINGS): a clip of what proves the case, at most CLIP_SECONDS; a longer one is cut, with a note.
// Several cases may name one file: it is encoded once and shown once, and the other cases name the case that shows it.
// A flow `recording` is the older shape (one video for the whole flow): it still renders, uncut.
// Every media path is checked to stay inside the proof folder before anything is written; every string is HTML-escaped.
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ardhanHome, atomicWrite } from './store.js'
import { CLIP_SECONDS } from './proof-film.cjs'

const STATUSES = ['pass', 'fail', 'not-run']
export const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const STEP_SECONDS = 2
/** A case video's longest length in seconds (owned by proof-film.cjs, which films them): past this it is cut, with a note. */
export { CLIP_SECONDS }
// A recording's container, forced as ffmpeg's input format: ffmpeg then never probes it as a playlist or a concat list that names more inputs.
export const RECORDINGS = { '.webm': 'matroska,webm', '.mkv': 'matroska,webm', '.mp4': 'mov,mp4,m4a,3gp,3g2,mj2', '.mov': 'mov,mp4,m4a,3gp,3g2,mj2' }
const REDACTED = '<REDACTED>'

/** `<ardhanHome()>/proof/<run id>`: where a run's evidence, report and videos live. */
export function proofDir(id) {
  if (!/^\w[\w.-]*$/.test(String(id))) throw new Error(`bad run id ${JSON.stringify(id)}`)
  return resolve(ardhanHome(), 'proof', String(id))
}

// ---------------------------------------------------------------- the check

// shortcut: pattern-based; a custom secret format slips through and a harmless field named `token` is refused (the message says how to redact).
const SECRET_KEY = /password|passwd|secret|token|api[_-]?key/i
// A value that is prose or a status code (`token: missing`, `password=invalid`, `token: 401`) is refused-auth wording, not a secret.
// shortcut: the word must end at a space or punctuation; one joined to more token characters (`no-way-123`, `no.way.123`, `401-abc123`) is a value, so `password: not-set` is refused too.
const WORD_END = '(?![\\w-]|[.~+/=]\\w)'
const PROSE = `(?:missing|invalid|wrong|expired|required|empty|absent|rejected|incorrect|revoked|used|unknown|failed|bad|not|no|none|null|undefined|the|a|an|is|was|must|should|shown|sent|refused|denied)${WORD_END}|\\d{3}${WORD_END}`
// shortcut: letters-only words, or a letters-only first word then another word (`password: too short`), count as a sentence; a spaced passphrase slips through.
const SENTENCE_START = "[A-Za-z']+[\"']?\\s+[A-Za-z]"
// A plain number, `1,828,632`, `1.8M`: what `tokens: N new (out N), N cached` (ardhan status) and `max_tokens: 8192` hold.
// shortcut: a key ending in plural `tokens` with a plain-number value is a count, so a digits-only credential under such a key passes; singular `token`, `secret` and `password` with numbers are still refused.
// The whole number is taken at once (no backtracking to a shorter one) and must end at a delimiter: `123456M=` and `12,34.5==` are values, not counts.
const COUNT = `(?=(?<count>\\d[\\d,.]*[KkMm]?))\\k<count>(?=$|[\\s,;)}\\]"'])`
const SECRET_TEXT = new RegExp(`["']?[\\w-]*(?:password|passwd|secret|api[_-]?key|token(?!s["']?\\s*[:=]\\s*${COUNT}))[\\w-]*["']?\\s*[:=]\\s*\\[?\\s*["']?(?!<REDACTED>|${PROSE}|${SENTENCE_START})[^\\s"',;}&[\\]][^\\s"',;}&]*`, 'i')
// A JSON value under a secret-named key that is a status word, a multi-word sentence, or an array of those (`{"password":["The password field is required."]}`).
const PROSE_VALUE = new RegExp(`^(?:${PROSE})$|^${SENTENCE_START}`, 'i')
const isProse = (v) => (typeof v === 'string' && PROSE_VALUE.test(v.trim())) || (Array.isArray(v) && v.length > 0 && v.every(isProse))
// `ardhan status --json`: `tokens` is a number or an object of numbers (`{"input":3479833,"output":23441}`).
// A number the tester's parser keeps as written (`1e3`, see engine.js keepNumbers) is a `JSON.rawJSON` object: a count too.
const isNum = (n) => typeof n === 'number' || (JSON.isRawJSON?.(n) === true && /^-?\d/.test(n.rawJSON))
const isCount = (k, v) => /tokens$/i.test(k) && (isNum(v) || (v !== null && typeof v === 'object' && !JSON.isRawJSON?.(v) && !Array.isArray(v) && Object.values(v).every(isNum)))
// Only the marker alone is a redaction: `<REDACTED>abc123` is a value.
const NOT_REDACTED = `(?!<REDACTED>(?![^\\s"',;}\\]]))`
// A scheme and its value sit on one line (`[ \t]`, never `\s`): a line ending in a scheme word does not take the next log line as its value.
const BEARER = new RegExp(`\\bBearer[ \\t]+${NOT_REDACTED}[\\w.~+/=-]+`, 'i')
const SCHEMES = 'Basic|Token|Digest|JWT|ApiKey'
// A header (`Authorization: Basic ...`, also `Proxy-Authorization`): the scheme and what follows it. `pre` and `post` are the quotes around
// the name, `vq` one before the scheme.
const AUTH_HEAD = new RegExp(`(?<pre>["']?)\\bAuthorization(?<post>["']?)[ \\t]*:[ \\t]*(?<vq>["']?)(?:Bearer|${SCHEMES})[ \\t]+(?=\\S)`, 'gi')
// The value of each header in `s` that is not the marker alone, as [from, to] spans. A value runs to the line end, or to the quote that
// encloses the header (`curl -H 'Authorization: Bearer <REDACTED>'`, `{"Authorization":"Basic <REDACTED>"}`); a comma, `;` or `)` after the
// marker is more of the value (Digest: `<REDACTED>, response="..."`). A quoted value is refused too (`Bearer "abc"`).
// shortcut: the first quote that is not escaped ends an enclosed value, so `Authorization: "Digest a="b", c="d""` is cut at the second quote; upgrade with a real tokenizer.
const authSpans = (s) => [...s.matchAll(AUTH_HEAD)].flatMap((m) => {
  const from = m.index + m[0].length
  const q = m.groups.vq || (m.groups.post ? '' : m.groups.pre) // the quote that encloses the value, if any
  const eol = s.slice(from).search(/[\r\n]/)
  let to = eol < 0 ? s.length : from + eol
  const close = q ? s.slice(from, to).search(q === '"' ? /(?<!\\)"/ : /(?<!\\)'/) : -1
  if (close >= 0) to = from + close
  return s.slice(from, to).trim() === REDACTED ? [] : [[from, to]]
})
// Outside a header, an auth scheme word counts only when a credential-shaped value follows it (8+ token characters): letters mixed
// with digits, a capital after the first character, `+ / =` anywhere, a Basic value that decodes as base64 to `user:pass`, or 20+ characters
// with no `_` or `-` word separator. Plain numbers (`token 12345678`) and lowercase `word_word` / `word-word` (`JWT validation_failed_for_user`) are prose.
// shortcut: a digits-only or snake_case lowercase credential after a bare scheme word slips through (a header still catches it); base64url is not decoded; a JSON `Authorization` field is judged like a header, but a header split over other keys is not.
const AUTH_SCHEME = new RegExp(`\\b(${SCHEMES})[ \\t]+${NOT_REDACTED}([\\w.~+/=-]{8,})`, 'gi')
const CREDENTIAL_LIKE = /^(?=.*[A-Za-z])(?=.*\d)|[+/=]|^.[\w.~+/=-]*[A-Z]|^[A-Za-z0-9.~+/=]{20,}$/ // case-sensitive on purpose: a capital after the first character
const userPass = (v) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return false
  const d = Buffer.from(v, 'base64').toString('latin1')
  return /^[\x20-\x7e]+$/.test(d) && d.includes(':')
}
// A sentence-ending `.` is not part of the value (`The token expired.`): strip it, then re-check the length.
const authValue = (m) => {
  const v = m[2].replace(/\.+$/, '')
  return v.length >= 8 && !/^\d[\d,.]*$/.test(v) && (CREDENTIAL_LIKE.test(v) || (m[1].toLowerCase() === 'basic' && userPass(v)))
}
const authSecret = (value) => authSpans(value).length > 0 || [...value.matchAll(AUTH_SCHEME)].some(authValue)
// A field whose name says secret and whose value is more than a status word or a count: any JSON type (a number is a secret too).
const secretField = (k, v) => SECRET_KEY.test(k) && v != null && v !== '' && v !== REDACTED && !isProse(v) && !isCount(k, v)
// A header as a JSON field is a header too, each string of an array value as well.
const authField = (k, v) => /^(?:proxy-)?authorization$/i.test(k) && [v].flat(Infinity).some((h) => typeof h === 'string' && authSpans(`Authorization: ${h.trim().replace(/[\r\n]+/g, ' ')}`).length > 0)

const AUTH_KIND = 'an auth scheme value (Bearer, Basic, Token, Digest, JWT or ApiKey)'
const refuse = (where, kind) => new Error(`refusing ${where}: it holds ${kind}. Replace the value with ${REDACTED} and run proof-report again`)

const secretIn = (s) => BEARER.test(s) || authSecret(s) || SECRET_TEXT.test(s)

/** Walks a string, array or object; throws on the first secret, naming `where` (never the value). */
function scan(value, where) {
  if (typeof value === 'string') {
    if (BEARER.test(value) || authSecret(value)) throw refuse(where, AUTH_KIND)
    if (SECRET_TEXT.test(value)) throw refuse(where, 'a password, token or secret value')
  } else if (Array.isArray(value)) value.forEach((v, i) => scan(v, `${where}[${i}]`))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const field = /^\w[\w.-]{0,40}$/.test(k) ? k : '(odd name)' // a key is printed only when it looks like a name, never a value
      if (authField(k, v)) throw refuse(`${where} field ${field}`, AUTH_KIND)
      if (secretField(k, v)) throw refuse(`${where} field ${field}`, 'a field named password, token or secret')
      scan(v, `${where} field ${field}`)
    }
  }
}

const globalRe = (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
const BEARER_ALL = globalRe(BEARER)
const SECRET_TEXT_ALL = globalRe(SECRET_TEXT)

/**
 * A string with the value part of each Bearer, auth scheme or `password: value` match replaced (the key and the scheme word stay).
 * Every span is found in the original string and the union of them is replaced: a pattern that replaced first would remove the label
 * another one needs (`Bearer token: abc123` holds two overlapping values). → { text, count } with the number of merged spans.
 */
function redactString(s) {
  const spans = []
  spans.push(...authSpans(s)) // a recognized header goes whole first: the generic matches below only add to it (`Digest username="a", response=...` is one value)
  for (const m of s.matchAll(BEARER_ALL)) spans.push([m.index + /^\w+\s+/.exec(m[0])[0].length, m.index + m[0].length])
  for (const m of s.matchAll(AUTH_SCHEME)) if (authValue(m)) spans.push([m.index + m[0].length - m[2].length, m.index + m[0].length])
  for (const m of s.matchAll(SECRET_TEXT_ALL)) spans.push([m.index + /^[^:=]*[:=]\s*\[?\s*["']?/.exec(m[0])[0].length, m.index + m[0].length])
  const union = []
  for (const sp of spans.sort((x, y) => x[0] - y[0])) {
    const last = union[union.length - 1]
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1])
    else union.push([...sp])
  }
  let text = ''
  let at = 0
  for (const [from, to] of union) { text += s.slice(at, from) + REDACTED; at = to }
  return { text: text + s.slice(at), count: union.length }
}

/**
 * The same walk as `scan`, but it replaces each secret with `<REDACTED>` instead of throwing: a secret-named field becomes the
 * placeholder whole, and inside a string only the value part does (see `redactString`). A `JSON.rawJSON` literal passes through as
 * written. → { value, count } with the copy and the number of values replaced. Invariant: `scan(redact(v).value)` never throws.
 */
export function redact(value) {
  let count = 0
  const str = (s) => {
    for (let i = 0; i < 3 && secretIn(s); i++) { const r = redactString(s); count += r.count; s = r.text }
    if (!secretIn(s)) return s
    count++ // a shape the spans do not cut out: the whole string goes
    return REDACTED
  }
  const walk = (v) => {
    if (typeof v === 'string') return str(v)
    if (JSON.isRawJSON?.(v)) return v
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => {
        if (secretField(k, x)) { count++; return [k, REDACTED] }
        const w = walk(x)
        if (authField(k, w)) { count++; return [k, REDACTED] } // a value behind the marker (`Basic <REDACTED> dXNl...`): no span cuts it out, the field goes whole
        return [k, secretField(k, w) ? REDACTED : w] // `Token <REDACTED>` under `token` is no status word: the field goes whole (its count is in `walk`)
      }))
    }
    return v
  }
  const out = walk(value)
  return { value: out, count }
}

/** A media file inside the proof folder: its real path and its path relative to the folder; throws when missing or outside (a `..`, an absolute path elsewhere, a symlink out). */
function mediaFile(dir, path, where) {
  if (typeof path !== 'string' || !path) throw new Error(`${where}: a media path is empty`)
  let real
  try { real = realpathSync(resolve(dir, path)) } catch { throw new Error(`${where}: media file not found: ${path}`) }
  const rel = relative(realpathSync(dir), real)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${where}: media path is outside the proof folder: ${path}`)
  if (!statSync(real).isFile()) throw new Error(`${where}: media path is not a file: ${path}`)
  const slashed = rel.split(sep).join('/') // the native separator is a backslash on Windows: only the joined path says whether a name holds one
  if (/[<>\\\r\n]/.test(slashed)) throw new Error(`${where}: rename ${path}: a name with < > a backslash or a line break cannot go in the MR section`)
  return { abs: real, rel: slashed }
}

const text = (v) => String(v ?? '')
/** Is `at` a step's start in seconds: a finite number, not negative and later than `before` (the step before, -1 for the first)? */
export const stepAtOk = (at, before) => typeof at === 'number' && Number.isFinite(at) && at >= 0 && at > before

/**
 * Validates the manifest against the proof folder and returns it normalised: every media item has its checked `rel` path, a `kind`
 * (image | json) and for JSON its pretty-printed body. Throws (naming the path, case or field) before anything is written.
 */
export function checkManifest(manifest, dir) {
  if (!manifest || !Array.isArray(manifest.flows)) throw new Error('the manifest must be {"flows": [...]}')
  const notes = []
  const flows = manifest.flows.map((f, fi) => {
    if (!f || typeof f !== 'object' || !text(f.name).trim()) throw new Error(`flow ${fi + 1} has no name`)
    scan(f.name, `flow ${fi + 1} name`) // a label goes into a message only after it passed the scan: until then a flow is its number
    const flowWhere = `flow "${f.name}"`
    scan({ recording: f.recording, steps: f.steps }, flowWhere)
    // On a flow with a recording a step is `{ at, caption }` (`image` optional): one with a bad `at` is dropped with a note, never an error.
    // Without a recording a step is a screenshot and `image` is required.
    let recording = null
    if (f.recording) {
      recording = mediaFile(dir, f.recording, `${flowWhere} recording`)
      if (!RECORDINGS[extname(recording.rel).toLowerCase()]) throw new Error(`${flowWhere} recording: ${f.recording} must be a ${Object.keys(RECORDINGS).join(', ')} file`)
    }
    const steps = []
    for (const [si, s] of (f.steps ?? []).entries()) {
      const where = `${flowWhere} step ${si + 1}`
      const caption = text(s?.caption).replace(/\s+/g, ' ').trim()
      let at
      if (recording) {
        at = s?.at
        if (!stepAtOk(at, steps.at(-1)?.at ?? -1)) { notes.push(`${where} dropped: at must be seconds, not negative and later than the step before`); continue }
      }
      let file = {}
      if (!recording || (s.image ?? '') !== '') {
        file = mediaFile(dir, s?.image, where)
        if (!IMAGES.has(extname(file.rel).toLowerCase())) throw new Error(`${where}: ${s.image} must be an image (png, jpg, gif, webp)`)
      }
      steps.push({ ...file, ...(recording && { at }), caption })
    }
    const cases = (f.cases ?? []).map((c, ci) => {
      if (!c || typeof c !== 'object') throw new Error(`${flowWhere} case ${ci + 1} is not an object`)
      scan(c.criterion, `${flowWhere} case ${ci + 1} field criterion`)
      const where = `${flowWhere} case "${text(c.criterion) || ci + 1}"`
      if (!STATUSES.includes(c.status)) throw new Error(`${where}: status must be pass, fail or not-run`)
      scan(c, where)
      const media = (c.media ?? []).map((m) => {
        const file = mediaFile(dir, m?.path, where)
        const ext = extname(file.rel).toLowerCase()
        const item = { ...file, caption: text(m.caption) }
        if (IMAGES.has(ext)) return { ...item, kind: 'image' }
        if (RECORDINGS[ext]) return { ...item, kind: 'video' }
        if (ext !== '.json') throw new Error(`${where}: media ${m.path} must be an image (png, jpg, gif, webp), a video (${Object.keys(RECORDINGS).map((e) => e.slice(1)).join(', ')}) or .json`)
        let body
        try { body = JSON.parse(readFileSync(file.abs, 'utf8')) } catch { throw new Error(`${where}: ${m.path} is not valid JSON`) }
        scan(body, `${where} attachment ${file.rel}`)
        return { ...item, kind: 'json', json: JSON.stringify(body, null, 2) }
      })
      return { criterion: text(c.criterion), surface: text(c.surface), input: text(c.input), expected: text(c.expected), actual: text(c.actual), status: c.status, reason: text(c.reason), mr: c.mr === true, media }
    })
    return { name: text(f.name), recording, steps, cases }
  })
  return { flows, notes }
}

/**
 * A report that decides READY must cover the run's real-test cases: every asked case once, nothing else. `cases` are store.js
 * `realTestCases` ({ id: 'AC1', key: 'AC1#2', flow }, in the spec's order). A row numbered as asked (`AC1#2`) pairs with that key; a bare `AC1`
 * row takes the next AC1 key no numbered row claimed, in order: the engine's own manifest names its cases that way (`criterion` is the AC id).
 * → { rows: Map key → the reported row, problems: [what is missing, repeated or not asked] }; with any problem the report does not count.
 */
export function matchReport(manifest, cases) {
  const idOf = (v) => text(v).trim().toUpperCase().replace(/#\d+$/, '')
  const keys = new Map() // AC id → its asked keys, in order
  for (const c of cases) keys.set(idOf(c.id), [...(keys.get(idOf(c.id)) ?? []), c.key])
  const rows = new Map()
  const problems = []
  const bare = new Map()
  for (const f of manifest?.flows ?? []) {
    for (const c of f?.cases ?? []) {
      const crit = typeof c?.criterion === 'string' ? c.criterion.trim() : ''
      const asked = keys.get(idOf(crit))
      if (!asked) { problems.push(`not asked: ${JSON.stringify(crit.slice(0, 40))}`); continue }
      if (!/#\d+$/.test(crit)) { bare.set(idOf(crit), [...(bare.get(idOf(crit)) ?? []), c]); continue }
      const key = asked.find((k) => k.toUpperCase() === crit.toUpperCase())
      if (!key) problems.push(`not asked: ${crit.slice(0, 40)}`)
      else if (rows.has(key)) problems.push(`reported twice: ${key}`)
      else rows.set(key, c)
    }
  }
  for (const [id, list] of bare) {
    const free = keys.get(id).filter((k) => !rows.has(k))
    list.forEach((c, i) => { if (free[i]) rows.set(free[i], c); else problems.push(`reported twice: ${id}`) })
  }
  for (const c of cases) if (!rows.has(c.key)) problems.push(`no result for ${c.key}`)
  return { rows, problems: [...new Set(problems)] }
}

/** The tester's own manifest shape for matched rows (see engine.js): the asked cases in the spec's order, each row's criterion the AC id. */
export function canonicalManifest(rows, cases) {
  const flows = []
  for (const c of cases) {
    let f = flows.find((x) => x.name === c.flow)
    if (!f) flows.push(f = { name: c.flow, cases: [] })
    f.cases.push({ ...rows.get(c.key), criterion: c.id })
  }
  return { flows }
}

// ---------------------------------------------------------------- render

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (s) => text(s).replace(/[&<>"']/g, (c) => ESC[c])
const md = (s) => esc(text(s).replace(/[\\`*_[\]|~]/g, '\\$&').replace(/\s*\r?\n\s*/g, ' ')) // for markdown text: escape its marks first, then HTML (the entities keep their `&`)
const href = (rel) => esc(rel.split('/').map(encodeURIComponent).join('/'))
const httpUrl = (u) => (/^https?:\/\/[^\s<>"']+$/.test(text(u)) ? text(u) : null)

const tally = (cases) => ({ pass: cases.filter((c) => c.status === 'pass').length, fail: cases.filter((c) => c.status === 'fail').length, 'not-run': cases.filter((c) => c.status === 'not-run').length })
const allCases = (m) => m.flows.flatMap((f) => f.cases)
/** The steps of a recorded flow (`{ at, caption }`): a flow without a recording has screenshot steps, which have no time. */
const timed = (f) => (f.recording ? f.steps : [])
const stamp = (at) => `${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, '0')}`

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--muted:#57606a;--card:#f6f8fa;--line:#d0d7de;--pass:#1a7f37;--fail:#cf222e;--skip:#8a5a00;--link:#0969da}
@media (prefers-color-scheme: dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9da7b3;--card:#161b22;--line:#30363d;--pass:#3fb950;--fail:#ff7b72;--skip:#d29922;--link:#58a6ff}}
body{margin:0 auto;max-width:60rem;padding:1.5rem 1rem 4rem;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
a{color:var(--link)}
[hidden]{display:none!important}
.meta{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem;margin:0 0 1rem}.meta dt{color:var(--muted)}.meta dd{margin:0;overflow-wrap:anywhere}
.filter{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}
.filter button{font:inherit;padding:.35rem .9rem;border:1px solid var(--line);border-radius:999px;background:var(--card);color:var(--fg);cursor:pointer}
.filter button[aria-pressed=true]{background:var(--fg);color:var(--bg)}
details.flow{border:1px solid var(--line);border-radius:8px;margin:1rem 0;padding:.5rem 1rem}
details.flow>summary{cursor:pointer;font-weight:600}
.case{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.75rem 1rem;margin:.75rem 0}
.case h3{margin:0 0 .5rem;font-size:1rem}
.badge{display:inline-block;padding:0 .6rem;border-radius:999px;border:1px solid currentColor;font-size:.85rem;font-weight:600}
.badge.pass{color:var(--pass)}.badge.fail{color:var(--fail)}.badge.not-run{color:var(--skip)}
.case dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem;margin:0}.case dt{color:var(--muted)}.case dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
figure{margin:.75rem 0}img,video{max-width:100%;height:auto}figcaption{color:var(--muted);font-size:.9rem}
.rec{margin:.75rem 0}
.steps{list-style:none;margin:.5rem 0 0;padding:0;display:grid;gap:.25rem}
.steps button{font:inherit;width:100%;text-align:left;overflow-wrap:anywhere;padding:.25rem .75rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}
.steps button[aria-current]{background:var(--fg);color:var(--bg)}
pre{overflow:auto;padding:.5rem;border:1px solid var(--line);border-radius:6px}
table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--line);padding:.25rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}
.note,.empty{color:var(--muted)}
`

const JS = `
var buttons = document.querySelectorAll('[data-filter]');
var shownEl = document.getElementById('shown');
function apply(f) {
  var shown = 0, total = 0;
  buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.filter === f)); });
  document.querySelectorAll('.case').forEach(function (c) {
    c.hidden = f !== 'all' && c.dataset.status !== f; total++; if (!c.hidden) shown++;
  });
  document.querySelectorAll('details.flow').forEach(function (d) {
    var cs = d.querySelectorAll('.case');
    d.hidden = cs.length > 0 && Array.prototype.every.call(cs, function (c) { return c.hidden; });
  });
  shownEl.textContent = 'Showing ' + shown + ' of ' + total + ' cases';
}
buttons.forEach(function (b) { b.addEventListener('click', function () { apply(b.dataset.filter); }); });
document.querySelectorAll('.rec').forEach(function (rec) {
  var video = rec.querySelector('video');
  var steps = Array.prototype.slice.call(rec.querySelectorAll('button[data-at]'));
  var times = steps.map(function (b) { return Number(b.dataset.at); });
  if (!video || !steps.length) return;
  if (video.addTextTrack && typeof VTTCue === 'function') {
    var track = video.addTextTrack('captions', 'Steps', 'en');
    steps.forEach(function (b, i) {
      var cue = b.dataset.caption.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      track.addCue(new VTTCue(times[i], i + 1 < steps.length ? times[i + 1] : 1e6, cue));
    });
    track.mode = 'showing';
  }
  function mark() {
    var now = -1;
    times.forEach(function (t, i) { if (t <= video.currentTime) now = i; });
    steps.forEach(function (b, i) { if (i === now) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
  }
  steps.forEach(function (b, i) { b.addEventListener('click', function () { video.currentTime = times[i]; mark(); }); });
  video.addEventListener('timeupdate', mark);
  video.addEventListener('seeked', mark);
  mark();
});
`
/** The CSP hash of the report's one inline script: `ardhan ui` lets a proof page run that script and no other. */
export const SCRIPT_SHA256 = createHash('sha256').update(JS).digest('base64')

const mediaHtml = (m) => m.kind === 'json'
  ? `<details><summary>${esc(m.caption || m.rel)}</summary><pre>${esc(m.json)}</pre></details>`
  : m.kind === 'video'
    ? (m.video?.mp4 ? `<figure><video controls preload="metadata" src="${href(m.video.mp4)}"></video>${m.caption ? `<figcaption>${esc(m.caption)}</figcaption>` : ''}</figure>` : `<p class="note">${esc(m.video?.skipped ?? 'video not made')}</p>`)
    : `<figure><img src="${href(m.rel)}" alt="${esc(m.caption || m.rel)}" loading="lazy">${m.caption ? `<figcaption>${esc(m.caption)}</figcaption>` : ''}</figure>`

// Seeking and highlighting are in JS: a button per step (`data-at` seconds), shown beside the flow's video.
const stepList = (steps) => (steps.length ? `<ol class="steps" aria-label="Steps">${steps.map((s) => `<li><button type="button" data-at="${s.at}" data-caption="${esc(s.caption)}">${stamp(s.at)} ${esc(s.caption)}</button></li>`).join('')}</ol>` : '')

const isClip = (m) => m.kind === 'video'
const clipsFirst = (c) => [...c.media.filter(isClip), ...c.media.filter((x) => !isClip(x))]
/** Each case → the name it goes by: its criterion, numbered in manifest order when several cases have it (`AC1 (case 2)`). */
function caseLabels(m) {
  const all = allCases(m)
  return new Map(all.map((c) => {
    const same = all.filter((x) => x.criterion === c.criterion)
    const name = c.criterion || 'the case'
    return [c, same.length > 1 ? `${name} (case ${same.indexOf(c) + 1})` : name]
  }))
}
/**
 * What each of the `listed` cases of one view shows, so a file several of them name is shown once: by the first failed case that
 * names it, else by the first case. `mediaOf(c)`: what a case shows when nothing is shared. → (c) => [{ med, from }]: `from` is ''
 * when the case shows the file itself, else the label of the case that does. A video that was not made is shown nowhere, so every
 * case that names it says so.
 */
function sharedMedia(listed, mediaOf, labels) {
  const owner = new Map() // rel → the case that shows it
  for (const c of [...listed.filter((x) => x.status === 'fail'), ...listed]) for (const med of mediaOf(c)) if (!owner.has(med.rel)) owner.set(med.rel, c)
  return (c) => [...new Map(mediaOf(c).map((med) => [med.rel, med])).values()].map((med) => {
    const own = owner.get(med.rel)
    return { med, from: own === c || (isClip(med) && !med.video?.mp4) ? '' : labels.get(own) }
  })
}

const caseHtml = (c, label, shown) => `<article class="case" data-status="${c.status}">
<h3>${esc(label)} <span class="badge ${c.status}">${c.status}</span></h3>
<dl><dt>Surface</dt><dd>${esc(c.surface)}</dd><dt>Input</dt><dd>${esc(c.input)}</dd><dt>Expected</dt><dd>${esc(c.expected)}</dd><dt>Actual</dt><dd>${esc(c.actual)}</dd>${c.reason ? `<dt>Reason</dt><dd>${esc(c.reason)}</dd>` : ''}</dl>
${shown.map(({ med, from }) => (from ? `<p class="note">Shown in ${esc(from)}${med.caption ? `: ${esc(med.caption)}` : ''}</p>` : mediaHtml(med))).join('\n')}
</article>`

// ---------------------------------------------------------------- the security checks of a run

// A row of ticks must not read as "secure".
const SECURITY_LIMIT = 'These checks cover known mistakes only and do not prove that the change is secure.'

// The MR description's table sits between these, so a later phase of a continued MR can take it out (forge.js spliceSection).
const SECURITY_MARK = '<!-- ardhan-security -->'
const SECURITY_END = '<!-- /ardhan-security -->'
export const SECURITY_SECTION = new RegExp(`(?:\\r?\\n)*${SECURITY_MARK}\\r?\\n## Security checks\\r?\\n(?:(?!<!-- ardhan)[^])*?${SECURITY_END}`, 'g')

export const securityMarkdown = (rows) => [SECURITY_MARK, '## Security checks', '', '| Check | Result | Proof |', '| --- | --- | --- |', ...rows.map((r) => `| ${md(r.check)} | ${md(r.result)} | ${md(r.proof)} |`), '', SECURITY_LIMIT, SECURITY_END].join('\n')

// The marks stand also around no table, so `writeSecurity` can fill a page later. Manifest text is escaped, so it holds neither.
const SECURITY_BLOCK = /<!--security-->[^]*?<!--\/security-->/
const securityHtml = (rows) => `<!--security-->${rows?.length ? `
<section aria-labelledby="security">
<h2 id="security">Security checks</h2>
<table>
<thead><tr><th scope="col">Check</th><th scope="col">Result</th><th scope="col">Proof</th></tr></thead>
<tbody>
${rows.map((r) => `<tr><th scope="row">${esc(r.check)}</th><td>${esc(r.result)}</td><td>${esc(r.proof)}</td></tr>`).join('\n')}
</tbody>
</table>
<p class="note">${SECURITY_LIMIT}</p>
</section>` : ''}<!--/security-->`

export function writeSecurity(dir, rows) {
  const index = join(dir, 'index.html')
  let page
  try { page = readFileSync(index, 'utf8') } catch (e) { if (e.code === 'ENOENT') return; throw e }
  atomicWrite(index, page.replace(SECURITY_BLOCK, () => securityHtml(rows)))
}

/**
 * The report page: one HTML string, inline CSS and JS, relative `src` paths only.
 * `header`: { id, mrUrl, head, date, security? } (`security`: the rows of `securityTable`); `videos`: per flow `{ mp4, gif }`,
 * `{ skipped }` or null (makeVideos).
 */
export function renderReport(m, header, videos = []) {
  const all = tally(allCases(m))
  const mr = httpUrl(header.mrUrl)
  const labels = caseLabels(m)
  const shown = sharedMedia(allCases(m), clipsFirst, labels)
  const flows = m.flows.map((f, i) => {
    const t = tally(f.cases)
    const v = videos[i]
    return `<details class="flow" open>
<summary>${esc(f.name)}: ${t.pass} pass, ${t.fail} fail, ${t['not-run']} not run</summary>
${v?.mp4 ? `<div class="rec"><video controls preload="metadata" src="${href(v.mp4)}"></video>${stepList(timed(f))}</div>` : ''}${v?.skipped ? `<p class="note">${esc(v.skipped)}</p>` : ''}
${f.cases.length ? f.cases.map((c) => caseHtml(c, labels.get(c), shown(c))).join('\n') : '<p class="empty">no cases in this flow</p>'}
</details>`
  })
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Real test proof: ${esc(header.id)}</title>
<style>${CSS}</style>
</head>
<body>
<header>
<h1>Real test proof</h1>
<dl class="meta"><dt>Run</dt><dd>${esc(header.id)}</dd><dt>MR</dt><dd>${mr ? `<a href="${esc(mr)}">${esc(mr)}</a>` : 'no MR yet'}</dd><dt>Head</dt><dd><code>${esc(header.head || 'unknown')}</code></dd><dt>Date</dt><dd>${esc(header.date)}</dd></dl>
<p class="counts"><strong>${all.pass}</strong> pass / <strong>${all.fail}</strong> fail / <strong>${all['not-run']}</strong> not run</p>
</header>
<main>
${securityHtml(header.security)}
<div class="filter" role="group" aria-label="Filter cases by status">
<button type="button" data-filter="all" aria-pressed="true">All</button>
<button type="button" data-filter="pass" aria-pressed="false">Pass</button>
<button type="button" data-filter="fail" aria-pressed="false">Fail</button>
<button type="button" data-filter="not-run" aria-pressed="false">Not run</button>
</div>
<p id="shown" role="status" aria-live="polite">Showing ${all.pass + all.fail + all['not-run']} of ${all.pass + all.fail + all['not-run']} cases</p>
${allCases(m).length ? '' : '<p class="empty">no cases in this manifest</p>'}
${flows.join('\n')}
</main>
<script>${JS}</script>
</body>
</html>
`
}

// A media reference in the MR section: markdown whose destination sits alone on its line, so the agent swaps that whole line for the
// upload's URL and the markup stays valid. Until then a viewer that resolves relative paths shows the file. A name with a space,
// parenthesis, `&` or the like goes in <angle brackets> (the check refuses < > backslash and line breaks in a name).
const dest = (rel) => (/^[^\s<>()\\&]+$/.test(rel) ? rel : `<${rel}>`)
const image = (alt, rel) => [`![${md(alt)}](`, dest(rel), ')', '']
const link = (label, rel) => [`[${md(label)}](`, dest(rel), ')', '']

/**
 * The MR description section: a table with a row per flow, and per flow a GIF preview (an image) and an MP4 link, then per case its
 * videos (GIF and MP4 link) and, for the cases marked `mr: true` and every failed case, the rest of their media (nothing else). A passed
 * case whose videos were made leaves its images out: they are the design reviewers' stills. Each media reference is markup whose destination is the
 * file's path relative to the proof folder on a line of its own (see `dest`); JSON is inlined, escaped.
 */
export function renderMrSection(m, videos = [], header) {
  const mr = httpUrl(header.mrUrl)
  const lines = ['## Real test proof', '', `Run ${md(header.id)} · MR ${mr ? `<${esc(mr)}>` : 'none yet'} · head ${md(header.head || 'unknown')} · ${md(header.date)}`, '']
  if (m.flows.length) lines.push('| Flow | Pass | Fail | Not run |', '| --- | --- | --- | --- |', ...m.flows.map((f) => { const t = tally(f.cases); return `| ${md(f.name)} | ${t.pass} | ${t.fail} | ${t['not-run']} |` }), '')
  if (!allCases(m).length) lines.push('no cases in this manifest', '')
  const inMr = (c) => c.mr || c.status === 'fail' || c.media.some(isClip)
  const mrMedia = (c) => {
    const clips = c.media.filter(isClip)
    const rest = c.mr || c.status === 'fail' ? c.media.filter((x) => !isClip(x)) : []
    const filmed = c.status === 'pass' && clips.length > 0 && clips.every((x) => x.video?.mp4)
    return [...clips, ...(filmed ? rest.filter((x) => x.kind !== 'image') : rest)]
  }
  const labels = caseLabels(m)
  const shown = sharedMedia(allCases(m).filter(inMr), mrMedia, labels)
  m.flows.forEach((f, i) => {
    const t = tally(f.cases)
    const v = videos[i]
    lines.push('<details>', `<summary>${esc(f.name)}: ${t.pass} pass, ${t.fail} fail, ${t['not-run']} not run</summary>`, '')
    if (v?.gif) lines.push(...image(`Preview of ${f.name}`, v.gif))
    if (v?.mp4) lines.push(...link(`Video (MP4) of ${f.name}`, v.mp4))
    if (v?.mp4 && timed(f).length) lines.push(...timed(f).map((s) => `${stamp(s.at)} ${md(s.caption)}`), '')
    if (v?.skipped) lines.push(esc(v.skipped), '')
    for (const c of f.cases) {
      if (!inMr(c)) continue
      const label = labels.get(c)
      lines.push(`**${md(label)}**: ${c.status}`, '', `Surface: ${md(c.surface)}. Input: ${md(c.input)}. Expected: ${md(c.expected)}. Actual: ${md(c.actual)}.${c.reason ? ` Reason: ${md(c.reason)}.` : ''}`, '')
      for (const { med, from } of shown(c)) {
        if (med.caption) lines.push(md(med.caption), '')
        if (from) lines.push(`Shown in ${md(from)}.`, '')
        else if (med.kind === 'video') lines.push(...(med.video?.gif ? [...image(`Preview of ${label}`, med.video.gif), ...link(`Video (MP4) of ${label}`, med.video.mp4)] : [esc(med.video?.skipped ?? 'video not made'), '']))
        else lines.push(...(med.kind === 'json' ? [`<details><summary>${esc(med.rel)}</summary><pre>${esc(med.json)}</pre></details>`, ''] : image(med.caption || med.rel, med.rel)))
      }
    }
    lines.push('</details>', '')
  })
  return lines.join('\n')
}

// ---------------------------------------------------------------- videos

const tail = (s) => text(s).trim().split('\n').filter(Boolean).pop()?.slice(0, 200) ?? 'no output'
/** The proof-folder paths (lower-cased) of every file the manifest names: the videos must never overwrite one. */
const inputs = (m) => new Set(m.flows.flatMap((f) => [f.recording, ...f.steps, ...f.cases.flatMap((c) => c.media)]).filter((x) => x?.rel).map((x) => x.rel.toLowerCase()))
/** A file-name stem per video: its label in `a-z0-9-`, made unique among the videos and the manifest's own files by a number. */
const slugs = (labels, taken) => {
  const used = new Set()
  return labels.map((label, i) => {
    const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || `video-${i + 1}`
    let s = base
    for (let k = i + 1; used.has(s) || taken.has(`video/${s}.mp4`) || taken.has(`video/${s}.gif`); k++) s = `${base}-${k}`
    used.add(s)
    return s
  })
}

/** Copies `src` next to `dest` under a fresh name (never through a symlink), then renames it over `dest`: a link at `dest` is replaced, not followed. */
function publish(src, dest) {
  const t = `${dest}.${randomBytes(4).toString('hex')}.tmp`
  try { copyFileSync(src, t, constants.COPYFILE_EXCL); renameSync(t, dest) } catch (e) { rmSync(t, { force: true }); throw e }
}

/** A video's length in seconds from ffmpeg's own header line (`Duration: 00:01:47.04`), or null when it does not say. */
const seconds = (stderr) => {
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text(stderr))
  return d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null
}

/**
 * `video/<name>.mp4` and `.gif` per flow and per case video file (cases that name one file share one). A flow's come from its `recording` when it has one, else from its step
 * screenshots (a caption each, read by drawtext from a text file, never from argv). A case video (a case media item of kind `video`)
 * is cut at CLIP_SECONDS, with a `note`. Returns, per flow, `{ mp4, gif }` (paths relative to `dir`), `{ skipped }` with the reason,
 * or null for a flow with nothing to film; each case video item gets its file's result as its `video`. A missing ffmpeg skips the videos; it
 * never fails the report. `run`: a runner like proc.js nodeRunner.
 */
export async function makeVideos(m, dir, { run, exe = process.env.ARDHAN_FFMPEG || 'ffmpeg', stepSeconds = STEP_SECONDS } = {}) {
  const out = m.flows.map(() => null)
  const local = ['-protocol_whitelist', 'file'] // every input is a local file: no http, no tcp, no playlist entry can fetch anything
  let tmp // the temp folder every encode works in: made once a job is known to run
  const ff = async (args, cwd) => {
    const r = await run([exe, '-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd, timeoutMs: 120_000 })
    if (r.code !== 0) throw new Error(`ffmpeg failed: ${tail(r.stderr)}`)
  }
  const fromRecording = (rec) => (tmp4) => ff([...local, '-f', RECORDINGS[extname(rec.rel).toLowerCase()], '-i', rec.abs, '-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp4], tmp)
  const fromSteps = (steps, j) => async (tmp4) => {
    const list = []
    for (const [s, step] of steps.entries()) {
      writeFileSync(join(tmp, `cap${j}-${s}.txt`), step.caption.slice(0, 120)) // a text file: the caption never reaches argv
      const vf = `scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,drawtext=textfile=cap${j}-${s}.txt:expansion=none:fontcolor=white:fontsize=28:box=1:boxcolor=black@0.6:boxborderw=10:x=(w-text_w)/2:y=h-text_h-30,format=yuv420p`
      // decode the picture once (a file that is no picture fails here, fast: looped, ffmpeg would spin until the timeout), then loop our own still
      await ff([...local, '-f', 'image2', '-pattern_type', 'none', '-i', step.abs, '-frames:v', '1', `still${j}-${s}.png`], tmp)
      await ff([...local, '-f', 'image2', '-loop', '1', '-framerate', '25', '-t', String(stepSeconds), '-i', `still${j}-${s}.png`, '-vf', vf, '-r', '25', '-an', '-c:v', 'libx264', `seg${j}-${s}.mp4`], tmp)
      list.push(`file 'seg${j}-${s}.mp4'`)
    }
    writeFileSync(join(tmp, `list${j}.txt`), `${list.join('\n')}\n`)
    await ff([...local, '-f', 'concat', '-i', `list${j}.txt`, '-c', 'copy', '-movflags', '+faststart', tmp4], tmp)
  }
  // one job per video to make: { label (its file name), encode (writes the MP4), clip (a case's: cut at CLIP_SECONDS), done (takes the result) }
  const jobs = []
  m.flows.forEach((f, i) => {
    if (f.recording || f.steps.length) jobs.push({ label: f.name, encode: f.recording ? fromRecording(f.recording) : fromSteps(f.steps, jobs.length), done: (v) => { out[i] = v } })
  })
  const files = new Map() // rel → the case video items that name that file, and the first case's criterion
  for (const c of allCases(m)) {
    for (const med of c.media.filter(isClip)) {
      if (!files.has(med.rel)) files.set(med.rel, { criterion: c.criterion, items: [] })
      files.get(med.rel).items.push(med)
    }
  }
  for (const { criterion, items } of files.values()) jobs.push({ label: `${criterion} ${items[0].caption}`, encode: fromRecording(items[0]), clip: criterion, done: (v) => { for (const med of items) med.video = v } })
  if (!jobs.length) return out
  const probe = await run([exe, '-version'], { timeoutMs: 15_000 })
  if (probe.code !== 0) {
    for (const j of jobs) j.done({ skipped: `video skipped: ${probe.code === 127 ? 'ffmpeg not found' : `ffmpeg does not run (${tail(probe.stderr)})`}` })
    return out
  }
  const vdir = join(dir, 'video')
  let st
  try { st = lstatSync(vdir) } catch { /* not there yet */ }
  if (st && !st.isDirectory()) throw new Error(`${vdir} is ${st.isSymbolicLink() ? 'a symlink' : 'a file'}, not a folder: remove it, the videos are written there`)
  mkdirSync(vdir, { recursive: true })
  tmp = mkdtempSync(join(tmpdir(), 'ardhan-proof-'))
  const names = slugs(jobs.map((j) => j.label), inputs(m))
  try {
    for (const [i, job] of jobs.entries()) {
      const mp4 = `video/${names[i]}.mp4`
      const gif = `video/${names[i]}.gif`
      let tmp4 = `out${i}.mp4`
      const tmpGif = `out${i}.gif`
      try {
        await job.encode(tmp4)
        let note
        if (job.clip) {
          // ffmpeg with an input and no output prints the input's header (and exits 1): the MP4 always states its length
          const long = seconds((await run([exe, '-hide_banner', ...local, '-f', RECORDINGS['.mp4'], '-i', tmp4], { cwd: tmp, timeoutMs: 15_000 })).stderr)
          if (long > CLIP_SECONDS + 0.5) {
            await ff([...local, '-f', RECORDINGS['.mp4'], '-i', tmp4, '-t', String(CLIP_SECONDS), '-c', 'copy', '-movflags', '+faststart', `cut${i}.mp4`], tmp)
            tmp4 = `cut${i}.mp4`
            note = `${job.clip} video cut at ${CLIP_SECONDS} s (it ran ${Math.round(long)} s): film less in one clip, under ${CLIP_SECONDS} s`
          }
        }
        // the GIF never scales a phone-width video up, and its palette follows the changing parts only: a 2-minute flow encodes in seconds, not minutes
        await ff([...local, '-f', RECORDINGS['.mp4'], '-i', tmp4, '-vf', "fps=6,scale='min(640,iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle", '-loop', '0', tmpGif], tmp)
        publish(join(tmp, tmp4), join(dir, mp4)) // encoded in the temp folder, published whole
        publish(join(tmp, tmpGif), join(dir, gif))
        job.done({ mp4, gif, ...(note && { note }) })
      } catch (e) { job.done({ skipped: `video skipped: ${e.message}` }) }
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
  return out
}

/**
 * Check the manifest, make the videos, write `index.html` and `mr-section.md` in `dir`. A manifest that fails the check throws
 * before any file is written. Returns the two absolute paths and the notes to print (skipped videos, cut case videos).
 */
export async function proofReport({ manifest, dir, header, run, ffmpeg, stepSeconds }) {
  mkdirSync(dir, { recursive: true })
  const checked = checkManifest(manifest, dir)
  for (const own of ['index.html', 'mr-section.md']) if (inputs(checked).has(own)) throw new Error(`${own} is named as media in the manifest; the report would overwrite it. Use another file name`)
  const videos = await makeVideos(checked, dir, { run, ...(ffmpeg && { exe: ffmpeg }), ...(stepSeconds && { stepSeconds }) })
  const index = join(dir, 'index.html')
  const mrSection = join(dir, 'mr-section.md')
  atomicWrite(index, renderReport(checked, header, videos))
  atomicWrite(mrSection, renderMrSection(checked, videos, header))
  const clips = allCases(checked).flatMap((c) => c.media.filter(isClip).map((x) => x.video))
  return { index, mrSection, notes: [...new Set([...checked.notes, ...[...videos, ...clips].flatMap((v) => [v?.skipped, v?.note]).filter(Boolean)])] }
}
