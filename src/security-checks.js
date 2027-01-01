// Fixed local checks on the run diff for the 2025-26 breach classes (docs/security-rules.md). Each hit is one repair item
// `sec: <file>:<line> <RULE-ID> <what> — <fix>` with fp `sec:<rule>:<file>` (no line number: a moved line still climbs the ladder).
// An item names the rule and the place, never the matched text, so a secret value cannot reach a prompt or a log through it.
// No opt-out: a true-but-intended hit climbs the ladder to BLOCKED and the main chat decides.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, basename } from 'node:path'
import { git } from './proc.js'
import { AGENT_DIRS, TEST_FILE, isDoc, homePushAllow } from './checks.js'
import { addedLines, gitText, parseDiff, readConfined, DIFF_FLAGS, UNREAD, BINARY, BUILD_CACHE } from './repo.js'
import { redact } from './proof-report.js'

const SLUG = { 'SEC-SECRET': 'secret', 'SEC-CLIENT-SECRET': 'client-secret', 'SEC-RLS': 'rls', 'SEC-CI': 'ci', 'SEC-DEP': 'dep' }

/** @typedef {{line: number, text: string}} Line */
/** @typedef {{rule: string, file: string, line: number, what: string, fix: string, major?: boolean, fileLevel?: boolean, unscanned?: string}} Hit `major`: not Critical (docs/security-rules.md). `fileLevel`: about the whole file (at most one per file and `what`); `line` only shows it. `unscanned`: why the file could not be read. */

// A provider key wherever it sits; a private key with its whole block, or the base64 after a header quoted without its end.
const KEY_ANYWHERE = /(?:sk_live_|ghp_|AKIA|xox[bp]-)[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY(?:[A-Z ]*-----(?:[\s\S]{0,16000}?-----END [A-Z ]*PRIVATE KEY[A-Z ]*-----|(?:(?:\s|\\[rn])*[A-Za-z0-9+/=]{16,})*))?/g
/** `s` with every provider-prefix key masked. A value of another shape (a plain password) is not found. */
export const maskKeys = (s) => String(s).replace(KEY_ANYWHERE, '<REDACTED>')
/** Text that came from the change (a file or package name, an error) before it goes into an item, a note or a log. */
const clean = (s) => redact(maskKeys(s)).value
// JSON has no short form for a space, U+2028 and the like: those become \uXXXX
const escaped = (c) => { const short = JSON.stringify(c).slice(1, -1); return short === c ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : short }
/** A path for a "Not checked" line, redacted. That line folds all whitespace into one space, so what tells two names apart is escaped. */
export const notePath = (file) => clean(file).replace(/\\|[^\S ]| (?= )/g, escaped)

/** The repair item of one hit. */
export const itemOf = (h) => ({ fp: `sec:${SLUG[h.rule]}:${clean(h.file)}`, text: `sec: ${clean(h.file)}:${h.line} ${h.rule} ${clean(h.what)} — ${h.fix}` })

const hit = (rule, file, line, what, fix) => ({ rule, file, line, what, fix })
/** A required input the gate could not read: never a clean verdict. */
const unscanned = (rule, file, why) => ({ ...hit(rule, file, 1, `not scanned: ${why}`, 'make it a regular file inside the repo, under 16 MB, or remove it'), unscanned: why })
/** A file the checks read: not a test, fixture, agent folder or prose. */
const readable = (file) => !TEST_FILE.test(file) && !AGENT_DIRS.test(file) && !isDoc(file)
/** The files SEC-SECRET judges. */
const secretReads = (file) => !TEST_FILE.test(file) && !AGENT_DIRS.test(file)
const PICTURE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|[\w.-]+\.lock|go\.sum)$/

// ---------------------------------------------------------------- a: secret literal

// A provider key by its fixed prefix; the tail length keeps a bare prefix in a pattern or a message from matching.
const KEY_PREFIX = /\bsk_live_\w{8,}|\bghp_\w{16,}|\bAKIA[0-9A-Z]{16}\b|\bxox[bp]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY/
const QUOTED = /'[^'\n]*'|"[^"\n]*"|`[^`\n]*`/g
const KEYWORDS = /password|passwd|secret|api[_-]?key|token|authorization|bearer|basic|digest|jwt/i
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|<!--)/ // prose that quotes an example; a key by prefix is still found in a comment
// Values that name where a secret comes from, or stand in for one: `${X}`, `{x}`, `<x>`, `%x%`, `$X`, `process.env.X`, `API_KEY_NAME`, a URL.
const REFERENCE = /\{[^}]*\}|^\$|^<|^%|process\.env|^[A-Z][A-Z0-9]*_[A-Z0-9_]+$|^https?:/
// A scheme, field, type or algorithm name, a header with no value yet, a placeholder, a relative or lowercase absolute path, a
// dotted key (`auth.password.label`), a space-separated list of plain lowercase words (`read write bearer jwt`).
// shortcut: there is no dictionary, so `bearer` and a lowercase-only value of up to 15 letters pass too, as does a password that
// is literally `secret` or `password`.
const PLACEHOLDER = /^(?:[a-z]{1,15}(?: [a-z]{1,15})+|[Bb]earer|[Bb]asic|[Tt]oken|[Dd]igest|JWT|ApiKey|secret|password|passwd|[Ss]tring|[Nn]umber|[Bb]oolean|[Oo]bject|str|int|bool|bytes|[HRPE]S(?:256|384|512)|[Aa]uthorization:\s*(?:[Bb]earer|[Bb]asic|[Tt]oken)?\s*|api[_-]?key|[Yy]our[_ -].*|.*[_-]here|x{3,}|X{3,}|\*+|\.{3}|\.{0,2}\/[a-z._-]+(?:\/[a-z0-9._-]+)*|[a-z][a-zA-Z]*(?:\.[a-z][a-zA-Z_]*)+)$/
const VERSION_SPEC = /^(?:[\^~]|[<>]=?)\s*\d|^\d+\.\d+\.\d+(?:-[\w.]+)?$|^(?:workspace|npm|file|link|git\+?\w*):/ // a package.json dependency

// The words that key and header names are made of: `authToken` or `x-api-key` is a name, `my-secret-key` is a value.
const NAME_WORDS = new Set('x api apikey app auth oauth authorization access refresh id csrf xsrf session client user current new old confirm reset bearer jwt token secret password passwd key header cookie'.split(' '))
// A key that says its value is a name: `TOKEN_KEY`, `apiKeyHeader`, `secretName`.
const NAME_KEY = /(?:header|name|field|param|cookie|(?:token|password|storage)[_-]?key)$/i
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Is the literal after `before` a label equal to its key (`"password": "Password"`), or a key or header name that holds a secret
 * word? A passphrase is neither. shortcut: one made of name words only (`secret-key`), or a word-only one under a key like
 * `TOKEN_KEY`, passes.
 */
function isName(before, value) {
  const key = /([\w-]+)["'\]]*\s*(?::\s*string\s*)?[:=]+\s*$/.exec(before)?.[1]
  if (key && /^[A-Za-z]+(?:[ _.-][A-Za-z]+)*:?$/.test(value) && squash(key) === squash(value)) return true
  if (!/^[A-Za-z]+(?:[_:-][A-Za-z]+)*$/.test(value) || !KEYWORDS.test(value)) return false
  const words = value.split(/[_:-]|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
  return words.length > 1 && (/^x-/i.test(value) || NAME_KEY.test(key ?? '') || words.every((w) => NAME_WORDS.has(w.toLowerCase())))
}

/** Does `redact` change the text inside the quotes of `before + quote + body + quote`? */
function redactsLiteral(before, quote, body) {
  const ctx = `${before}${quote}${body}${quote}`
  if (!KEYWORDS.test(ctx)) return false
  const red = redact(ctx).value
  return red !== ctx && new RegExp(`${quote}[^${quote}\\n]*<REDACTED>[^${quote}\\n]*${quote}$`).test(red)
}

/**
 * Does the line hold a quoted literal that `redact` changes and that is no reference or placeholder? Each literal is read with
 * the 80 characters before it, a long one also around each secret word inside it, so a minified line stays linear.
 */
function hasSecretLiteral(file, text) {
  if (!KEYWORDS.test(text)) return false
  const manifest = posix.basename(file) === 'package.json'
  for (const m of text.matchAll(QUOTED)) {
    const value = m[0].slice(1, -1)
    if (!value || REFERENCE.test(value) || PLACEHOLDER.test(value) || (manifest && VERSION_SPEC.test(value))) continue
    const before = text.slice(Math.max(0, m.index - 80), m.index)
    if (isName(before, value)) continue
    if (redactsLiteral(before, m[0][0], value.slice(0, 200))) return true
    if (value.length > 200 && [...value.matchAll(new RegExp(KEYWORDS, 'gi'))].some((k) => redactsLiteral('', m[0][0], value.slice(Math.max(0, k.index - 80), k.index + 200)))) return true
  }
  return false
}

/** The secret hits of any file; `prefix`: a provider key. `prose` (docs, lockfiles, binaries) is judged by key prefix alone. @param {string} file @param {Line[]} lines */
function secretLines(file, lines, prose = isDoc(file) || LOCKFILE.test(file)) {
  return lines.filter(({ text }) => KEY_PREFIX.test(text) || (!prose && !COMMENT_LINE.test(text) && hasSecretLiteral(file, text)))
    .map(({ line, text }) => ({ ...hit('SEC-SECRET', file, line, 'secret literal in code', 'read it from env or the secret store, rotate the exposed value'), prefix: KEY_PREFIX.test(text) }))
}

/**
 * SEC-SECRET: a key with a fixed provider prefix in any file, or in code a quoted string literal that `redact` changes. `redact`
 * alone flags `password = process.env.X` and misses a bare `'sk_live_…'`, so it counts only when it cut inside quotes.
 * Only test, fixture and agent-folder files are skipped. shortcut: a comment line is not read by `redact`, and a custom key
 * format with no secret word on its line slips through.
 * @param {string} file @param {Line[]} lines
 */
export function secretRule(file, lines) {
  return secretReads(file) ? secretLines(file, lines) : []
}

// ---------------------------------------------------------------- b: server secret behind a public prefix

const PUBLIC_ENV = /(?<![A-Z0-9_])(?:NEXT_PUBLIC|NUXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|GATSBY|PLASMO_PUBLIC|PUBLIC)_[A-Z0-9_]+/g
const SERVER_ONLY = /SERVICE_?ROLE|SECRET|PRIVATE|PASSWORD|DATABASE_URL/ // never public, whatever else the name says
const KEYED = /(?:(?:^|_)KEY|(?:API|ACCESS|AUTH)KEY|TOKEN)S?(?=_|$)/
// The complete names of keys made for the browser: anon, publishable, maps, the Firebase web key and a public key.
const PUBLIC_NAME = /^PUBLIC_KEY(?:_[A-Z0-9]+)?$|^(?:NEXT_PUBLIC|NUXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|GATSBY|PLASMO_PUBLIC|PUBLIC)_(?:[A-Z0-9]+_)*(?:ANON_KEY|PUBLISHABLE(?:_DEFAULT)?_KEY|PUBLIC_KEY|(?:MAPS(?:_API)?|FIREBASE_API)_KEY)$/

/** SEC-CLIENT-SECRET: a public-prefix env name (readable by every visitor) that holds a secret, key or token. @param {string} file @param {Line[]} lines */
export function clientSecretRule(file, lines) {
  if (!readable(file)) return []
  return lines.filter(({ text }) => [...text.matchAll(PUBLIC_ENV)].some(([n]) => SERVER_ONLY.test(n) || (KEYED.test(n) && !PUBLIC_NAME.test(n))))
    .map(({ line }) => hit('SEC-CLIENT-SECRET', file, line, 'server-only key behind a public env prefix', 'rename it without the public prefix and read it only on the server'))
}

// ---------------------------------------------------------------- c: row level security

/** [{line, end, sql}]: the statements of SQL lines; comments are blanked, a `;` inside a string, a quoted name or a $$ body does not end one. @param {Line[]} lines */
export function sqlStatements(lines) {
  const out = []
  let cur = ''
  let at = 0
  let block = false
  let quote = ''
  let dollar = ''
  for (const { line, text } of lines) {
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      const rest = text.slice(i)
      let m
      if (block) { if (rest.startsWith('*/')) { block = false; i++ } continue }
      if (dollar) { if (rest.startsWith(dollar)) { cur += dollar; i += dollar.length - 1; dollar = '' } else cur += c; continue }
      if (quote) { cur += c; if (c === quote) quote = ''; continue }
      if (rest.startsWith('--')) break
      if (rest.startsWith('/*')) { block = true; i++; continue }
      if (c === "'" || c === '"') quote = c
      else if (c === '$' && (m = /^\$\w*\$/.exec(rest))) { dollar = m[0]; cur += m[0]; i += m[0].length - 1; continue }
      if (c === ';') { if (cur.trim()) out.push({ line: at, end: line, sql: cur.trim() }); cur = ''; at = 0; continue }
      if (!at && /\S/.test(c)) at = line
      cur += c
    }
    cur += '\n'
  }
  if (cur.trim()) out.push({ line: at, end: lines.at(-1).line, sql: cur.trim() })
  return out
}

// A table name as written: quoted or not, with its schema. A quoted name keeps its case, an unquoted one is lowercased.
const IDENT = '(?:"(?:[^"]|"")+"|[A-Za-z_\\u0080-\\uffff][\\w$\\u0080-\\uffff]*)'
const TABLE = `(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})(?![\\w$"\\u0080-\\uffff]|\\s*\\.)`
const CREATE_TABLE = new RegExp(`^create\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${TABLE}`, 'i')
const ENABLE_RLS = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${TABLE}\\s*\\*?\\s+enable\\s+row\\s+level\\s+security\\b`, 'i')
const ident = (s) => (s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase())
/** The table of a TABLE match when it is in the public schema, else null. */
const publicTable = (m) => (m && (m[1] === undefined || ident(m[1]) === 'public') ? ident(m[2]) : null)
// The clauses alone: what a string, a quoted name or a function body says is no clause.
const clauses = (s) => s.replace(/(\$\w*\$)[\s\S]*?\1|"(?:[^"]|"")*"|'(?:[^']|'')*'/g, ' "" ')

// MySQL has no row level security. Only forms PostgreSQL refuses to parse count, so no PostgreSQL table gets past the rule:
// `create table a like b` (PostgreSQL needs parentheses around LIKE) and an `engine =` option after the columns.
const mysqlTable = (m, s) => /^\s*like\b|\)\s*engine\s*=/i.test(clauses(s.slice(m[0].length)))

/**
 * SEC-RLS over the SQL of one diff: each new table in the public schema enables RLS in the same diff; a policy is open
 * (`using (true)` or `with check (true)`) only as `for select … using (true)`, an intended public read; `security definer`
 * needs `set search_path`. A table only MySQL can create is skipped. With `full` (file → all its lines) the statement around
 * an added line is judged, so a clause added to an existing statement counts.
 * @param {Record<string, Line[]>} sql file → added lines @param {Record<string, Line[]>} [full]
 */
export function rlsRule(sql, full = {}) {
  const all = Object.entries(sql).filter(([f]) => readable(f)).map(([file, lines]) => {
    const fresh = new Map(lines.map((l) => [l.line, l.text]))
    const st = sqlStatements(full[file] ?? lines).map((s) => {
      const added = []
      for (let n = s.line; n <= s.end; n++) if (fresh.has(n)) added.push(fresh.get(n))
      return { ...s, added, header: fresh.has(s.line) }
    })
    return { file, st }
  })
  const enabled = new Set()
  for (const { st } of all) for (const s of st) if (s.added.length) enabled.add(publicTable(ENABLE_RLS.exec(s.sql)))
  const out = []
  for (const { file, st } of all) for (const [i, { line, sql: s, added, header }] of st.entries()) {
    if (!added.length) continue
    const touches = (re) => header || added.some((t) => re.test(t))
    const bare = clauses(s)
    const m = CREATE_TABLE.exec(s)
    const table = publicTable(m)
    if (table !== null) {
      // an enable further down the same file protects it too: the change may have touched only the table's first line
      if (header && !mysqlTable(m, s) && !enabled.has(table) && !st.slice(i + 1).some((x) => publicTable(ENABLE_RLS.exec(x.sql)) === table)) out.push(hit('SEC-RLS', file, line, `table ${m[2]} has no row level security`, 'add "alter table … enable row level security" and a policy in the same change'))
    } else if (/^(?:create|alter)\s+policy\b/i.test(s)) {
      const cmd = /\bfor\s+(select|insert|update|delete|all)\b/i.exec(bare)?.[1].toLowerCase() ?? 'all'
      const open = /\bwith\s+check\s*\(\s*true\s*\)/i.test(bare) || (cmd !== 'select' && /\busing\s*\(\s*true\s*\)/i.test(bare))
      if (open && touches(/\btrue\b|\bfor\s+(?:insert|update|delete|all)\b/i)) out.push(hit('SEC-RLS', file, line, 'policy lets every row through (true)', 'check the owner or tenant, for example auth.uid() = user_id; only `for select … using (true)` may be open'))
    } else if (/^(?:create\s+(?:or\s+replace\s+)?|alter\s+)function\b/i.test(s) && /\bsecurity\s+definer\b/i.test(bare) && !/\bset\s+search_path\b/i.test(bare) && touches(/\bdefiner\b/i)) {
      out.push(hit('SEC-RLS', file, line, 'security definer function without set search_path', 'add `set search_path = \'\'` and schema-qualify the names'))
    }
  }
  return out
}

// ---------------------------------------------------------------- d: CI workflow

const CI_FILE = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)\.gitlab-ci\.ya?ml$/
const ciReads = (file) => CI_FILE.test(file) && !TEST_FILE.test(file)
const COMMENT = /^\s*#/
const EVENT_TEXT = /\$\{\{(?:(?!\}\}).)*\bgithub\.(?:head_ref\b|event\.(?!(?:\w+\.)*(?:number|id|action|sha|type|draft)\s*\}\}))/
const RUN_KEY = /^(\s*)(-\s+)?(?:run|script):[ \t]*(.*)$/
const WRITE_ALL = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?permissions["']?\s*:\s*["']?write-all\b/

/** The numbers of the lines that sit in a `run:` (or github-script `script:`) step of `entries`. */
function runLines(entries) {
  const set = new Set()
  let block = null // the column of the key whose block scalar is open
  for (const { line, text } of entries) {
    if (block !== null) {
      if (!text.trim() || text.length - text.trimStart().length > block) { set.add(line); continue }
      block = null
    }
    const m = RUN_KEY.exec(text)
    if (!m) continue
    const col = m[1].length + (m[2]?.length ?? 0)
    if (/^[|>][+-]?\d*\s*(#.*)?$/.test(m[3])) block = col
    else set.add(line)
  }
  return set
}

/**
 * SEC-CI: `pull_request_target`, `permissions: write-all`, and event text (title, body, branch name…) interpolated into a shell step.
 * @param {string} file @param {Line[]} lines @param {string} [full] the whole file, to know which added lines are in a `run:` block
 * shortcut: without `full` an added line inside an older `run:` block is missed; the gate reads the file from disk.
 */
export function ciRule(file, lines, full) {
  if (!ciReads(file)) return []
  const whole = full === undefined ? lines : full.split(/\r?\n/).map((text, i) => ({ line: i + 1, text }))
  const run = runLines(whole)
  const code = whole.filter((l) => l.text.trim() && !COMMENT.test(l.text))
  const out = []
  for (const { line, text } of lines) {
    if (COMMENT.test(text)) continue
    if (/(?<![\w-])pull_request_target(?![\w-])/.test(text)) out.push(hit('SEC-CI', file, line, 'pull_request_target runs with secrets on a pull request', 'use the pull_request trigger; never check out or run the pull request code with secrets'))
    // the value may sit alone on the line under `permissions:`
    const below = /^\s*["']?write-all["']?\s*(?:#.*)?$/.test(text) && /^\s*["']?permissions["']?\s*:\s*(?:#.*)?$/.test(code[code.findIndex((l) => l.line === line) - 1]?.text ?? '')
    if (below || WRITE_ALL.test(text)) out.push(hit('SEC-CI', file, line, 'permissions: write-all gives every step a full write token', 'grant only the scopes the job needs, for example `contents: read`'))
    if (run.has(line) && EVENT_TEXT.test(text)) out.push(hit('SEC-CI', file, line, 'event text is interpolated into a shell step', 'pass it through env (`env: TITLE: ${{ … }}`) and read "$TITLE" in the script'))
  }
  return out
}

// ---------------------------------------------------------------- e: dependencies

/** The popular packages a look-alike name may not sit one edit from. */
export const POPULAR = [...new Set(`react react-dom react-router react-router-dom react-redux redux rxjs lodash underscore ramda immutable express
  koa fastify axios request got superagent node-fetch chalk colors commander yargs minimist inquirer ora debug winston pino moment dayjs date-fns
  luxon async bluebird uuid dotenv cors helmet morgan compression body-parser cookie-parser express-session multer passport jsonwebtoken bcrypt
  bcryptjs nodemailer mongoose mongodb redis ioredis knex sequelize prisma typeorm stripe openai firebase graphql webpack rollup vite vitest esbuild
  parcel gulp grunt typescript tslib eslint prettier jest mocha chai sinon supertest cypress puppeteer playwright nodemon ts-node tsx husky
  lint-staged concurrently cross-env rimraf mkdirp glob fs-extra chokidar semver tailwindcss postcss autoprefixer sass next nuxt gatsby svelte
  angular jquery bootstrap socket.io socket.io-client three chart.js leaflet classnames prop-types zod formik styled-components cheerio
  handlebars ejs marked validator core-js lru-cache readable-stream through2 object-assign isarray inherits safe-buffer
  http-proxy-middleware apollo-server langchain @babel/core @babel/preset-env @types/node @types/react @angular/core @nestjs/core
  @prisma/client @anthropic-ai/sdk @supabase/supabase-js`.split(/\s+/))].filter((n) => n.length >= 4)

/** Is `a` one edit (insert, delete, substitute, swap of two neighbours) from `b`? A name is not one edit from itself. */
export function oneEdit(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const [x, y] = [a.slice(i), b.slice(i)]
  if (x.length === y.length) return x.slice(1) === y.slice(1) || (x.length > 1 && x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2))
  return (x.length > y.length ? x.slice(1) === y : y.slice(1) === x)
}

const NAME = /^(?:@[\w.~-]+\/)?[\w~][\w.~-]*$/ // an npm package name; one that starts with `-` would be read as an option by `npm view`
const DEP_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies']
const MIN_AGE_MS = 30 * 86_400_000
const LOOKUP_PARALLEL = 8
const LOOKUP_MS = 15_000
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']

/** The registry name a spec installs, or null for a source that is not the registry (workspace, file, link, git, URL). */
function registryName(name, spec) {
  const s = String(spec)
  if (s.startsWith('npm:')) return s.slice(4).replace(/(?<=.)@[^@]*$/, '')
  return /^(?:workspace|file|link|portal|patch|git|github|gitlab|bitbucket|https?):|^git\+|^[\w.-]+\/[\w.-]+$/.test(s) ? null : name
}

const specsOf = (pkg) => DEP_KEYS.flatMap((k) => Object.entries(pkg?.[k] ?? {}))
const sorted = (entries) => JSON.stringify(entries.map(([n, s]) => `${n}@${s}`).sort())
const parse = (text) => { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null } catch { return null } }
const isManifest = (f) => posix.basename(f) === 'package.json' && !/(^|\/)node_modules\//.test(f) && !TEST_FILE.test(f) && !AGENT_DIRS.test(f)

// The reason of a failed lookup goes into the MR, so it holds an error code only: npm's own text can name a registry or proxy
// URL with its password, and a local error names a path with the user's name.
const NPM_CODE = /(npm (?:error|ERR!) code |"code":\s*")(E[A-Z0-9_]{2,39}|[A-Z]+(?:_[A-Z]+)+)\b/
const lookupFailed = (why) => Object.assign(new Error(why), { public: true })

/**
 * The default lookup: `npm view <name> time.created name --json` on the scrubbed env, from an empty folder (a repo `.npmrc` cannot
 * pick the registry), 15 s. → {created} | null (the registry says E404). Throws on any other failure: not checked, not a hit.
 * `seen` keeps the answers: share one only within a run, because the registry changes.
 */
export function npmLookup(run, seen = new Map()) {
  const view = async (name) => {
    const dir = mkdtempSync(join(tmpdir(), 'ardhan-npm-'))
    try {
      const argv = ['npm', 'view', name, 'time.created', 'name', '--json']
      const r = await run(process.platform === 'win32' ? ['cmd', '/d', '/s', '/c', ...argv] : argv, { cwd: dir, timeoutMs: LOOKUP_MS, scrub: true })
      const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
      if (r.timedOut) throw lookupFailed(`timed out after ${LOOKUP_MS / 1000} s`)
      let answer = null
      if (r.code !== 0) {
        if (!/\bE404\b|404 Not Found/.test(out)) {
          const [, said, code] = NPM_CODE.exec(out) ?? []
          throw lookupFailed(`npm view exited ${r.code}${code ? `: ${said.startsWith('"') ? `"code": "${code}"` : `npm error code ${code}`}` : ''}`)
        }
      } else {
        const v = parse(r.stdout)
        const created = typeof v === 'string' ? v : v?.['time.created']
        if (!created) throw lookupFailed('npm view gave no creation date')
        answer = { created }
      }
      seen.set(name, answer)
      return answer
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  return async (name) => {
    if (seen.has(name)) return seen.get(name)
    try { return await view(name) } catch (e) { throw e.public ? e : lookupFailed(`npm view could not run (${e?.code ?? 'error'})`) }
  }
}

/** The nearest lockfile of a package.json (one the change deleted still counts), or null when no folder up to the root has one. */
function lockfileOf(file, changed, there) {
  for (let d = posix.dirname(file); ; d = posix.dirname(d)) {
    const lock = LOCKFILES.map((l) => posix.join(d, l)).find((p) => there(p) || changed.has(p))
    if (lock) return lock
    if (d === '.' || d === '/') return null
  }
}

/**
 * The names of the repo's own packages: a dependency on a sibling workspace installs from the repo, not from npm.
 * `tracked`: of an MR, where a manifest git does not track was generated and is no workspace of the change.
 */
async function ownNames(run, cwd, tracked) {
  const r = await git(run, cwd, ['ls-files', '-z', '--cached', ...(tracked ? [] : ['--others', '--exclude-standard']), '--', ':(glob)**/package.json'])
  const names = await Promise.all(r.stdout.split('\0').filter((f) => f && isManifest(f)).map(async (f) => parse((await readConfined(cwd, f)).text)?.name))
  return new Set(names.filter(Boolean))
}

/** Each name asked once, `LOOKUP_PARALLEL` at a time. → Map name → answer; a name that got none has no entry, and a note says why. */
async function lookupAll(names, lookup, note) {
  const answers = new Map()
  for (let i = 0; i < names.length; i += LOOKUP_PARALLEL) {
    const batch = names.slice(i, i + LOOKUP_PARALLEL)
    await Promise.all(batch.map(async (n) => {
      try { answers.set(n, await lookup(n)) } catch (e) { note(String(e?.message ?? e).split('\n')[0].slice(0, 160)) }
    }))
    // a whole batch failed: the registry is not answering, and each further name would wait out its timeout
    const left = names.length - i - batch.length
    if (left && !batch.some((n) => answers.has(n))) { note(`${left} more names were not looked up`); break }
  }
  return answers
}

/**
 * SEC-DEP over the changed package.json files: a name new to the deps must exist on npm, be 30 days old and not sit one edit from
 * a popular name; deps that changed need the lockfile to change with them. `files`: see `securityHits`.
 * @returns {Promise<{hits: Hit[], notes: string[], read: {manifests: number, packages: number}}>} `read`: see `securityHits`.
 */
export async function depRule({ run, cwd, base, added, lookup, files: only }) {
  const hits = []
  const notes = []
  const read = { manifests: 0, packages: 0 }
  const note = (why) => { const n = `dependency check: not checked (${clean(why)})`; if (!notes.includes(n)) notes.push(n) }
  const known = base && (await git(run, cwd, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])).code === 0
  // every changed path: `added` holds `+` lines only, so a manifest or lockfile edit that just deletes lines is not in it
  const changed = new Set(known ? (await gitText(run, cwd, 'diff', ['--name-only', '--no-renames', '-z', base])).split('\0').filter((f) => f && (!only || only.has(f))) : [])
  const files = [...new Set([...Object.keys(added), ...changed])].filter(isManifest)
  if (!files.length) return { hits, notes, read }
  if (!known) { note('no base commit to compare with'); return { hits, notes, read } }
  const own = await ownNames(run, cwd, Boolean(only))
  let there = (p) => existsSync(join(cwd, p))
  if (only) { // a lockfile on disk that git does not track was not written by the change
    const r = await git(run, cwd, ['ls-files', '-z', '--', ...LOCKFILES.map((l) => `:(glob)**/${l}`)])
    if (r.code !== 0) throw new Error(`git ls-files failed (exit ${r.code})`)
    const tracked = new Set(r.stdout.split('\0'))
    there = (p) => tracked.has(p)
  }
  const asks = [] // {real, bad}: the names npm has to answer for
  for (const file of files) {
    const { text, why } = await readConfined(cwd, file)
    if (why === 'gone') continue // a deleted manifest adds no dependency
    if (why) { hits.push(unscanned('SEC-DEP', file, why)); continue }
    const head = parse(text)
    const at = await git(run, cwd, ['cat-file', '-e', `${base}:${file}`])
    const was = at.code === 0 ? parse((await git(run, cwd, ['show', `${base}:${file}`])).stdout) : {}
    if (!head || !was) { note(`${notePath(file)} is not readable JSON`); continue }
    read.manifests++
    const lines = added[file] ?? []
    const first = lines[0]?.line ?? 1
    const lock = lockfileOf(file, changed, there)
    // section by section: a move between sections is a change; yarn.lock records no sections, so a pure move cannot change it
    const moved = DEP_KEYS.some((k) => sorted(Object.entries(head[k] ?? {})) !== sorted(Object.entries(was[k] ?? {})))
    const stale = lock?.endsWith('yarn.lock') ? sorted(specsOf(head)) !== sorted(specsOf(was)) : moved
    if (lock && stale && !changed.has(lock) && !added[lock]) hits.push({ ...hit('SEC-DEP', file, first, `dependencies changed but ${lock} did not`, 'run the install that updates the lockfile and change both'), major: true, fileLevel: true })
    // what the registry served this manifest before: a version bump asks nothing, a new alias target does
    const before = new Set(specsOf(was).map(([name, spec]) => registryName(name, spec)))
    for (const [name, spec] of specsOf(head)) {
      const real = registryName(name, spec)
      if (!real || before.has(real) || (real === name && own.has(name))) continue
      const line = lines.find((l) => l.text.includes(JSON.stringify(name)))?.line ?? first
      const bad = (what, fix) => hits.push(hit('SEC-DEP', file, line, what, fix))
      if (!NAME.test(real)) { bad('dependency name is not a valid npm name', 'use the real package name'); continue }
      const twin = !POPULAR.includes(real) && POPULAR.find((p) => oneEdit(real, p))
      if (twin) { bad(`dependency "${real}" is one edit from the popular package "${twin}"`, `check the name; use "${twin}" if that was meant`); continue }
      if (!KEY_PREFIX.test(real)) asks.push({ real, bad }) // a key as a name is SEC-SECRET's hit, and is never sent to the registry
    }
  }
  const answers = await lookupAll([...new Set(asks.map((a) => a.real))], lookup, note)
  read.packages = answers.size
  for (const { real, bad } of asks) {
    if (!answers.has(real)) continue
    const answer = answers.get(real)
    if (answer === null) bad(`dependency "${real}" is not on npm`, 'a model may have invented the name; use a package that exists')
    else if (Number.isNaN(Date.parse(answer?.created))) note(`no creation date for ${real}`)
    else if (Date.now() - Date.parse(answer.created) < MIN_AGE_MS) bad(`dependency "${real}" is under 30 days old on npm`, 'pick an established package, or have a person vet this one')
  }
  return { hits, notes, read }
}

// ---------------------------------------------------------------- the push guard

/** The commits HEAD of `cwd` has and the remote does not → [{commit, message, diff}]; throws when they cannot be read. */
export async function outgoingLog(run, cwd, exclude = []) {
  const read = (merges) => gitText(run, cwd, 'log', ['-p', '--root', ...DIFF_FLAGS, `--diff-merges=${merges}`, '--format=%x01commit %H%n%B%x01end', 'HEAD', '--not', '--remotes=origin', ...exclude.filter(Boolean)])
  // git before 2.36 cannot show what a resolution added: the whole first-parent diff of a merge is read instead
  const log = await read('remerge').catch((e) => { if (!/diff-merges/.test(e.message)) throw e; return read('first-parent') })
  return log.split(/^\x01commit /m).slice(1).map((chunk) => {
    const end = chunk.indexOf('\x01end')
    return { commit: chunk.slice(0, 10), message: chunk.slice(0, end), diff: chunk.slice(end) }
  })
}

/**
 * Why HEAD of `cwd` may not be pushed, or null. Every commit the remote does not have is read, its message and each line it adds:
 * a secret that a later commit removed would still reach the forge. A merge is read as what its resolution adds. Commits that
 * cannot be read are not pushed. `exclude`: further commits known to be on the remote. `repo`: the project whose home settings
 * file may clear a heuristic hit by its `<commit>:<file>:<line>` (`pushAllow`); a key with a provider prefix is never cleared.
 * shortcut: "on the remote" is its remote-tracking refs, which a local `git update-ref` can fake; ask the remote if that matters.
 */
export async function pushBlocker(run, cwd, exclude = [], repo) {
  let log
  try {
    log = await outgoingLog(run, cwd, exclude)
  } catch (e) {
    return `not pushed: the outgoing commits could not be scanned (${clean(e?.message ?? e).slice(0, 200)})`
  }
  const allow = homePushAllow(repo)
  const found = []
  let clearable = false
  for (const { commit, message, diff } of log) {
    if (KEY_PREFIX.test(message)) found.push(`${commit} (its message)`)
    for (const [file, lines] of Object.entries(parseDiff(diff, { all: true }))) {
      if (TEST_FILE.test(file)) continue
      const binary = lines.some((l) => l.text.includes('\0')) // key prefixes only
      for (const h of secretLines(file, lines, binary || undefined)) {
        const id = `${commit}:${clean(file)}:${h.line}`
        if (!h.prefix && allow.has(id)) continue
        clearable ||= !h.prefix
        found.push(id)
      }
    }
  }
  if (!found.length) return null
  const how = clearable ? `. A hit that is no secret and no provider key can be cleared: add it to "pushAllow" (a list) in ~/.ardhan/projects/${repo ? basename(repo) : '<repo>'}.json` : ''
  return `not pushed: ${found.length} secret(s) in commits the remote does not have: ${found.slice(0, 5).join(', ')}. The commits stay local: rotate the value, remove it from the branch history, then push again${how}`
}

// ---------------------------------------------------------------- the gate

// The five rules in the order of the table. `reads`: the files a rule judges, for its count and for a file nobody could read.
// `inputs`: the files its verdict rests on, when that is more.
const CHECKS = [
  { rule: 'SEC-SECRET', name: 'No secret in the code', reads: secretReads },
  { rule: 'SEC-CLIENT-SECRET', name: 'No secret in the client bundle', reads: readable },
  { rule: 'SEC-RLS', name: 'No open database table', reads: (f) => /\.sql$/i.test(f) && readable(f) },
  { rule: 'SEC-CI', name: 'Safe CI workflows', reads: ciReads },
  { rule: 'SEC-DEP', name: 'Safe dependencies', reads: isManifest, inputs: (f) => isManifest(f) || LOCKFILES.includes(posix.basename(f)) },
]
const ruleReads = Object.fromEntries(CHECKS.map((c) => [c.rule, c.reads]))

/**
 * Every rule on the lines added since `base`. → {hits, notes, read, binary}: the hits, notes for what could not be checked (a registry
 * that did not answer gives a note and no hit), and what each rule read: files by rule id (SEC-DEP: package.json files), and
 * `packages`, the new names npm answered for; `binary`: the changed files left out for a NUL, pictures aside. A file the checks need and cannot read is an `unscanned` hit (`unread`: no rule saw
 * any of it); a diff they cannot read whole throws. `files`: the paths of the change (an MR's). Then nothing else in the worktree
 * counts, so a file that was written or rewritten there since (by the project's checks) neither hits nor passes for the change's
 * lockfile.
 * @param {{run: Function, cwd: string, base?: string, added?: Record<string, Line[]>, files?: string[], lookup?: (name: string) => Promise<{created: string|number}|null>, seen?: Map<string, object|null>}} p
 * @returns {Promise<{hits: Hit[], notes: string[], read: Record<string, number>, binary: string[]}>}
 */
export async function securityHits({ run, cwd, base, added, files, lookup, seen }) {
  added ??= await addedLines(run, cwd, base)
  lookup ??= npmLookup(run, seen)
  const only = files && new Set(files)
  const missing = [] // a path the list lacks is said, never dropped in silence
  // the unread list is of untracked files, which are never part of an MR: it goes too
  if (only) {
    for (const file of Object.keys(added)) if (!only.has(file)) missing.push(`security checks: not checked (${notePath(file)}: not in the MR's list of changed files)`)
    added = Object.fromEntries(Object.entries(added).filter(([file]) => only.has(file)))
  }
  const hits = (added[UNREAD] ?? []).filter((u) => !TEST_FILE.test(u.file)).map((u) => ({ ...unscanned('SEC-SECRET', u.file, u.why), unread: true }))
  const read = Object.fromEntries(CHECKS.map((c) => [c.rule, 0]))
  const sql = {}
  const full = {}
  const unjudged = new Set() // MR review: added lines alone would post a finding the rest of an unread file may answer
  for (const [file, lines] of Object.entries(added)) {
    if (lines.length) for (const c of CHECKS) if (c.reads(file)) read[c.rule]++ // an empty new file has no added line to read
    hits.push(...secretRule(file, lines), ...clientSecretRule(file, lines))
    const isSql = ruleReads['SEC-RLS'](file)
    const isCi = ruleReads['SEC-CI'](file)
    if (!isSql && !isCi) continue
    const { text, why } = await readConfined(cwd, file)
    if (why && why !== 'gone') {
      hits.push(unscanned(isSql ? 'SEC-RLS' : 'SEC-CI', file, why))
      if (only) unjudged.add(file)
    }
    if (isSql) {
      sql[file] = lines
      if (text !== undefined) full[file] = text.split(/\r?\n/).map((t, i) => ({ line: i + 1, text: t }))
    } else if (!unjudged.has(file)) hits.push(...ciRule(file, lines, text))
  }
  hits.push(...rlsRule(sql, full).filter((h) => !unjudged.has(h.file))) // its added `enable` lines still count for other files
  // an MR review posts what was confirmed: a dependency check that fails is a note there, and still stops a build run
  const dep = await depRule({ run, cwd, base, added, lookup, files: only }).catch((e) => {
    if (!only) throw e
    return { hits: [], notes: [`dependency check: not checked (${clean(e?.message ?? e)})`] }
  })
  hits.push(...dep.hits)
  read['SEC-DEP'] = dep.read?.manifests ?? 0
  read.packages = dep.read?.packages ?? 0
  const binary = (added[BINARY] ?? []).filter((f) => !PICTURE.test(f) && !BUILD_CACHE.test(f))
  return { hits, notes: [...missing, ...dep.notes], read, binary }
}

/**
 * `securityHits` as repair items and table rows. `uncommitted`: the paths of the worktree that differ from HEAD; a row that rests
 * on one is not checked for the commit. The items stay as the worktree is. The `uncommitted` it returns are those that count.
 */
export async function securityGate({ uncommitted = [], ...p }) {
  const { hits, notes, read, binary } = await securityHits(p)
  const differs = uncommitted.filter((f) => secretReads(f) && !PICTURE.test(f) && !BUILD_CACHE.test(f))
  return { items: hits.map(itemOf), notes, checks: securityRows(hits, notes, read, { binary, uncommitted: differs }), uncommitted: differs }
}

// ---------------------------------------------------------------- what ran, for the MR and the proof page

const DEP_NOTE = /^dependency check: not checked \(([\s\S]*)\)$/

/**
 * One row per rule of a `securityHits` result: {rule, result: 'passed'|'found'|'none'|'not-checked', read, packages?, found?, why?}.
 * It passes only when the rule read something and nothing was left unread. A row never holds the text of a hit.
 */
export function securityRows(hits, notes, read, { binary = [], uncommitted = [] } = {}) {
  return CHECKS.map(({ rule, reads, inputs = reads }) => {
    const found = hits.filter((h) => h.rule === rule && !h.unscanned).length
    const why = [
      ...hits.filter((h) => h.unscanned && (h.rule === rule || (h.unread && reads(h.file)))).map((h) => `${notePath(h.file)}: ${h.unscanned}`),
      ...notes.flatMap((n) => { const dep = DEP_NOTE.exec(n); return !dep ? [n] : rule === 'SEC-DEP' ? [dep[1]] : [] }),
      // SEC-DEP reads its manifests whole and says itself which one it could not parse
      ...(rule === 'SEC-DEP' ? [] : binary.filter(reads).map((f) => `${notePath(f)}: binary or UTF-16, not read`)),
      ...uncommitted.filter(inputs).map((f) => `${notePath(f)}: differs from the commit`),
    ].join('; ').slice(0, 300)
    const count = read[rule] ?? 0
    const result = found ? 'found' : why ? 'not-checked' : count ? 'passed' : 'none'
    return { rule, result, read: count, ...(rule === 'SEC-DEP' && { packages: read.packages ?? 0 }), ...(found && { found }), ...(why && { why }) }
  })
}

const RESULTS = { passed: 'passed', found: 'found something', none: 'nothing to check', 'not-checked': 'not checked' }
const short = (sha) => String(sha).slice(0, 8)
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`

function checkProof(row, base, head) {
  const span = `${base ? `since ${short(base)}, ` : ''}at ${short(head)}`
  const dep = row.rule === 'SEC-DEP'
  const read = dep ? `read ${count(row.read, 'package.json file')} and looked up ${count(row.packages, 'new package')} on npm` : `read the added lines of ${count(row.read, 'file')}`
  if (row.result === 'found') return `${count(row.found, 'hit')}${row.why ? `, also not checked: ${row.why}` : ''}; ${read} ${span}`
  if (row.result === 'not-checked') return `${row.why}; ${span}`
  if (row.result === 'none') return `${dep ? 'no changed package.json left to read' : 'no added line in a file it reads'} ${span}`
  return `${read} ${span}`
}

function reviewerRow(reviewer, head) {
  const row = (result, proof) => ({ check: 'Security reviewer', result, proof })
  const { result, judged, open, minor, why } = reviewer ?? {}
  const answered = result === 'passed' || result === 'found'
  if (!head || reviewer?.head !== head) {
    const last = answered ? `last judged at ${short(judged)}` : reviewer?.head && `last recorded at ${short(reviewer.head)}`
    return row('not checked', last ? `${last}, not at ${head ? short(head) : 'the shipped commit'}` : 'no record for this commit')
  }
  if (result === 'not-needed') return row('not needed', `the change touches no risky path or code, at ${short(head)}`)
  if (!answered) return row('not checked', why ? `${why}, at ${short(head)}` : `needed, but no answer was recorded at ${short(head)}`)
  const at = `judged ${short(judged)}${judged === head ? '' : `; still stands at ${short(head)}`}`
  const minors = minor ? `; ${count(minor, 'minor finding')} open` : ''
  return result === 'passed' ? row('passed', `${at}${minors}`) : row('open findings', `${count(open, 'open finding')}, ${at}${minors}`)
}

/**
 * The table of the run record's `security` for the commit `head`: [{check, result, proof}], each on one line, or null when the run
 * has no such record. A result read at another commit is not checked for this one; a missing row is never passed. A reviewer
 * verdict that Ardhan's own rule keeps is recorded for the newer commit by the engine (`head`, with `judged` the commit it read).
 */
export function securityTable(security, head) {
  if (!Array.isArray(security?.checks)) return null
  const current = Boolean(head) && security.head === head
  const rows = CHECKS.map(({ rule, name }) => {
    const check = `${name} (${rule})`
    const row = security.checks.find((r) => r?.rule === rule)
    if (!current) return { check, result: 'not checked', proof: security.head ? `last read at ${short(security.head)}, not at ${head ? short(head) : 'the shipped commit'}` : 'no record for this commit' }
    if (!row || !Object.hasOwn(RESULTS, row.result)) return { check, result: 'not checked', proof: 'no record for this commit' }
    return { check, result: RESULTS[row.result], proof: checkProof(row, security.base, head) }
  })
  return [...rows, reviewerRow(security.reviewer, head)].map((r) => ({ ...r, proof: r.proof.replace(/[\s\p{Cc}]+/gu, ' ') }))
}

