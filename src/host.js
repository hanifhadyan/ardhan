// Host-neutral wiring for every host that is not DeepSeek Harness (Hermes, Claude Code, Codex, a terminal): config,
// the model catalog, the CLI agent backend and the Engine. bin/ardhan.mjs is the command line on top of it; the host
// plugins (hooks, skills, MCP) call that command.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { learnCommand, nodeRunner } from './proc.js'
import { atomicWrite, mergeTodos, SKIP_SAVE, Store, todoItem } from './store.js'
import { doingOf, rootsOf } from './board.js'
import { Engine } from './engine.js'
import { takeLock, releaseLock } from './lock.js'
import { DEFAULT_ROLES, resolveRoles, roleOptions } from './models.js'
import { cliAgentBackend, HERMES_PROVIDER } from './cli-agents.js'
import { detectRtk } from './style.js'
import { actionsOf, plain, splitLearn } from './phone.js'
import { orcaCards } from './orca.js'
import { useTempDir } from './temp.js'

export const HOSTS = ['hermes', 'claude-code', 'codex', 'terminal']

/** ~/.ardhan unless ARDHAN_HOME says otherwise (DeepSeek Harness keeps its own ~/.dsh/ardhan). */
export function hostHome() {
  if (!process.env.ARDHAN_HOME) process.env.ARDHAN_HOME = join(homedir(), '.ardhan')
  mkdirSync(process.env.ARDHAN_HOME, { recursive: true })
  return process.env.ARDHAN_HOME
}

/**
 * ~/.ardhan/config.json (all optional): { host, harness: {claude, codex}, exe: {claude, codex, hermes}, roles,
 * catalog: {claude: [...], codex: [...]}, notify: {command: [argv...]} or {outbox: true}, style, orca: true, selfImprove: true,
 * tempDir: "<absolute folder>" }.
 * `tempDir`: `<tempDir>/ardhan-tmp` is the temp folder of Ardhan and of everything it starts (temp.js). Without it, on Windows,
 * `<drive of Ardhan's repository>\tmp\ardhan-tmp` is, when that drive is not the drive of the system temp folder. The system temp
 * folder stays on the same drive, on other platforms, and for a repository that is on a \\server\share, is the drive root or lies
 * in `<drive>\tmp`. `tempDir` always wins.
 * `orca: true` (only `true`) gives each run's worktree an Orca card and a progress tab (orca.js).
 * `selfImprove: true` (only `true`) lets Ardhan fix its own code and push it without asking (self.js).
 */
export function loadConfig(dir = hostHome()) {
  const p = join(dir, 'config.json')
  if (!existsSync(p)) return {}
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch (e) { throw new Error(`${p}: ${e.message}`) }
}

/** The state of config.json as a hash ('' and a missing file are the same): what a change was based on. */
export function configRevision() {
  const p = join(hostHome(), 'config.json')
  return createHash('sha256').update(existsSync(p) ? readFileSync(p) : '').digest('hex')
}

/**
 * Set model roles in config.json; every other setting and the user's own roles stay as they are. Refused, with nothing written, when
 * the file is no longer the one `revision` names (`code: 'STALE'`) or a change is not one of roleOptions (`code: 'INVALID'`). The old
 * file is copied to `<home>/backup/` first. A run reads its roles when it starts or resumes, so one in progress is not touched.
 * @param {Record<string, string>} changes role → spec @param {string} revision configRevision() of what the user saw
 * @returns {string|null} the name of the backup file; null when there was no file yet
 */
export function saveRoles(changes, revision) {
  const refuse = (code, message) => { throw Object.assign(new Error(message), { code }) }
  let lock
  try { lock = takeLock('config') } catch (e) { if (e.code) throw e; refuse('STALE', 'another change is being saved') }
  try {
    if (configRevision() !== revision) refuse('STALE', 'the settings changed since they were read')
    const config = loadConfig()
    const { catalog } = loadCatalog(config)
    const entries = changes && typeof changes === 'object' && !Array.isArray(changes) ? Object.entries(changes) : []
    if (!entries.length) refuse('INVALID', 'no change')
    const roles = { ...config.roles }
    for (const [role, spec] of entries) {
      if (!Object.hasOwn(DEFAULT_ROLES, role) || !roleOptions(role, catalog).some((o) => o.spec === spec)) refuse('INVALID', 'not a role and model that can be chosen')
      if (spec === DEFAULT_ROLES[role]) delete roles[role]
      else roles[role] = spec
    }
    const { roles: _, ...rest } = config
    const p = join(hostHome(), 'config.json')
    let backup = null
    let mode = 0o600
    if (existsSync(p)) {
      backup = `config-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
      mkdirSync(join(hostHome(), 'backup'), { recursive: true })
      copyFileSync(p, join(hostHome(), 'backup', backup))
      mode = statSync(p).mode
    }
    atomicWrite(p, `${JSON.stringify(Object.keys(roles).length ? { ...rest, roles } : rest, null, 2)}\n`)
    chmodSync(p, mode)
    return backup
  } finally { releaseLock(lock) }
}

/**
 * The host: --host, ARDHAN_HOST, the environment (HERMES_HOME/HERMES_SESSION_ID, CLAUDECODE/CLAUDE_CODE_ENTRYPOINT,
 * CODEX_HOME/CODEX_SANDBOX), config.host, else terminal. An unknown name from --host, ARDHAN_HOST or config.host throws (config.host too when the
 * environment decides; an explicit --host/ARDHAN_HOST makes config.host irrelevant).
 */
export function detectHost(explicit, config = {}) {
  const named = explicit || process.env.ARDHAN_HOST
  const env = process.env.HERMES_HOME || process.env.HERMES_SESSION_ID ? 'hermes'
    : process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT ? 'claude-code'
    : process.env.CODEX_HOME || process.env.CODEX_SANDBOX ? 'codex' : undefined
  const checked = named || config.host // config.host is checked even when the environment decides, unless a name overrides it
  if (checked && !HOSTS.includes(checked)) throw new Error(`unknown host ${checked} (${HOSTS.join(', ')})`)
  return named || env || config.host || 'terminal'
}

// Known model ids when no live catalog is available. Roles name families (claude/sonnet@latest), so a newer id only
// needs to appear here or in a catalog source to be picked up.
const FALLBACK_CATALOG = {
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  codex: ['gpt-6.1-sol'],
}

/**
 * The model catalog: config.catalog, else Hermes' live provider cache (anthropic, openai-codex), else the fallback.
 * @returns {{catalog: Record<string, string[]>, source: string}}
 */
export function loadCatalog(config = {}) {
  if (config.catalog) return { catalog: { ...FALLBACK_CATALOG, ...config.catalog }, source: 'config.json' }
  const hermesHome = process.env.HERMES_HOME || join(homedir(), '.hermes')
  try {
    const c = JSON.parse(readFileSync(join(hermesHome, 'provider_models_cache.json'), 'utf8'))
    const claude = c.anthropic?.models ?? []
    const codex = (c['openai-codex']?.models ?? []).filter((m) => !/-\d+k$/.test(m)) // long-context variants are not a newer model
    if (claude.length || codex.length) return { catalog: { claude: claude.length ? claude : FALLBACK_CATALOG.claude, codex: codex.length ? codex : FALLBACK_CATALOG.codex }, source: 'hermes provider cache' }
  } catch { /* no hermes cache */ }
  return { catalog: FALLBACK_CATALOG, source: 'built-in list' }
}

/** Latest known quota windows per provider (from Claude's rate-limit events), kept 15 minutes. */
function quotaFile() { return join(hostHome(), 'quota.json') }
export function readQuota(provider) {
  try {
    const q = JSON.parse(readFileSync(quotaFile(), 'utf8'))[provider]
    return q && Date.now() - q.at < 15 * 60_000 ? { windows: q.windows } : undefined
  } catch { return undefined }
}
function writeQuota(provider, windows) {
  let all = {}
  try { all = JSON.parse(readFileSync(quotaFile(), 'utf8')) } catch { /* first */ }
  all[provider] = { windows, at: Date.now() }
  writeFileSync(quotaFile(), JSON.stringify(all))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * The engine's `usage` dependency: the cached quota, else `hermes usage --provider <p> --json` on every host
 * (cached 15 minutes through quota.json). Only a provider with an own HERMES_PROVIDER entry is asked. The refresh runs under
 * a per-provider lock (`<home>/locks/quota-<p>.lock`, shared across processes) and the cache is read again after taking it, so
 * overlapping hosts share one `hermes usage`; a waiter gives up (undefined) after the timeout. Any failure (exit, timeout,
 * bad JSON, unavailable, no windows) is undefined and not cached; never throws. The signal makes nodeRunner kill the whole
 * process group on a timeout.
 * shortcut: a lock error that is not "busy" (unwritable home) runs unlocked, so two hosts may both ask; upgrade if that shows up.
 */
export function quotaUsage({ run, exe, timeoutMs = 15_000 }) {
  const ask = async (provider) => {
    try {
      const r = await run([exe?.hermes || 'hermes', 'usage', '--provider', HERMES_PROVIDER[provider], '--json'], { timeoutMs, signal: AbortSignal.timeout(timeoutMs) })
      if (r.code !== 0 || r.aborted || r.timedOut) return undefined
      const j = JSON.parse(r.stdout)
      if (j?.unavailable_reason || !Array.isArray(j?.windows)) return undefined
      const windows = j.windows
        .filter((w) => w && w.used_percent != null && Number.isFinite(Number(w.used_percent)))
        .map((w) => ({ name: w.label, usedPercent: Number(w.used_percent), resetsAt: Date.parse(w.resets_at) || undefined }))
      if (!windows.length) return undefined
      try { writeQuota(provider, windows) } catch { /* best effort */ }
      return { windows }
    } catch { return undefined }
  }
  return async (provider) => {
    const cached = readQuota(provider)
    if (cached || !Object.hasOwn(HERMES_PROVIDER, provider)) return cached
    const until = Date.now() + timeoutMs + 1000
    for (;;) {
      let file
      try { file = takeLock(`quota-${provider}`) } catch (e) {
        if (e.code) return ask(provider) // not a busy lock: no way to coordinate
        if (Date.now() >= until) return undefined
        await sleep(50)
        const now = readQuota(provider)
        if (now) return now
        continue
      }
      try { return readQuota(provider) ?? await ask(provider) } finally { releaseLock(file) }
    }
  }
}

/** The tool call one stream line starts, as `{ name, input }`; null for any other line. */
export function toolOf(line) {
  const s = String(line)
  if (!s.includes('tool_use') && !s.includes('item.started')) return null // most lines are text deltas: skip the parse
  let e
  try { e = JSON.parse(s) } catch { return null }
  const show = (name, input) => ({ name, input: input ?? {} })
  if (e?.type === 'tool_use') return show(e.name, e.input) // Hermes
  if (e?.type === 'assistant') { // Claude: the last tool_use block of the message
    const b = Array.isArray(e.message?.content) ? e.message.content.findLast((x) => x?.type === 'tool_use') : null
    return b ? show(b.name, b.input) : null
  }
  if (e?.type === 'item.started') { // Codex
    const i = e.item ?? {}
    if (i.type === 'command_execution') return show('Bash', { command: String(i.command ?? '').replace(/^\S*\b(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/, '$2') })
    if (i.type === 'file_change') return show('Edit', { path: i.changes?.[0]?.path })
  }
  return null
}

/** `Bash npm test`, `Edit src/a.js`: a tool call as one line. */
function activityText({ name, input }) {
  const target = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.query ?? ''
  return `${name} ${String(target).split('\n')[0].slice(0, 120)}`.trim()
}
/** What one stream line says the agent starts doing; null for any other line. */
export function activityOf(line) {
  const tool = toolOf(line)
  return tool && activityText(tool)
}

const TEST_FILE = /(?:^|\/)(?:test_[\w-]+\.py|[\w.-]+(?:[._-](?:test|spec)\.[cm]?[jt]sx?|_test\.(?:py|go)))$/i
const TEST_RUNNER = /^(?:--test|test(?::[\w-]+)?|vitest|jest|mocha|ava|pytest|playwright)$/
/**
 * The test files a command runs, as `test/a.test.js` or `test/a.test.js +2`; '' when it runs none. A command can hold a secret, so a word
 * of it leaves only when it names a test file that exists inside one of the worktrees (`roots`).
 */
export function testFilesOf(command, roots) {
  const found = new Set()
  for (const root of roots) {
    let cwd = root
    for (const part of String(command ?? '').split(/&&|\|\||[;|\n]/)) {
      const words = part.trim().split(/[\s"'=]+/).filter(Boolean)
      if (words[0] === 'cd' && words[1]) { cwd = resolve(cwd, words[1]); continue }
      if (words[0] === 'git' || !words.some((x) => TEST_RUNNER.test(x))) continue
      for (const x of words.filter((x) => TEST_FILE.test(x.replaceAll('\\', '/')))) {
        const rel = relative(root, resolve(cwd, x))
        if (!rel.startsWith('..') && !isAbsolute(rel) && existsSync(join(root, rel))) found.add(rel.split(sep).join('/'))
      }
    }
    if (found.size) break
  }
  const [first, ...more] = found
  return first ? `${first}${more.length ? ` +${more.length}` : ''}` : ''
}

const TODO_TOOL = /^(?:todo_list|todo_write|TodoWrite)$/
const TOOL_LOOKUP = /^tool_(?:search|describe)$/ // Hermes loading a tool: no work to show
const LOG_MAX = 30
/** Add the tool calls of an agent to its record: a todo call updates `todos`, any other one is a line of `log` (`{ at, verb, target, item? }`), safe to show as it is. */
function logTools(r, a, calls) {
  const roots = rootsOf(r, a)
  const log = a.log ?? []
  for (const { at, tool } of calls) {
    if (TODO_TOOL.test(tool.name)) { a.todos = mergeTodos(a.todos, tool.input); continue }
    if (TOOL_LOOKUP.test(tool.name)) continue
    const test = tool.input.command && testFilesOf(tool.input.command, roots)
    const doing = test ? { verb: 'testing', target: test } : doingOf(activityText(tool), roots)
    const item = todoItem((a.todos ?? []).find((t) => t.status === 'in_progress' && todoItem(t)))
    const last = log.at(-1)
    if (last?.verb === doing.verb && last.target === doing.target && last.item === item) continue // the same thing again
    log.push({ at, ...doing, ...(item && { item }) })
  }
  if (log.length) a.log = log.slice(-LOG_MAX)
}

/**
 * The token count one stream line reports, in the shape of a result's `usage` (`input` includes the cache, as parseResult has it),
 * or null: `{by: 'claude', id, t}` (one model message; the same id comes on several lines), `{by: 'codex', t}` (one finished turn,
 * to be added up) or `{by: 'hermes', t}` (a running total, the newest wins).
 */
export function usageOf(line) {
  const s = String(line)
  if (!s.includes('usage')) return null // most lines are text deltas: skip the parse
  let e
  try { e = JSON.parse(s) } catch { return null }
  const n = (v) => (Number.isFinite(v) ? v : 0)
  if (e?.type === 'assistant' && e.message?.usage && e.message.id) {
    const u = e.message.usage
    const cacheRead = n(u.cache_read_input_tokens)
    const cacheWrite = n(u.cache_creation_input_tokens)
    return { by: 'claude', id: e.message.id, t: { input: n(u.input_tokens) + cacheRead + cacheWrite, output: n(u.output_tokens), cacheRead, cacheWrite } }
  }
  if (e?.type === 'turn.completed' && e.usage) {
    const u = e.usage
    return { by: 'codex', t: { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cached_input_tokens), cacheWrite: 0 } }
  }
  if (e?.type === 'usage' && e.tokens) {
    const t = e.tokens
    return { by: 'hermes', t: { input: n(t.input), output: n(t.output), cacheRead: n(t.cache_read), cacheWrite: n(t.cache_write) } }
  }
  return null
}

/**
 * Engine `onAgentLine`: keeps each agent's `activity`, `log`, `todos` and `liveTokens` (what its stream has used so far) current. One store write
 * per second per agent at most; what comes inside that second is written when the second ends (the newest activity wins, the
 * tokens are the sum so far). `liveTokens` is never written once the agent has its final `tokens` or is not `running`. Never throws.
 */
export function agentActivityWriter(store) {
  const state = new Map() // `${runId} ${agentId}` → { at, text, calls: [{at, tool}], timer, claude: Map(message id → tokens), codex, hermes, dirty }
  // The tokens the stream has shown so far, summed over its sources; null when it showed none.
  const sumOf = (s) => {
    const parts = [...(s.claude?.values() ?? []), ...(s.codex ? [s.codex] : []), ...(s.hermes ? [s.hermes] : [])]
    if (!parts.length) return null
    const live = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const t of parts) for (const f of Object.keys(live)) live[f] += t[f]
    return live
  }
  const write = (runId, agentId, s) => {
    s.timer = null
    s.at = Date.now()
    const live = s.dirty ? sumOf(s) : null
    s.dirty = false
    const calls = s.calls.splice(0)
    try {
      store.update(runId, (r) => {
        const a = r.agents.find((x) => x.id === agentId)
        if (!a || a.tokens || a.status !== 'running') return SKIP_SAVE // an agent that ended is not rewritten: no activity, no `updatedAt`
        if (s.text) a.activity = s.text
        logTools(r, a, calls)
        if (live) a.liveTokens = { ...live, at: Date.now() }
      })
    } catch { /* a display aid never breaks a run */ }
  }
  const onLine = (runId, agentId, line) => {
    const tool = toolOf(line)
    const u = usageOf(line)
    if (!tool && !u) return
    const k = `${runId} ${agentId}`
    const s = state.get(k) ?? { at: 0, calls: [] }
    state.set(k, s)
    if (tool) { s.text = activityText(tool); s.calls.push({ at: Date.now(), tool }) }
    if (u) {
      if (u.by === 'claude') (s.claude ??= new Map()).set(u.id, u.t)
      else if (u.by === 'codex') s.codex = Object.fromEntries(Object.keys(u.t).map((f) => [f, (s.codex?.[f] ?? 0) + u.t[f]]))
      else s.hermes = u.t
      s.dirty = true
    }
    if (s.timer) return
    const wait = s.at + 1000 - Date.now()
    if (wait <= 0) write(runId, agentId, s)
    else s.timer = setTimeout(write, wait, runId, agentId, s).unref()
  }
  /**
   * The agent's attempt is over (settled): cancel its pending write and forget its stream. Returns the newest total the stream
   * showed (it may be newer than the stored `liveTokens`, which lags up to a second), or undefined when it showed none.
   */
  onLine.finish = (runId, agentId) => {
    const k = `${runId} ${agentId}`
    const s = state.get(k)
    if (!s) return undefined
    clearTimeout(s.timer)
    state.delete(k)
    return sumOf(s) ?? undefined
  }
  return onLine
}

/**
 * Tell the user about `record` (a run); `text` is Telegram HTML (phone.js). `notify.outbox`: one file in `<home>/outbox`
 * with the HTML, its plain text and the run's buttons;
 * the Hermes gateway's ardhan plugin sends it to Telegram and answers the taps. Else `notify.command` (argv; the text is
 * the last argument). Never throws.
 */
export async function notifyCommand(config, run, text, record) {
  if (config.notify?.outbox) {
    try {
      const dir = join(hostHome(), 'outbox')
      mkdirSync(dir, { recursive: true })
      const stem = `${Date.now()}-${record?.id ?? 'run'}-${randomBytes(3).toString('hex')}`
      const put = (name, entry) => {
        writeFileSync(join(dir, `.${name}`), JSON.stringify(entry))
        renameSync(join(dir, `.${name}`), join(dir, name)) // the plugin never reads half a file
      }
      // a block the gateway would cut (3800 chars) follows as plain-text files that sort after the first; its buttons stay on the first
      const [first, ...more] = record ? splitLearn(text, record) : [text]
      const name = (i) => (more.length ? `${stem}-${String(i).padStart(3, '0')}.json` : `${stem}.json`)
      put(name(0), { run: record?.id, html: first, text: plain(first), actions: record ? actionsOf(record) : [] })
      more.forEach((chunk, i) => put(name(i + 1), { run: record?.id, html: '', text: chunk, actions: [] }))
      return true
    } catch { return false }
  }
  const argv = config.notify?.command
  if (!Array.isArray(argv) || !argv.length) return false
  const r = await run([...argv, plain(text)], { timeoutMs: 30_000 })
  return r.code === 0
}

/** Everything a host command needs: store, engine, roles. */
export function makeHost({ host, config = loadConfig() } = {}) {
  hostHome()
  const tempDir = useTempDir(config.tempDir) // before anything makes a temporary file or starts a process
  const h = detectHost(host, config)
  const run = nodeRunner()
  const store = new Store()
  const { catalog, source } = loadCatalog(config)
  const roles = () => resolveRoles(catalog, undefined, config.roles)
  const backend = cliAgentBackend({ host: h, harness: config.harness, exe: config.exe })
  // RTK compresses failing check output before it reaches a repair prompt; found once per process.
  let rtk = null
  const ready = config.style?.rtk === false ? Promise.resolve() : detectRtk(run).then((r) => { rtk = r }, () => {})
  const usage = quotaUsage({ run, exe: config.exe })
  const engine = new Engine({
    run, store, roles, runAgent: backend, style: config.style, onAgentLine: agentActivityWriter(store),
    rtkVersion: () => rtk?.version ?? null, rtkExe: () => rtk?.exe ?? 'rtk', learnExe: learnCommand,
    usage,
    onQuota: (provider, windows) => { try { writeQuota(provider, windows) } catch { /* best effort */ } },
    notify: (r, text) => notifyCommand(config, run, text, r),
    progress: (r, text) => notifyCommand(config, run, text, r), // each new stage of a run: which work, what Ardhan does now
    orca: orcaCards({ config, run, store }), // Orca task cards: opt-in (null when off)
  })
  return { host: h, run, store, engine, usage, roles, catalog, catalogSource: source, config, tempDir, ready, rtk: () => rtk }
}
