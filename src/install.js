// `ardhan install <hermes|claude-code|codex|all> [--dry-run] [--uninstall] [--home DIR]`: sets a host up so Ardhan is
// usable from its chat. Idempotent: a second install changes nothing. Every JSON file is backed up to
// `<home>/.ardhan/backups/<time>/` before its first change. Ardhan's own entries are recognised by their command
// (it contains `bin/ardhan.mjs hook`), so --uninstall removes exactly those and the links Ardhan made; a foreign file
// at a link path is left alone and reported. Nothing here reads or writes outside `home` (default: the user's home).
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWrite } from './store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'bin', 'ardhan.mjs')
// The skills every host gets, one copy each in this repo: `ardhan` (the flow), `ardhan-run-ops` (the user's standing
// rules and pitfalls) and `coding-agent-harness` (changing and judging Ardhan itself). A rule edited here reaches every
// host and, through git, every device. Client-project specifics stay out of this repo (a local skill per device).
const SKILLS = ['ardhan', 'ardhan-run-ops', 'coding-agent-harness']
const skillDir = (name) => join(ROOT, 'skills', name)
const MARK = 'bin/ardhan.mjs hook'
export const INSTALL_HOSTS = ['hermes', 'claude-code', 'codex']

/**
 * The Hermes home: `env.HERMES_HOME` when no `home` is given (Windows installs keep it in %LOCALAPPDATA%\hermes),
 * else `<home>/.hermes`, so an explicit home (a test, `--home DIR`) never leaks into the real one.
 */
export const hermesHome = (home, env = process.env) => (home === undefined && env.HERMES_HOME) || join(home ?? homedir(), '.hermes')

// [event, `ardhan hook` verb, matcher, timeout in seconds]. Claude Code and Codex name the three events the same way.
// The Stop hook runs the project's checks, so it gets minutes, not seconds.
const EVENTS = [['UserPromptSubmit', 'prompt', undefined, 30], ['PreToolUse', 'tool', 'Bash', 30], ['Stop', 'stop', undefined, 600]]

/** A path as one shell word without quotes (so the command still contains `bin/ardhan.mjs hook`); Windows paths use `/`. */
const shellPath = (p) => (sep === '\\' ? p.replaceAll(sep, '/') : p).replace(/[^\w@%+=:,./-]/g, '\\$&')

function hookEntries(host) {
  return EVENTS.map(([event, verb, matcher, timeout]) => ({
    event,
    group: { ...(matcher && { matcher }), hooks: [{ type: 'command', command: `node ${shellPath(CLI)} hook ${verb} --host ${host}`, timeout }] },
  }))
}

// an entry from an older install on Windows has `\\`-escaped backslashes in its path
const ours = (h) => String(h?.command ?? '').replace(/\\+/g, '/').includes(MARK)

/** Remove Ardhan's hooks from one event of a settings object (other hooks in the same group stay). */
function strip(data, event) {
  const groups = data.hooks[event]
  data.hooks[event] = groups.flatMap((g) => {
    const keep = g.hooks?.filter((h) => !ours(h))
    if (!keep || keep.length === g.hooks.length) return [g]
    return keep.length ? [{ ...g, hooks: keep }] : []
  })
  if (!data.hooks[event].length) delete data.hooks[event]
}

/** Create or remove a symlink `path` → `target`. Only a link that points at `target` counts as Ardhan's. */
function link(c, target, path) {
  let st
  try { st = lstatSync(path) } catch (e) { if (e.code !== 'ENOENT') throw e }
  const mine = st?.isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === target
  if (c.uninstall) {
    if (!st) return c.say(`nothing at ${path}`)
    if (!mine) return c.say(`left alone ${path}: not a link to ${target}`)
    if (!c.dry) unlinkSync(path)
    return c.say(`removed link ${path}`)
  }
  if (mine) return c.say(`already linked ${path}`)
  if (st) return c.say(`left alone ${path}: it exists and is not a link to ${target} (move it away, then install again)`)
  if (!c.dry) {
    mkdirSync(dirname(path), { recursive: true })
    // A folder gets a junction on Windows, which needs no privilege; other systems ignore the type
    try { symlinkSync(target, path, statSync(target).isDirectory() ? 'junction' : 'file') } catch (e) {
      if (e.code !== 'EPERM') throw e
      c.ok = false
      return c.say(`FAILED: could not link ${path} → ${target}: Windows makes a file link only with Developer Mode on (Settings > System > For developers) or as administrator; turn it on, then install again`)
    }
  }
  c.say(`linked ${path} → ${target}`)
}

/** Write the small script `text` at `path`, or remove it. Ours only when its text is exactly this one, like a link that points at its target. */
function script(c, path, text) {
  const have = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  if (c.uninstall) {
    if (have === undefined) return c.say(`nothing at ${path}`)
    if (have !== text) return c.say(`left alone ${path}: it does not run ${CLI}`)
    if (!c.dry) unlinkSync(path)
    return c.say(`removed ${path}`)
  }
  if (have === text) return c.say(`already written ${path}`)
  if (have !== undefined) return c.say(`left alone ${path}: it exists and does not run ${CLI} (move it away, then install again)`)
  if (!c.dry) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode: 0o755 }) }
  c.say(`wrote ${path} (it runs ${CLI})`)
}

/**
 * The shared CLI on PATH: the `ardhan` link. Windows gets two scripts that name the CLI's real path instead: `ardhan` for a bash, which hands node
 * the link's own `/c/…` path and node cannot open that when path conversion is off (as in the Hermes terminal), and `ardhan.cmd` for
 * PowerShell and cmd, which open an extensionless file in an editor.
 */
function cli(c, bin) {
  if (process.platform !== 'win32') return link(c, CLI, bin)
  // the link of an older install goes first: writing through it would overwrite the CLI itself
  const old = lstatSync(bin, { throwIfNoEntry: false })?.isSymbolicLink() && resolve(dirname(bin), readlinkSync(bin)) === CLI
  if (old) {
    if (!c.dry) unlinkSync(bin)
    c.say(`removed link ${bin}`)
  }
  if (!old || !(c.dry || c.uninstall)) script(c, bin, `#!/bin/sh\nexec node ${shellPath(CLI)} "$@"\n`)
  script(c, `${bin}.cmd`, `@node "${CLI}" %*\r\n`)
}

/** Add Ardhan's three hooks to a Claude Code / Codex hooks file, or remove them. */
function hooksFile(c, file, host) {
  const real = existsSync(file) ? realpathSync(file) : file // a settings file that is itself a symlink stays one
  const text = existsSync(real) ? readFileSync(real, 'utf8') : undefined
  if (text === undefined && c.uninstall) return c.say(`no ${file}: no hooks to remove`)
  let data
  try { data = text?.trim() ? JSON.parse(text) : {} } catch (e) { throw new Error(`${file} is not valid JSON (${e.message}); fix it first, nothing was changed`) }
  const next = structuredClone(data)
  if (next.hooks !== undefined && (typeof next.hooks !== 'object' || next.hooks === null || Array.isArray(next.hooks))) throw new Error(`${file}: "hooks" is not an object; nothing was changed`)
  next.hooks ??= {}
  for (const { event } of EVENTS) if (next.hooks[event] !== undefined && !Array.isArray(next.hooks[event])) throw new Error(`${file}: hooks.${event} is not a list; nothing was changed`)
  for (const { event, group } of hookEntries(host)) {
    if (c.uninstall) { if (next.hooks[event]) strip(next, event); continue }
    const has = next.hooks[event]?.some((g) => g.matcher === group.matcher && g.hooks?.some((h) => h.command === group.hooks[0].command))
    if (has) continue
    if (next.hooks[event]) strip(next, event) // an older Ardhan entry (the checkout moved): replace it
    next.hooks[event] = [...(next.hooks[event] ?? []), group]
  }
  if (!Object.keys(next.hooks).length) delete next.hooks
  if (JSON.stringify(next) === JSON.stringify(data)) return c.say(c.uninstall ? `no Ardhan hooks in ${file}` : `hooks already in ${file}`)
  if (text !== undefined) {
    const copy = join(c.home, '.ardhan', 'backups', c.stamp, relative(c.home, file))
    if (!c.dry) { mkdirSync(dirname(copy), { recursive: true }); copyFileSync(real, copy) }
    c.say(`backed up ${file} → ${copy}`)
  }
  if (!c.dry) { mkdirSync(dirname(real), { recursive: true }); atomicWrite(real, `${JSON.stringify(next, null, 2)}\n`) }
  c.say(c.uninstall ? `removed Ardhan hooks from ${file}` : `added UserPromptSubmit, PreToolUse and Stop hooks to ${file}`)
}

/** `name` on PATH; on Windows only `name` + a PATHEXT suffix (`hermes.exe`, `hermes.cmd`): an extensionless file does not run there. */
function onPath(name, env) {
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : ['']
  return (env.PATH ?? '').split(delimiter).filter(Boolean).flatMap((d) => exts.map((x) => join(d, name + x))).find((p) => existsSync(p))
}

function hermes(c) {
  const h = c.hermesHome
  const verb = c.uninstall ? 'disable' : 'enable'
  if (c.uninstall) enablePlugin(c, verb) // switch it off before its link goes
  link(c, join(ROOT, 'hosts', 'hermes', 'ardhan'), join(h, 'plugins', 'ardhan'))
  for (const s of SKILLS) link(c, skillDir(s), join(h, 'skills', 'software-development', s))
  if (!c.uninstall) {
    enablePlugin(c, verb)
    c.say('restart the Hermes gateway to load the plugin (not done here)')
  }
}

function enablePlugin(c, verb) {
  const exe = onPath('hermes', c.env)
  if (!exe) return c.say(`skipped \`hermes plugins ${verb} ardhan\`: hermes is not on PATH (run it yourself when it is)`)
  if (c.dry) return c.say(`would run: hermes plugins ${verb} ardhan`)
  // HERMES_HOME is the folder the links went to, so a test or a second account never touches another Hermes home.
  // A .cmd/.bat runs only through cmd.exe; the arguments are fixed words, so the shell adds no risk.
  const batch = /\.(cmd|bat)$/i.test(exe)
  const r = spawnSync(batch ? `"${exe}"` : exe, ['plugins', verb, 'ardhan'], { encoding: 'utf8', timeout: 60_000, shell: batch, env: { ...c.env, HOME: c.home, HERMES_HOME: c.hermesHome } })
  if (r.status === 0) return c.say(`ran: hermes plugins ${verb} ardhan`)
  c.ok = false
  c.say(`FAILED: hermes plugins ${verb} ardhan (${r.error?.message ?? (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n')[0]})`)
}

function claudeCode(c) {
  const d = join(c.home, '.claude')
  hooksFile(c, join(d, 'settings.json'), 'claude-code')
  for (const s of SKILLS) link(c, skillDir(s), join(d, 'skills', s))
  link(c, join(ROOT, 'hosts', 'claude-code', 'commands', 'ardhan.md'), join(d, 'commands', 'ardhan.md'))
}

function codex(c) {
  hooksFile(c, join(c.home, '.codex', 'hooks.json'), 'codex')
  for (const s of SKILLS) link(c, skillDir(s), join(c.home, '.agents', 'skills', s))
}

const SETUP = { hermes, 'claude-code': claudeCode, codex }

/**
 * Set a host up (or take it down). Returns `{ lines, ok }`: what was done, in order.
 * `home` is the home folder to work in (tests pass a temporary one); `env` supplies PATH for finding `hermes`.
 * Hermes goes to `hermesHome(home, env)`.
 * shortcut: the shared `~/.local/bin/ardhan` is removed only by `all --uninstall` (other hosts still use it).
 */
export function install(host, { home, dry = false, uninstall = false, env = process.env, now = new Date() } = {}) {
  const hermes = hermesHome(home, env)
  home ??= homedir()
  const hosts = host === 'all' ? INSTALL_HOSTS : INSTALL_HOSTS.includes(host) ? [host] : null
  if (!hosts) throw new Error(`install needs one of: ${INSTALL_HOSTS.join(', ')}, all`)
  const lines = []
  const c = { home, hermesHome: hermes, dry, uninstall, env, ok: true, stamp: now.toISOString().replace(/[:.]/g, '-'), say: (s) => lines.push(`${dry ? '[dry-run] ' : ''}${s}`) }
  const bin = join(home, '.local', 'bin', 'ardhan')
  for (const h of hosts) {
    c.say(`${h}:`)
    SETUP[h](c)
    if (!uninstall) cli(c, bin)
  }
  if (uninstall && host === 'all') cli(c, bin)
  else if (uninstall) c.say(`kept ${bin}: other hosts use it (\`ardhan install all --uninstall\` removes it)`)
  else if (!(env.PATH ?? '').split(delimiter).includes(dirname(bin))) c.say(`note: ${dirname(bin)} is not on PATH`)
  return { lines, ok: c.ok }
}