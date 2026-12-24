// `ardhan skills export FILE` / `ardhan skills import FILE [--replace] [--dry-run]`: move your personal skills from
// one machine to another (for example Linux to Windows) as one .tgz file.
//
// The bundle holds ~/.hermes/skills, ~/.agents/skills and ~/.claude/skills, relative to the home folder, so it unpacks
// into the same places under the other machine's home (C:\Users\<you> on Windows). Links are copied as the files they
// point to, because a Windows account cannot make symlinks without admin rights or Developer Mode.
//
// Left out on purpose:
// - Ardhan's own skill (a link into this checkout): `ardhan install` sets it up on the other machine.
// - Hermes hub state (.hub, .locks), .git, node_modules, __pycache__, .venv: machine state, not skill content.
// Export refuses to write a bundle when a file looks like it holds a secret (a private key or an API token).
// Import never overwrites: an existing skill is kept unless --replace, which first moves it to
// <home>/.ardhan/backups/<time>/. It uses the system `tar` (built into Linux, macOS and Windows 10 1803+).
// Without --home, the .hermes/skills part maps to $HERMES_HOME/skills (on Windows: %LOCALAPPDATA%\hermes\skills).
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hermesHome } from './install.js'

const ARDHAN_SKILL = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'ardhan')
export const SKILL_ROOTS = [join('.hermes', 'skills'), join('.agents', 'skills'), join('.claude', 'skills')]
const SKIP = new Set(['.hub', '.locks', '.git', 'node_modules', '__pycache__', '.venv', '.DS_Store'])
const SCAN_MAX = 1024 * 1024 // larger files are data (fonts, indexes, binaries), not hand-written text
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{35}/

const inside = (path, dir) => path === dir || path.startsWith(dir + sep)

// On Windows the system bsdtar, not a Git Bash GNU tar earlier on PATH: GNU tar reads `C:\...` as a remote host.
const SYSTEM_TAR = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : null
const TAR = SYSTEM_TAR && existsSync(SYSTEM_TAR) ? SYSTEM_TAR : 'tar'

/** Where a bundle path (`.hermes/skills/x`, `.agents/skills/y`) lives on this machine. */
function local(home, rel) {
  const hermes = join('.hermes', 'skills')
  if (rel === hermes || rel.startsWith(hermes + sep)) return join(hermesHome(home), 'skills', rel.slice(hermes.length))
  return join(home ?? homedir(), rel)
}

function tar(args) {
  const r = spawnSync(TAR, args, { encoding: 'utf8' })
  if (r.error?.code === 'ENOENT') throw new Error('`tar` is not on PATH (it ships with Linux, macOS and Windows 10 1803 or later)')
  if (r.status !== 0) throw new Error(`tar ${args[0]} failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0]}`)
}

/** Copy `src` into `dst`, following links. Returns nothing; reports through `c`. */
function copyTree(c, src, dst, rel, seen) {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue
    const from = join(src, e.name)
    const name = join(rel, e.name)
    let real
    try { real = realpathSync(from) } catch { c.say(`skipped ${name}: broken link`); continue }
    if (inside(real, ARDHAN_SKILL)) { c.say(`skipped ${name}: Ardhan's own skill (\`ardhan install\` sets it up)`); continue }
    const st = statSync(real)
    if (st.isDirectory()) {
      if (seen.has(real)) { c.say(`skipped ${name}: link loop`); continue }
      mkdirSync(join(dst, e.name), { recursive: true })
      copyTree(c, real, join(dst, e.name), name, new Set([...seen, real]))
    } else if (st.isFile()) {
      if (st.size <= SCAN_MAX && SECRET.test(readFileSync(real, 'latin1'))) c.secrets.push(name)
      copyFileSync(real, join(dst, e.name))
      c.files++
    }
  }
}

const countSkills = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((p) => p.split(/[\\/]/).at(-1) === 'SKILL.md').length : 0)

/** Write the bundle `file` from the skills under `home`. Returns `{ ok, lines }`. */
export function exportSkills(file, { home } = {}) {
  const lines = []
  const c = { say: (s) => lines.push(s), secrets: [], files: 0 }
  const stage = mkdtempSync(join(tmpdir(), 'ardhan-skills-'))
  try {
    const roots = SKILL_ROOTS.filter((r) => existsSync(local(home, r)))
    if (!roots.length) return { ok: false, lines: [`no skills found (looked in ${SKILL_ROOTS.map((r) => local(home, r)).join(', ')})`] }
    for (const r of roots) {
      mkdirSync(join(stage, r), { recursive: true })
      copyTree(c, local(home, r), join(stage, r), r, new Set([realpathSync(local(home, r))]))
    }
    if (c.secrets.length) {
      return { ok: false, lines: [...lines, 'Nothing was written. These files look like they hold a secret (a private key or an API token); remove it, then export again:', ...c.secrets.map((s) => `  ${s}`)] }
    }
    const out = resolve(file)
    mkdirSync(dirname(out), { recursive: true })
    tar(['-czf', out, '-C', stage, ...roots.map((r) => r.split(sep)[0])])
    for (const r of roots) lines.push(`${r}: ${countSkills(join(stage, r))} skills`)
    lines.push(`wrote ${out} (${c.files} files)`, 'On the other machine: ardhan skills import <file> (add --dry-run to see the plan first)')
    return { ok: true, lines }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Check that an unpacked bundle holds only the skill roots and no links. Returns the problem, or undefined. */
function invalid(stage, rel = '') {
  for (const e of readdirSync(join(stage, rel), { withFileTypes: true })) { // own walk: a recursive readdir follows links
    const p = join(rel, e.name)
    const top = p.split(sep).slice(0, 2).join(sep)
    if (!SKILL_ROOTS.includes(top) && !SKILL_ROOTS.some((r) => r.startsWith(p + sep))) return `unexpected path ${p}`
    if (e.isSymbolicLink()) return `link at ${p}`
    if (e.isDirectory()) { const bad = invalid(stage, p); if (bad) return bad }
  }
}

/** Put the skills from bundle `file` under `home`. Returns `{ ok, lines }`. */
export function importSkills(file, { home, replace = false, dry = false, now = new Date() } = {}) {
  const lines = []
  const say = (s) => lines.push(`${dry ? '[dry-run] ' : ''}${s}`)
  const backups = join(home ?? homedir(), '.ardhan', 'backups', now.toISOString().replace(/[:.]/g, '-'))
  const count = { added: 0, kept: 0, replaced: 0 }
  const stage = mkdtempSync(join(tmpdir(), 'ardhan-skills-'))
  try {
    tar(['-xzf', resolve(file), '-C', stage])
    const bad = invalid(stage)
    if (bad) return { ok: false, lines: [`not a skills bundle (${bad}); nothing was changed`] }
    const place = (rel) => { // one skill folder or one loose file
      const src = join(stage, rel)
      const dst = local(home, rel)
      if (lstatSync(dst, { throwIfNoEntry: false })) {
        if (!replace) { count.kept++; return say(`kept existing ${rel} (--replace swaps it, after a backup)`) }
        if (!dry) { mkdirSync(dirname(join(backups, rel)), { recursive: true }); renameSync(dst, join(backups, rel)) }
        count.replaced++
        say(`replaced ${rel} (old one in ${join(backups, rel)})`)
      } else {
        count.added++
        say(`added ${rel}`)
      }
      if (!dry) { mkdirSync(dirname(dst), { recursive: true }); cpSync(src, dst, { recursive: true }) }
    }
    const walk = (rel) => {
      for (const e of readdirSync(join(stage, rel), { withFileTypes: true })) {
        const child = join(rel, e.name)
        const dst = lstatSync(local(home, child), { throwIfNoEntry: false })
        // a category folder (no SKILL.md) merges into the existing one; a skill folder or file is placed whole
        if (e.isDirectory() && !existsSync(join(stage, child, 'SKILL.md')) && (!dst || dst.isDirectory())) walk(child)
        else place(child)
      }
    }
    for (const r of SKILL_ROOTS) if (existsSync(join(stage, r))) walk(r)
    say(`${count.added} added, ${count.kept} kept, ${count.replaced} replaced under ${SKILL_ROOTS.map((r) => local(home, r)).join(', ')}`)
    if (count.added + count.replaced) say('restart Hermes, Claude Code and Codex so they load the new skills')
    return { ok: true, lines }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
