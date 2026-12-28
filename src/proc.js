// Run commands through DSH's ctx.subprocess (argv only, never a shell string; Windows-safe), or through node's
// child_process in tests. Every call is bounded by a timeout and an output cap.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, win32 } from 'node:path'

const OUT_MAX = 8 * 1024 * 1024 // a large MR diff from `glab api --paginate` runs past 256 KiB; a cut JSON answer cannot be read
const GRACE_MS = 3000

/** The agent programs' own credentials and settings: kept by `scrubEnv`, and by the tester's env in cli-agents.js. */
export const AGENT_ENV = /^(?:ANTHROPIC|CLAUDE|CODEX|OPENAI|HERMES|ARDHAN)_\w+$/i

const NEEDED_ENV = /^(?:PATH|HOME)$/i // Windows spells it Path
const SECRET_ENV = /^(?:GOOGLE_APPLICATION_CREDENTIALS|DATABASE_URL|(?:AWS|AZURE)_\w+|\w+_(?:TOKEN|SECRET|PASSWORD|API_KEY))$/i // GH_/GITHUB_/GITLAB_/GLAB_/NPM_TOKEN, CI_JOB_TOKEN and NODE_AUTH_TOKEN end in _TOKEN

/**
 * `base` without the credentials a check, an install or a role agent has no use for. The agents' own (`AGENT_ENV`), PATH and
 * HOME stay even where a deny pattern would match (`ANTHROPIC_API_KEY`).
 * shortcut: names only; a secret under a name no pattern knows still passes, add it here.
 */
export function scrubEnv(base = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && (AGENT_ENV.test(k) || NEEDED_ENV.test(k) || !SECRET_ENV.test(k))) out[k] = v
  return out
}

let defaultGit // memo of the default-argument lookup for `git`

/**
 * The executable to start for `cmd`. On Windows `git` is Git for Windows at %ProgramFiles%\Git\cmd\git.exe when that file
 * exists: the first git on PATH can be a build node cannot spawn (EPERM under Hermes). Anything else comes back unchanged.
 * Runners call this; argv stays `git` for code that reads it.
 * @param {string} cmd
 * @param {{ platform?: string, env?: Record<string, string | undefined>, exists?: (p: string) => boolean }} [opts] for tests
 */
export function resolveCommand(cmd, opts) {
  if (cmd !== 'git') return cmd
  const { platform = process.platform, env = process.env, exists = existsSync } = opts ?? {}
  if (platform !== 'win32') return cmd
  if (opts === undefined && defaultGit !== undefined) return defaultGit
  const path = win32.join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe')
  const found = exists(path) ? path : cmd
  if (opts === undefined) defaultGit = found
  return found
}

/**
 * The argv prefix that starts learn-your-project. Off Windows `learn` is a program on PATH. On Windows an npm link is a
 * `learn.cmd` shim, which a runner cannot start without a shell: read the shim for the package's Node entry point
 * (`"%dp0%\node_modules\<pkg>\bin\learn.js"`) and start that with this Node. No shim, or none that names an existing
 * script: `learn` (a 127 then, and one skip note).
 * @param {{ platform?: string, env?: Record<string, string | undefined>, exists?: (p: string) => boolean, read?: (p: string) => string, node?: string }} [opts] for tests
 * @returns {string[]}
 */
export function learnCommand({ platform = process.platform, env = process.env, exists = existsSync, read = (p) => readFileSync(p, 'utf8'), node = process.execPath } = {}) {
  if (platform !== 'win32') return ['learn']
  for (const dir of String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean)) {
    const shim = win32.join(dir, 'learn.cmd')
    if (!exists(shim)) continue
    try {
      const entry = /"%dp0%\\([^"]+\.[cm]?js)"/i.exec(read(shim))?.[1]
      const script = entry && win32.join(dir, entry)
      if (script && exists(script)) return [node, script]
    } catch { /* unreadable shim: the next PATH entry */ }
  }
  return ['learn']
}

/** The names `scrubEnv` drops from `base`, each set to '' (DSH merges its env over the parent's in a way the repo does not show, so a missing key may not remove it). */
export function blankedEnv(base) {
  const kept = scrubEnv(base)
  return Object.fromEntries(Object.keys(base).filter((k) => !(k in kept)).map((k) => [k, '']))
}

/**
 * A runner bound to DSH's subprocess service. `scrub: true` per call: see `scrubEnv`.
 * @param {any} subprocess ctx.subprocess
 * @param {(cmd: string) => string} [resolveCmd] for tests
 */
export function dshRunner(subprocess, resolveCmd = resolveCommand) {
  const resolved = new Map()
  const resolve = async (cmd) => {
    const mapped = resolveCmd(cmd)
    if (mapped !== cmd) return mapped
    if (!resolved.has(cmd)) resolved.set(cmd, subprocess.resolveExecutable(cmd).catch(() => cmd))
    return resolved.get(cmd)
  }
  return async function run(argv, { cwd = homedir(), timeoutMs = 600_000, signal, env, stdin, scrub } = {}) {
    // ctx.subprocess requires a cwd (it fails with "reading 'includes'" without one); calls with no repo use home.
    const exe = await resolve(argv[0])
    const timeout = AbortSignal.timeout(timeoutMs)
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout
    const started = Date.now()
    let handle
    try {
      handle = subprocess.spawn({
        argv: [exe, ...argv.slice(1)],
        cwd,
        stdio: { stdin: stdin === undefined ? 'ignore' : { data: stdin }, stdout: { maxBytes: OUT_MAX }, stderr: { maxBytes: OUT_MAX } },
        graceMs: GRACE_MS,
        signal: sig,
        env: { GIT_TERMINAL_PROMPT: '0', CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1', ...(scrub && blankedEnv(process.env)), ...env },
      })
    } catch (e) {
      return { code: 127, stdout: '', stderr: `could not start ${argv[0]}: ${e.message}`, ms: 0, timedOut: false, spawnError: e.code ?? e.message }
    }
    let outcome
    try { outcome = await handle.done } catch (e) {
      return { code: 127, stdout: '', stderr: `could not start ${argv[0]}: ${e.message}`, ms: Date.now() - started, timedOut: false, spawnError: e.code ?? e.message }
    }
    const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    const timedOut = timeout.aborted
    return { code: timedOut ? 124 : outcome.exitCode ?? 1, stdout, stderr: timedOut ? `${stderr}\ntimed out after ${timeoutMs} ms` : stderr, ms: Date.now() - started, timedOut }
  }
}

/**
 * A runner on node's child_process (tests, scripts). With a `signal` the child gets its own process group, and an abort (or
 * the timeout) kills the whole group, so a test run's grandchildren stop too; an already aborted signal starts nothing.
 * `scrub: true` starts the child on `scrubEnv(process.env)`: the engine's own git/gh calls do not pass it.
 */
export function nodeRunner() {
  return function run(argv, { cwd, timeoutMs = 600_000, env, stdin, signal, scrub } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve({ code: 130, stdout: '', stderr: 'aborted before it started', ms: 0, timedOut: false, aborted: true })
      const started = Date.now()
      let stdout = ''
      let stderr = ''
      let child
      const group = Boolean(signal) && process.platform !== 'win32'
      try {
        child = spawn(resolveCommand(argv[0]), argv.slice(1), { cwd, env: { ...(scrub ? scrubEnv(process.env) : process.env), ...env }, shell: false, windowsHide: true, detached: group })
      } catch (e) {
        resolve({ code: 127, stdout: '', stderr: e.message, ms: 0, timedOut: false, spawnError: e.code ?? e.message })
        return
      }
      const kill = (sig) => { try { if (group) process.kill(-child.pid, sig); else child.kill(sig) } catch { /* gone */ } }
      let aborted = false
      let ending // the abort's tree kill: the call resolves only after it
      const onAbort = () => {
        aborted = true
        ending = endTree(child.pid).then(() => { child.stdout.destroy(); child.stderr.destroy() }) // a survivor holding the pipes cannot block 'close'
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => kill('SIGTERM'), timeoutMs)
      child.stdout.on('data', (d) => { stdout = (stdout + d).slice(-OUT_MAX) })
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-OUT_MAX) })
      const end = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      // spawnError only for a failed start (`syscall: 'spawn …'`): any other 'error' (a kill, a stdin write) is no config problem
      child.on('error', (e) => { end(); resolve({ code: 127, stdout, stderr: stderr + e.message, ms: Date.now() - started, timedOut: false, ...(String(e.syscall).startsWith('spawn') && { spawnError: e.code ?? e.message }) }) })
      child.on('close', (code) => {
        end()
        const timedOut = !aborted && Date.now() - started >= timeoutMs // same shape as the other runner: 124 and a reason, never an empty stderr
        Promise.resolve(ending).then(() => resolve({ code: aborted ? 130 : timedOut ? 124 : code ?? 1, stdout, stderr: timedOut ? `${stderr}\ntimed out after ${timeoutMs} ms` : stderr, ms: Date.now() - started, timedOut, ...(aborted && { aborted }) }))
      })
      if (stdin !== undefined) child.stdin.end(stdin)
      else child.stdin.end()
    })
  }
}

/**
 * Split a check command into argv. Supports quotes; no pipes, globs or redirects (a check needing them belongs in a
 * package script). On Windows, npm/pnpm/yarn/npx are .cmd shims: they run through `cmd /d /s /c`.
 * @param {string} command
 * @param {string} platform process.platform
 */
export function commandArgv(command, platform = process.platform) {
  // a word is a run of quoted and bare pieces (`--x="a b"` is one word); the quotes are dropped
  const argv = (command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map((w) => w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b))
  if (platform === 'win32' && /^(npm|pnpm|yarn|npx|pnpx)$/i.test(argv[0] || '')) return ['cmd', '/d', '/s', '/c', ...argv]
  return argv
}

// The variables that send git to a repository, index or object store of their own, whatever its cwd (`git rev-parse
// --local-env-vars`, without the two that carry the user's `-c` settings). Spread into a child's env: it inherits none.
export const NO_GIT_SELECTORS = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CONFIG', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS'].map((k) => [k, undefined]))

/** git with safe defaults: never prompts, never runs a pager. Long paths on: without it git for Windows stops halfway through deleting a worktree with a path over 260 characters, and the rest stays on disk. */
export function git(run, repo, args, opts = {}) {
  return run(['git', '-c', 'core.pager=cat', '-c', 'color.ui=false', '-c', 'core.longpaths=true', ...args], { cwd: repo, timeoutMs: 60_000, ...opts })
}

/**
 * The identity of a repo with no git identity: the operating-system user, so the commits name the person who ran Ardhan
 * and not the tool. `@noidentity` marks that git was never configured.
 */
export function osIdentity(read = userInfo) {
  let user = ''
  try { user = read().username } catch { /* no passwd entry for this uid (some containers) */ }
  const name = String(user ?? '').replace(/[^\p{L}\p{N}._ -]/gu, '').replace(/^[. -]+|[. -]+$/g, '') || 'user' // git refuses a name of only punctuation
  return { name, email: `${name.toLowerCase().replaceAll(' ', '-')}@noidentity` }
}
export const FALLBACK_IDENTITY = osIdentity()

/**
 * The commit identity for `repo`, as the four git author and committer env vars: its `git config user.name` and
 * `user.email` (local, then global, then system). A value that is unset, blank or has a CR/LF gives the fallback for both fields.
 */
export async function gitIdentity(run, repo) {
  const read = async (key) => {
    const r = await git(run, repo, ['config', '--get', key])
    return r.code === 0 ? r.stdout.replace(/\n$/, '') : ''
  }
  const [name, email] = [await read('user.name'), await read('user.email')]
  const ok = (v) => v.trim() !== '' && !/[\r\n]/.test(v)
  const id = ok(name) && ok(email) ? { name, email } : FALLBACK_IDENTITY
  return { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email }
}

/** Is a process with this pid running? (EPERM: it is, but another user's.) */
export function alive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Every process as { pid, ppid, pgid }, from one `ps` read. POSIX only. */
function psRows() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' })
  return String(r.stdout || '').split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((a) => a[0] && a.length === 3).map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }))
}

const groupAlive = (g) => { try { process.kill(-g, 0); return true } catch (e) { return e.code === 'EPERM' } }

/**
 * Add to `pids` and `groups` every row that descends from them: a child of a known pid, a member of a known group, and the
 * group of every known pid (never this process's own group). Repeats until nothing new is found.
 */
function growTree(rows, pids, groups) {
  const mine = rows.find((r) => r.pid === process.pid)?.pgid
  for (let more = true; more; ) {
    more = false
    for (const r of rows) if (!pids.has(r.pid) && (pids.has(r.ppid) || groups.has(r.pgid))) { pids.add(r.pid); more = true }
    for (const r of rows) if (pids.has(r.pid) && r.pgid > 1 && r.pgid !== mine && !groups.has(r.pgid)) { groups.add(r.pgid); more = true }
  }
}

/** Every process of `/proc` as { rows: [{ pid, ppid, pgid }], ticks: Map pid → { ticks, ppid } }, or null when `procRoot` is unreadable. */
function procTable(pid, procRoot) {
  let names
  try { names = readdirSync(procRoot) } catch { return null }
  const rows = []
  const ticks = new Map()
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue
    let stat
    try { stat = readFileSync(join(procRoot, n, 'stat'), 'utf8') } catch { continue } // gone since the listing
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ') // after the last ')': the command name may hold spaces and parens
    const [ppid, pgid, utime, stime, cutime, cstime] = [f[1], f[2], f[11], f[12], f[13], f[14]].map(Number)
    if (![ppid, pgid, utime, stime, cutime, cstime].every(Number.isFinite)) continue
    rows.push({ pid: Number(n), ppid, pgid })
    // cutime/cstime: children it has waited for, so a short-lived worker's CPU stays counted; the root's own utime/stime never are
    ticks.set(Number(n), { ticks: (Number(n) === pid ? 0 : utime + stime) + cutime + cstime, ppid })
  }
  return { rows, ticks }
}

const WIN_QUERY_MS = 5000
const WIN_QUERY = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,UserModeTime,KernelModeTime | ConvertTo-Csv -NoTypeInformation'

/** One bounded read of the Win32_Process table as CSV text; null when it fails or times out. Blocks the event loop while it runs. */
function winQuery() {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY], { encoding: 'utf8', timeout: WIN_QUERY_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  return r.error || r.status !== 0 ? null : r.stdout
}

/**
 * The Win32_Process table (CSV text with ProcessId, ParentProcessId, UserModeTime, KernelModeTime) in the shape of `procTable`,
 * or null when `query` fails or its text is no such table. Times are 100 ns units: 100 000 of them are one tick (1/100 s).
 */
function winTable(pid, query) {
  let text
  try { text = query() } catch { return null }
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim())
  const col = (lines.shift() ?? '').split(',').map((h) => h.replace(/"/g, '').trim())
  const at = ['ProcessId', 'ParentProcessId', 'UserModeTime', 'KernelModeTime'].map((h) => col.indexOf(h))
  if (at.includes(-1)) return null
  const rows = []
  const ticks = new Map()
  for (const l of lines) {
    const f = l.split(',').map((c) => c.replace(/"/g, '').trim())
    const [p, ppid, user, kernel] = at.map((i) => Number(f[i]))
    if (![p, ppid, user, kernel].every(Number.isFinite)) continue
    rows.push({ pid: p, ppid, pgid: 0 }) // no process groups on Windows: the tree is the parent links
    ticks.set(p, { ticks: p === pid ? 0 : Math.floor((user + kernel) / 100_000), ppid })
  }
  return rows.length ? { rows, ticks } : null
}

/**
 * The CPU time of every descendant of `pid`, as a Map pid → { ticks, ppid }, in clock ticks of 1/100 s. Linux: utime + stime +
 * cutime + cstime read from `<procRoot>/<pid>/stat`; `pid` itself is in the Map too, with only its cutime + cstime (the children it
 * has waited for): its own utime and stime are left out, so an agent that thinks or streams is not busy, while the CPU of a
 * command it ran and reaped between two samples is still seen. Windows: user + kernel time from one `query` of the Win32_Process
 * table; the root is in the Map with 0 ticks, and a child that exited between samples is lost (no cutime there). Null when the
 * tree cannot be read: another platform, `procRoot` missing, or the query failed, timed out or gave no table.
 * @param {number} pid
 * @param {{ platform?: string, procRoot?: string, query?: () => string | null }} [opts] for tests
 */
export function descendantCpu(pid, { platform = process.platform, procRoot = '/proc', query = winQuery } = {}) {
  const table = platform === 'linux' ? procTable(pid, procRoot) : platform === 'win32' ? winTable(pid, query) : null
  if (!table) return null
  const pids = new Set([pid])
  growTree(table.rows, pids, new Set([pid]))
  const sample = new Map([...pids].filter((p) => table.ticks.has(p)).map((p) => [p, table.ticks.get(p)]))
  if (platform === 'win32') noChildTicks.add(sample)
  return sample
}

/** Samples whose parents never get a reaped child's CPU (Windows): `cpuSince` has nothing to net out there. */
const noChildTicks = new WeakSet()

/**
 * The CPU ticks the tree used between two `descendantCpu` samples. A child that exited and was reaped by a parent still in the
 * tree (the root included, through its cutime + cstime) is gone from `cur` but its ticks are now in that parent's cutime, so
 * they are taken off once; never below 0. A Windows sample has no cutime: an exited child's ticks went to nobody, so taking them
 * off would erase the progress of a sibling that is still running.
 * @param {Map<number, {ticks: number, ppid: number}>} prev
 * @param {Map<number, {ticks: number, ppid: number}>} cur
 */
export function cpuSince(prev, cur) {
  let used = 0
  for (const [p, c] of cur) used += c.ticks - (prev.get(p)?.ticks ?? 0)
  if (!noChildTicks.has(cur)) for (const [p, c] of prev) if (!cur.has(p) && cur.has(c.ppid)) used -= c.ticks
  return Math.max(0, used)
}

/**
 * End `pid`, its process group (even when the leader is already gone) and every descendant, whatever session it is in:
 * SIGTERM, then SIGKILL after `graceMs`; resolves once all are gone, or about 2 s after the SIGKILL. Descendants are kept
 * by pid once seen, so a worker that is reparented stays ours, and every process in the group of `pid` or of a descendant
 * is tracked by group id, so an orphan outlives its group leader's exit. Windows: `taskkill /T /F`, which has no gentle form for a process without a window.
 */
export async function endTree(pid, graceMs = 5000) {
  if (process.platform === 'win32') return void await new Promise((done) => spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }).on('error', done).on('close', done))
  const pids = new Set([pid])
  const groups = new Set([pid])
  const sent = new Set()
  const grow = () => growTree(psRows(), pids, groups)
  const send = (sig) => {
    const targets = [...[...pids].filter((p) => p > 1), ...[...groups].filter((g) => g > 1).map((g) => -g)]
    for (const t of targets) {
      if (sig === 'SIGTERM' && sent.has(t)) continue
      sent.add(t)
      try { process.kill(t, sig) } catch { /* gone */ }
    }
  }
  const started = Date.now()
  let killedAt = 0
  for (let first = true; ; first = false) {
    if (!first) {
      await sleep(100)
      for (const p of pids) if (!alive(p)) pids.delete(p)
      for (const g of groups) if (!groupAlive(g)) groups.delete(g)
      if (!pids.size && !groups.size) return
    }
    grow() // the first time before any signal, while parent links still hold
    if (!killedAt && Date.now() - started >= graceMs) killedAt = Date.now()
    send(killedAt ? 'SIGKILL' : 'SIGTERM')
    if (killedAt && Date.now() - killedAt >= 2000) return
  }
}
