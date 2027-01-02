// Run one helper agent as a headless CLI process: Claude Code (`claude -p`), Codex (`codex exec`) or Hermes
// (`hermes chat --oneshot`). This is the agent backend for every host that is not DeepSeek Harness: the role gets
// exactly the provider and model it was routed to, its output is streamed (so a stalled agent is noticed), and the
// result has the same shape as agents.js runAgent: {ok, text, structured?, stopReason, childId?, error?} plus
// {usage, model, provider, quota?, gatewayLost?}.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AGENT_ENV, cpuSince, descendantCpu, endTree, git, nodeRunner, scrubEnv, NO_GIT_SELECTORS } from './proc.js'
import { hermesHome } from './install.js'

const CLK_TCK = 100 // CPU ticks per second: /proc/<pid>/stat on Linux, and descendantCpu's 100 ns → 1/100 s scaling on Windows
// An agent has no terminal to answer a pager, an editor or a credential prompt: each would hang it until the idle timer.
const NON_INTERACTIVE = { GIT_PAGER: 'cat', PAGER: 'cat', GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' }
const BUSY_CPU = 0.01 // descendants using at least this share of the wall time since the last sample count as working

/** Roles that must not edit anything. */
export const READ_ONLY_ROLES = new Set(['planner', 'reviewer', 'cross-check', 'security-reviewer', 'ui-reviewer', 'ux-reviewer', 'debugger', 'loop-reviewer', 'lead', 'integrator-review'])

/** Ardhan provider → Hermes provider name. */
export const HERMES_PROVIDER = Object.freeze({ claude: 'anthropic', codex: 'openai-codex' })

/** Which program runs each provider, per host. A host can override it (config `harness`). */
export function defaultHarness(host) {
  if (host === 'hermes') return { claude: 'hermes', codex: 'hermes' }
  return { claude: 'claude', codex: 'codex' }
}

const CLAUDE_READ_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)',
  'Bash(git grep:*)', 'Bash(git ls-files:*)', 'mcp__codebase-memory-mcp__*', 'mcp__context7__*']
// `ardhan audit`: the plugin's skill and the reviewers it spawns (`Task`, named `Agent` by newer Claude Code); no MCP, no web
const CLAUDE_AUDIT_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Glob', 'TodoWrite', 'Skill', 'Task', 'Agent']
const CLAUDE_WRITE_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Glob', 'TodoWrite', 'mcp__codebase-memory-mcp__*', 'mcp__context7__*', 'Skill']

/** The push address an agent's Git is left with: no remote helper of that name exists. */
const BLOCKED_PUSH = 'ardhan-agents-cannot-push://blocked'

/**
 * Git env that makes `git push` fail in an agent: the engine publishes the run branch itself, with
 * `-c remote.origin.pushurl=<real url>`, which beats this. Appends after any GIT_CONFIG_* pairs already set.
 * `pushurl` is multi-valued: an empty value first resets the list (a pushurl already in .git/config stays active
 * otherwise, and git pushes to it too), then the blocked url is the only one left. An older git does not reset on an
 * empty value: the backend asks git for the push addresses and starts no agent when another one is left.
 */
export function noPushEnv(base = {}) {
  const n = Number.parseInt(base.GIT_CONFIG_COUNT, 10) || 0
  return {
    GIT_CONFIG_COUNT: String(n + 2),
    [`GIT_CONFIG_KEY_${n}`]: 'remote.origin.pushurl', [`GIT_CONFIG_VALUE_${n}`]: '',
    [`GIT_CONFIG_KEY_${n + 1}`]: 'remote.origin.pushurl', [`GIT_CONFIG_VALUE_${n + 1}`]: BLOCKED_PUSH,
  }
}

const ANSWER_MAX = 1024 * 1024 // the runner keeps only the end of a long output: an answer this long may have lost an address
const inRepository = (dir) => existsSync(join(dir, '.git')) || (dirname(dir) !== dir && inRepository(dirname(dir)))

/**
 * Why no agent may start in `cwd` with `env`: its `git push origin` could reach another address than the blocked one, or git
 * could not say. Null when it may start. No address is ever shown: one can hold a login.
 */
async function pushRefusal({ run, platform, cwd, env, scrub, signal }) {
  const opts = { env, scrub, signal }
  const failed = (r, ...codes) => r.spawnError || r.timedOut || r.stdout.length >= ANSWER_MAX || !codes.includes(r.code)
  const unchecked = (r) => `Ardhan could not check where the agent's push would go, so the agent was not started: ${r.spawnError ? 'could not start git' : r.timedOut ? 'git gave no answer in 60 seconds' : r.stdout.length >= ANSWER_MAX ? "git's answer was too long" : `git failed (exit ${r.code})`}.`
  const elsewhere = (r) => r.stdout.split(/\r?\n/).some((url) => url && url !== BLOCKED_PUSH)
  // Whether there is an own push address at all does not depend on the version: `--get-all` resets nothing on an empty value.
  // The block's own pairs are values too, so exit 1 says Git ignored them (before 2.31) and get-url below must decide. Exit 1
  // and 128 say there is nothing to check only outside a repository.
  const own = await git(run, cwd, ['config', '--get-all', 'remote.origin.pushurl'], opts)
  if ((own.code === 1 || own.code === 128) && !inRepository(cwd)) return null
  if (failed(own, 0, 1)) return unchecked(own)
  if (own.code === 0 && !elsewhere(own)) return null
  // There may be one, and every Git the agent could use must replace it. On Windows nodeRunner starts the Git in Program Files
  // while the agent's shell may find an older one on PATH. `git.exe` is the name resolveCommand leaves to PATH; it starts in
  // the home folder, so that a `git.exe` committed to the agent's folder is not the one run.
  const ask = ['remote', 'get-url', '--push', '--all', 'origin']
  const answers = [await git(run, cwd, ask, opts)]
  // Git ignored the block and has no address to give for `origin`: with no url set either, there is none to push to. A missing
  // remote is exit 2, and 128 before Git 2.30. `git remote` cannot tell: a global `prune` setting lists an origin too.
  if (own.code === 1 && !failed(answers[0], 2, 128) && !failed(await git(run, cwd, ['config', '--get-all', 'remote.origin.url'], opts), 1)) return null
  if (platform === 'win32') answers.push(await git((argv, o) => run(['git.exe', ...argv.slice(1)], o), homedir(), ['-C', cwd, ...ask], opts))
  for (const r of answers) {
    if (failed(r, 0)) return unchecked(r)
    if (elsewhere(r)) return `the agent's push cannot be blocked, so the agent was not started: ${own.code === 1 ? 'this Git version ignores the push block. Update Git.' : 'this Git version cannot replace the remote.origin.pushurl set for this repository. Update Git, or remove remote.origin.pushurl.'}`
  }
  return null
}

/**
 * The auditor's Git env. Its clone has no remote, and `noPushEnv` would define an `origin` in what git sees: instead no git
 * transport at all (no push, fetch or clone), no selector of another repository and none of the caller's `-c` pairs.
 */
const AUDIT_GIT_ENV = { ...NO_GIT_SELECTORS, GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined, GIT_ALLOW_PROTOCOL: 'none', GIT_LFS_SKIP_SMUDGE: '1' }

/**
 * Agents never talk to the forge: the engine reads the MR before they start and alone posts or pushes. Point the
 * forge CLIs at an empty config folder and blank their token variables, so text inside an MR or ticket cannot steer
 * an agent into `glab api` / `gh api` writes with the user's login.
 */
export function noForgeEnv(emptyDir = join(tmpdir(), 'ardhan-no-forge')) {
  mkdirSync(emptyDir, { recursive: true })
  // the shared folder outlives its runs: a fresh time keeps the prune (temp.js) off it while a live run uses it
  try { utimesSync(emptyDir, new Date(), new Date()) } catch { /* another user's folder in a shared /tmp: not ours to prune */ }
  return { GLAB_CONFIG_DIR: emptyDir, GH_CONFIG_DIR: emptyDir, GITLAB_TOKEN: '', GITLAB_ACCESS_TOKEN: '', GLAB_TOKEN: '', GH_TOKEN: '', GITHUB_TOKEN: '', GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '' }
}

/**
 * The tester starts the change's app from its own shell, so the app sees the tester's environment: only what a shell, the agent
 * program and a browser need, never the user's service credentials (`DATABASE_URL`, cloud keys, tokens). The throwaway port, data
 * folder and database come in the brief, and the tester sets them on the command line. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` also
 * makes Claude Code drop its own credentials from the shell it gives the agent.
 * `HOME` stays (the agent program and Chrome need it), so the default credential locations of the cloud SDKs, kubectl, Docker and curl
 * under it are pointed at nothing: an app that uses an SDK's default chain finds no login. Each attempt has its own empty folder for
 * them, inside its own data folder (`dataDir`), so two attempts never share one; the brief tells the tester to start the app with
 * `HOME=<dataDir>`, which the agent's own `HOME` cannot do.
 * shortcut: the environment is cleaned, not the filesystem or the network (no sandbox); upgrade when a tester must be isolated from `$HOME`.
 */
const TESTER_ENV = /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TERM|TZ|TMPDIR|TEMP|TMP|DISPLAY|WAYLAND_DISPLAY|XDG_\w+|LC_\w+|(?:ALL|HTTPS?|NO)_PROXY|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS)$/i
export function testerEnv(base = process.env, dataDir) {
  const out = { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }
  for (const [k, v] of Object.entries(base)) if ((TESTER_ENV.test(k) || AGENT_ENV.test(k)) && v !== undefined) out[k] = v
  const emptyDir = join(dataDir, 'no-cloud')
  mkdirSync(emptyDir, { recursive: true })
  return { ...out, AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_CONFIG_FILE: '/dev/null', CLOUDSDK_CONFIG: emptyDir, AZURE_CONFIG_DIR: emptyDir, GOOGLE_APPLICATION_CREDENTIALS: '',
    KUBECONFIG: join(emptyDir, 'kubeconfig'), DOCKER_CONFIG: join(emptyDir, 'docker'), NETRC: join(emptyDir, 'netrc') } // paths nothing exists at: the folder stays empty
}

/** The prompt asks for one JSON object when the program has no schema flag (Codex, Hermes). */
export function schemaInstruction(schema) {
  return `\n\nAnswer with ONE JSON object only (no prose, no code fence) that matches this JSON schema:\n${JSON.stringify(schema)}`
}

/**
 * The command for one agent turn.
 * @param {object} p
 * @param {'claude'|'codex'|'hermes'} p.program
 * @param {{provider: string, model: string}} p.route
 * @param {string[]} [p.addDirs] extra folders the agent may read (the proof folder, so a reviewer can open screenshots outside its worktree): `--add-dir` for claude and for a codex that can write
 * @returns {{argv: string[], stdin: string, files: {usage?: string, last?: string}}}
 */
export function buildCommand({ program, route, effort, prompt, cwd, schema, readOnly, exe, scratch, gitDir, addDirs = [], audit }) {
  const bin = exe || program
  if (program === 'claude') {
    const argv = [bin, '-p', '--output-format', 'stream-json', '--verbose', '--model', route.model,
      ...(effort ? ['--effort', effort] : []),
      ...(addDirs.length ? ['--add-dir', ...addDirs] : []),
      '--permission-mode', readOnly ? 'dontAsk' : 'acceptEdits',
      '--allowedTools', ...(audit ? CLAUDE_AUDIT_TOOLS : readOnly ? CLAUDE_READ_TOOLS : CLAUDE_WRITE_TOOLS),
      ...(audit ? ['--strict-mcp-config', '--disallowedTools', 'WebFetch', 'WebSearch'] : []), // strict with no --mcp-config: no server at all
      ...(readOnly ? ['--no-session-persistence'] : []),
      ...(schema ? ['--json-schema', JSON.stringify(schema)] : [])]
    return { argv, stdin: prompt, files: {} }
  }
  if (program === 'codex') {
    const last = join(scratch, 'last.txt')
    const argv = [bin, 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '-C', cwd,
      '--sandbox', readOnly ? 'read-only' : 'workspace-write',
      ...(!readOnly && gitDir ? ['--add-dir', gitDir] : []),
      ...(!readOnly ? addDirs.flatMap((d) => ['--add-dir', d]) : []),
      ...(route.model ? ['-m', route.model] : []),
      ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      '-o', last, '-']
    return { argv, stdin: prompt + (schema ? schemaInstruction(schema) : ''), files: { last } }
  }
  if (program === 'hermes') {
    const usage = join(scratch, 'usage.json')
    const provider = HERMES_PROVIDER[route.provider] ?? route.provider
    const argv = [bin, '--usage-file', usage, 'chat', '--query-file', '-', '--oneshot', '--format', 'stream-json',
      '--ignore-rules', // no personal memory/SOUL.md in every call; the briefs tell the agent to read the repo's own rule files
      '--provider', provider, '-m', route.model,
      ...(effort ? ['--reasoning', effort] : []),
      '-t', readOnly ? 'file,terminal' : 'file,terminal,todo,skills',
      '--accept-hooks', ...(readOnly ? [] : ['--yolo'])]
    return { argv, stdin: prompt + (schema ? schemaInstruction(schema) : ''), files: { usage } }
  }
  throw new Error(`unknown agent program ${program}`)
}

/** Parse JSON lines; non-JSON lines are skipped. */
export function jsonLines(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith('{')) continue
    try { out.push(JSON.parse(s)) } catch { /* a partial or non-JSON line */ }
  }
  return out
}

/**
 * The last top-level JSON object in a text that has every `required` key, or undefined. Used for programs without a
 * schema flag: the model was asked for one JSON object, but may wrap it in prose or a code fence.
 */
export function extractJson(text, required = []) {
  const s = String(text || '')
  let found
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < s.length; i++) {
      const c = s[i]
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue }
      if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        try {
          const v = JSON.parse(s.slice(start, i + 1))
          if (v && typeof v === 'object' && !Array.isArray(v) && required.every((k) => k in v)) found = v
        } catch { /* not JSON */ }
        break
      }
    }
  }
  return found
}

/** Is this text a provider refusal for quota or usage limits (pause the run), not a transient error? */
export function isUsageLimit(text) {
  return /usage.?limit|rate.?limit|quota|\b429\b|too many requests|plan limit|limit (was )?reached|hit your ([\w-]+ ){0,3}limit|out of credits/i.test(String(text || ''))
}

/** When the limit resets (ms), if known: the last of the used-up windows, else a Claude rate-limit event or a time in the error text. */
function resetAt(text, events = [], windows = []) {
  const full = windows.filter((w) => w.usedPercent >= 100 && w.resetsAt).map((w) => w.resetsAt)
  if (full.length) return Math.max(...full)
  for (const e of events) {
    const info = e?.rate_limit_info
    if (info && info.status !== 'allowed' && info.resetsAt) return Number(info.resetsAt) * 1000
  }
  const m = /resets?\s+(?:at\s+)?(\d{10})\b/i.exec(String(text || ''))
  return m ? Number(m[1]) * 1000 : undefined
}

/** Does the effective model match the requested one? Blank on either side is not a mismatch; a dated snapshot is. */
export function sameModel(requested, effective) {
  if (!requested || !effective) return true
  const r = String(requested).toLowerCase()
  const e = String(effective).toLowerCase()
  return e === r || e.startsWith(`${r}-`) || r.startsWith(`${e}-`)
}

/** What of `res` is not the route's own: 'provider' (Hermes' name for it counts as it), 'model', or null. */
export function routeMismatch(route, res) {
  if (res.provider && route.provider && res.provider !== route.provider && res.provider !== HERMES_PROVIDER[route.provider]) return 'provider'
  return sameModel(route.model, res.model) ? null : 'model'
}

/**
 * Did the agent's own model calls of a Hermes turn all run on `route`? For a turn killed before it wrote its usage file: its init
 * event only repeats the requested model. The session id is the `Session: <id>` line on stderr, and Hermes records each call as it
 * happens in `state.db`. A row with a task (`cache_warm`) is a helper's, not the agent's. No id, database, row or `node:sqlite`: false.
 * shortcut: a fallback in the very last call before the cut may not be recorded yet.
 */
async function recordedRoute(route, stderr, env) {
  const session = /^Session: (\S+)/m.exec(stderr)?.[1]
  if (!session) return false
  try {
    const { DatabaseSync } = await import('node:sqlite') // loaded here only: an older Node has none
    const db = new DatabaseSync(join(hermesHome(undefined, env), 'state.db'), { readOnly: true, timeout: 5000 })
    try {
      const calls = db.prepare("SELECT model, billing_provider FROM session_model_usage WHERE session_id = ? AND task = ''").all(session)
      return calls.length > 0 && calls.every((c) => !routeMismatch(route, { model: c.model, provider: c.billing_provider }))
    } finally { db.close() }
  } catch { return false } // unreadable is unknown: nothing of the turn is kept
}

/**
 * Read one finished turn. `out` is stdout, `files` the side files the command wrote.
 * `usage.input` is the whole prompt sent, cache reads and cache writes included, for every program (Claude reports
 * them apart, so they are added back here); new tokens are `input - cacheRead + output`. `usage.calls` is the number
 * of model calls when the program says so, else absent (never 0). `routeUnknown`: a Hermes turn that did not settle (no
 * usage file) reports only the requested model and provider, so a fallback would not show (the backend: `recordedRoute`).
 * @returns {{ok, text, structured?, error?, sessionId?, usage, model?, provider?, quota?: {resetAt?}, windows?, gatewayLost?: true}}
 */
export function parseResult(program, { code, stdout, stderr, files = {}, schema, route, allModels }) {
  const events = jsonLines(stdout)
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let text = ''
  let error
  let model
  let provider = route?.provider
  let sessionId
  let structured
  let windows
  let gatewayLost
  let routeUnknown
  if (program === 'claude') {
    const res = [...events].reverse().find((e) => e.type === 'result' || ('is_error' in e && 'session_id' in e))
    const u = res?.usage ?? {}
    Object.assign(usage, { output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 })
    usage.input = (u.input_tokens ?? 0) + usage.cacheRead + usage.cacheWrite
    // `usage` leaves out what spawned subagents used; `modelUsage` has all of it (`allModels`: an audit, whose reviewers spend most)
    const each = allModels ? Object.values(res?.modelUsage ?? {}) : []
    if (each.length) {
      const sum = (key) => each.reduce((n, m) => n + (m?.[key] ?? 0), 0)
      Object.assign(usage, { output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens') })
      usage.input = sum('inputTokens') + usage.cacheRead + usage.cacheWrite
    }
    if (res?.num_turns != null) usage.calls = res.num_turns
    const byModel = Object.entries(res?.modelUsage ?? {}).map(([m, v]) => [m, v?.outputTokens ?? 0]).sort((a, b) => b[1] - a[1])
    // the parent's own model: not a subagent's, and not `<synthetic>`, which Claude's own limit message is from
    const parent = () => [...events].reverse().find((e) => e.type === 'assistant' && !e.parent_tool_use_id && e.message?.model && e.message.model !== '<synthetic>')?.message.model
      ?? events.find((e) => e.type === 'system' && e.subtype === 'init')?.model
    // an audit's reviewers may run on another model and write more than the parent: the parent is read from its own events
    model = allModels ? parent() ?? byModel[0]?.[0] : byModel[0]?.[0] ?? parent()
    text = String(res?.result ?? '')
    sessionId = res?.session_id
    structured = res?.structured_output
    const rl = [...events].reverse().find((e) => e.type === 'rate_limit_event')?.rate_limit_info
    if (rl?.unifiedWindows) windows = Object.entries(rl.unifiedWindows).map(([name, w]) => ({ name, usedPercent: Math.round((w.utilization ?? 0) * 100), resetsAt: w.resetsAt ? w.resetsAt * 1000 : undefined }))
    if (!res) error = `claude printed no result (${code}): ${String(stderr || stdout).trim().slice(-300)}`
    else if (res.is_error || code !== 0) error = `claude failed: ${String(res.result ?? stderr).slice(0, 300)}`
  } else if (program === 'codex') {
    for (const e of events) {
      if (e.type === 'thread.started') sessionId = e.thread_id
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = String(e.item.text ?? '')
      if (e.type === 'turn.completed') {
        const u = e.usage ?? {}
        usage.input += u.input_tokens ?? 0
        usage.output += u.output_tokens ?? 0
        usage.cacheRead += u.cached_input_tokens ?? 0
        usage.calls = (usage.calls ?? 0) + 1
      }
      if (e.type === 'turn.failed' || e.type === 'error') error = `codex failed: ${String(e.error?.message ?? e.message ?? JSON.stringify(e)).slice(0, 300)}`
    }
    try { if (files.last) text = readFileSync(files.last, 'utf8').trim() || text } catch { /* no last message */ }
    if (!error && code !== 0) error = `codex exec failed (${code}): ${String(stderr).trim().slice(-300)}`
  } else if (program === 'hermes') {
    const res = [...events].reverse().find((e) => e.type === 'result')
    const init = events.find((e) => e.type === 'system' && e.subtype === 'init')
    text = String(res?.text ?? '')
    sessionId = res?.session_id
    model = init?.model
    const t = res?.tokens ?? {}
    Object.assign(usage, { input: t.input ?? 0, output: t.output ?? 0, cacheRead: t.cache_read ?? 0, cacheWrite: t.cache_write ?? 0 })
    let file
    try { file = files.usage ? JSON.parse(readFileSync(files.usage, 'utf8')) : undefined } catch { /* no usage file */ }
    if (file) {
      // tokens, never the dollar estimate: these are subscriptions
      Object.assign(usage, { input: file.input_tokens ?? usage.input, output: file.output_tokens ?? usage.output, cacheRead: file.cache_read_tokens ?? usage.cacheRead, cacheWrite: file.cache_write_tokens ?? usage.cacheWrite })
      if (file.api_calls != null) usage.calls = file.api_calls
      model = file.model ?? model
      provider = file.provider ?? provider
    }
    if (!file?.model || !file?.provider) routeUnknown = true
    if (!res) error = `hermes printed no result (${code}): ${String(stderr || stdout).trim().slice(-300)}`
    else if (res.error || res.exit_code !== 0 || file?.failed) {
      const why = res.error || file?.failure // an empty `error` must not hide the usage file's reason
      error = `hermes failed: ${String(why || res.exit_code).slice(0, 300)}`
      // The turn was lost with the gateway, not failed by the agent: the engine starts it again. An interrupt with no text is one too.
      gatewayLost = why ? /^Gateway (disconnected|draining|starting|connection(\/read)? failed)/.test(why) : res.exit_code === 130
    }
  }
  if (schema && !structured) structured = extractJson(text, schema.required ?? [])
  const quota = error && isUsageLimit(`${error}\n${stderr}`) ? { resetAt: resetAt(`${error}\n${stderr}`, events, windows) } : undefined
  return { ok: !error, text: text.trim(), structured, error, sessionId, usage, model, provider, quota, windows, gatewayLost: gatewayLost && !quota ? true : undefined, routeUnknown }
}

// A run agent's skills are chosen by role and scope and inlined in its brief (run-skills.js). The user's skill-autoroute
// prompt hook would also match the brief, which holds that skill text, against every trigger rule and add hints for
// unrelated skills in files outside the worktree. This is the hook's own off switch; the agent CLI passes it on to hooks.
const NO_SKILL_HINTS = { SKILL_AUTOROUTE_DISABLE: '1' }

// Codex item types that are a running tool; its plan list also starts an item and keeps it open for the whole turn.
const CODEX_CALLS = new Set(['command_execution', 'mcp_tool_call', 'web_search'])
const MAX_LINE = 8 * 1024 * 1024

/** A call id as text; '' when the value is no usable id (an object would never match itself again). */
const callId = (v) => (typeof v === 'string' || Number.isFinite(v) ? String(v) : '')

/** Add to and remove from `open` (call ids) what one stream line says started or ended: Claude, Codex and Hermes. */
function followCalls(line, open) {
  let e
  try { e = JSON.parse(line) } catch {
    // A broken line may be a call's end. Forget them all: the CPU check decides again, so none stays open for good.
    if (/^\s*\{|"tool_result"|"item\.completed"/.test(line)) open.clear()
    return
  }
  const start = (v) => { if (callId(v)) open.add(callId(v)) }
  const end = (v) => { if (callId(v)) open.delete(callId(v)); else open.clear() } // an end with no usable id may be any call's
  if (e?.type === 'tool_use') start(e.tool_call_id) // Hermes
  else if (e?.type === 'tool_result') end(e.tool_call_id)
  else if (e?.type === 'assistant' || e?.type === 'user') { // Claude
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === 'tool_use') start(b.id)
      else if (b?.type === 'tool_result') end(b.tool_use_id)
    }
  } else if (e?.type === 'item.started' && CODEX_CALLS.has(e.item?.type)) start(e.item.id)
  else if (e?.type === 'item.completed') end(e.item?.id)
  else if (e?.type === 'result' || e?.type === 'turn.completed' || e?.type === 'turn.failed') open.clear() // the turn is over
}

/**
 * Spawn a process, feed stdin, stream stdout. Killed (its whole process group) when `signal` aborts, after `timeoutMs`
 * in total, or after `idleMs` with no output (a stalled agent) unless its stream shows an open tool call or a descendant
 * is busy. An inherited env is `scrubEnv(process.env)`: no service credentials.
 * @returns {Promise<{code, stdout, stderr, ms, timedOut, stalled, aborted}>}
 */
export function streamRun(argv, { cwd, stdin = '', env, inherit = true, timeoutMs = 45 * 60_000, idleMs = 10 * 60_000, signal, onLine } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let buf = ''
    let why = null
    let child
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env: { ...(inherit ? scrubEnv(process.env) : {}), CI: '1', NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1', ...NON_INTERACTIVE, ...env }, shell: false, windowsHide: true, detached: process.platform !== 'win32' })
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: `could not start ${argv[0]}: ${e.message}`, ms: 0, timedOut: false, stalled: false, aborted: false })
      return
    }
    let ending // the tree kill: the call resolves only after the agent, its group and every descendant are gone
    const kill = (reason) => {
      if (why) return
      why = reason
      ending = endTree(child.pid).then(() => { child.stdout.destroy(); child.stderr.destroy() }) // a survivor holding the pipes cannot block 'close'
    }
    const total = setTimeout(() => kill('timeout'), timeoutMs)
    // A silent agent is stalled only when its stream shows no open tool call and nothing it started uses CPU: a test suite
    // or build can be quiet for minutes, and a Hermes agent's commands run under the gateway, not under the agent.
    // Each time the idle timer fires, the CPU the descendants used since the last sample is compared with the wall time.
    // shortcut: assumes 100 ticks/s (Linux default; Windows is scaled to it) and loses the CPU of a descendant that exited and was reaped by a process outside the tree (init, a gone parent) between samples; a reaping parent in the tree, the agent included through its cutime + cstime, is netted out by cpuSince; `total` still caps a hung tool.
    const open = new Set() // ids of the tool calls started and not ended
    let sample = descendantCpu(child.pid)
    let sampleAt = Date.now()
    const onIdle = () => {
      const now = Date.now()
      const cur = descendantCpu(child.pid)
      const busy = Boolean(cur && sample) && cpuSince(sample, cur) / CLK_TCK >= BUSY_CPU * ((now - sampleAt) / 1000)
      sample = cur
      sampleAt = now
      if ((open.size || busy) && !why) idle = setTimeout(onIdle, idleMs)
      else kill('stalled')
    }
    let idle = setTimeout(onIdle, idleMs)
    const touch = () => { clearTimeout(idle); idle = setTimeout(onIdle, idleMs) }
    const onAbort = () => kill('aborted')
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
    child.stdout.on('data', (d) => {
      touch()
      const s = String(d)
      stdout = (stdout + s).slice(-8 * 1024 * 1024)
      const lines = (buf + s).split(/\r?\n/)
      buf = lines.pop()
      if (buf.length > MAX_LINE) { buf = ''; open.clear() } // a line with no end is a broken one
      for (const l of lines) {
        followCalls(l, open)
        try { onLine?.(l) } catch { /* a listener never breaks the agent */ }
      }
    })
    child.stderr.on('data', (d) => { touch(); stderr = (stderr + d).slice(-256 * 1024) })
    const done = (code, extra = '') => {
      clearTimeout(total)
      clearTimeout(idle)
      signal?.removeEventListener('abort', onAbort)
      Promise.resolve(ending).then(() => resolve({ code: why ? 124 : code ?? 1, stdout, stderr: stderr + extra, ms: Date.now() - started, timedOut: why === 'timeout', stalled: why === 'stalled', aborted: why === 'aborted' }))
    }
    child.on('error', (e) => done(127, e.message))
    child.on('close', (code) => done(code))
    child.stdin.on('error', () => { /* the program exited before reading stdin */ })
    child.stdin.end(stdin)
  })
}

/**
 * An agent backend for Engine (deps.runAgent). `cfg`: { host, harness?: {claude, codex}, exe?: {claude, codex, hermes},
 * timeoutMs?, idleMs?, onEvent?, run?, platform? (tests: the runner and the platform of the push check) }.
 */
export function cliAgentBackend(cfg = {}) {
  const harness = { ...defaultHarness(cfg.host), ...(cfg.harness ?? {}) }
  return async function runCliAgent({ role, route, effort, prompt, cwd, schema, signal, onStart, readOnly, gitDir, addDirs, timeoutMs, idleMs, onLine, env, dataDir }) {
    const audit = role === 'auditor'
    const program = audit ? 'claude' : harness[route.provider] // the audit is a Claude Code skill, also on a Hermes host
    if (!program) return { ok: false, text: '', stopReason: 'error', error: `no program runs provider ${route.provider}` }
    const scratch = mkdtempSync(join(tmpdir(), 'ardhan-agent-'))
    try {
      const ro = readOnly ?? READ_ONLY_ROLES.has(role)
      const { argv, stdin, files } = buildCommand({ program, route, effort, prompt, cwd, schema, readOnly: ro, exe: cfg.exe?.[program], scratch, gitDir, addDirs, audit })
      const childId = `${program}-${process.pid}-${Date.now().toString(36)}`
      const childEnv = { ...(role === 'tester' ? testerEnv(process.env, dataDir ?? scratch) : {}), ARDHAN_ROLE: role, ...NO_SKILL_HINTS, ...(cfg.env ?? {}), ...env, ...(audit ? AUDIT_GIT_ENV : noPushEnv({ ...process.env, ...(cfg.env ?? {}) })), ...noForgeEnv(audit ? join(scratch, 'no-forge') : undefined) }
      const inherit = role !== 'tester'
      // Asked in the agent's own folder and environment: where would its `git push origin` go?
      if (!audit) {
        // The runner puts its process.env under `env`; the tester's env is built from scratch, so nothing may show through.
        const checkEnv = inherit ? childEnv : { ...Object.fromEntries(Object.keys(process.env).map((k) => [k, undefined])), ...childEnv }
        const refused = await pushRefusal({ run: cfg.run ?? nodeRunner(), platform: cfg.platform ?? process.platform, cwd, env: checkEnv, scrub: inherit, signal })
        if (signal?.aborted) return { ok: false, text: '', stopReason: 'cancelled', error: `${role} stopped` }
        if (refused) return { ok: false, text: '', stopReason: 'error', error: refused }
      }
      onStart?.(childId, effort || null)
      const r = await streamRun(argv, { cwd, stdin, signal, onLine, inherit, timeoutMs: timeoutMs ?? cfg.timeoutMs, idleMs: idleMs ?? cfg.idleMs, env: childEnv })
      const res = parseResult(program, { ...r, files, schema, route, allModels: audit })
      if (r.stalled) res.error = `${role} stalled: no output for ${Math.round((idleMs ?? cfg.idleMs ?? 600_000) / 60_000)} min, stopped`
      else if (r.timedOut) res.error = `${role} ran past its time limit, stopped`
      else if (r.aborted) res.error = `${role} stopped`
      const ok = !res.error && res.ok
      // A provider that silently switched (a fallback, another subscription) is never counted as the role's work.
      const off = ok && routeMismatch(route, res)
      if (off) return { ...res, ok: false, stopReason: 'error', childId, mismatch: true, error: `${role} ran on ${off} ${res[off]}, not ${route[off]}` }
      // only a tester's cut turn is kept from, so only that one pays for the read
      if (role === 'tester' && res.routeUnknown && !(ok && res.structured) && await recordedRoute(route, r.stderr, childEnv)) res.routeUnknown = false
      return { ...res, ok, stopReason: ok ? 'completed' : r.stalled ? 'stalled' : r.timedOut ? 'timeout' : r.aborted ? 'cancelled' : 'error', childId, program }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}
