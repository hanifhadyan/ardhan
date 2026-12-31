// Where a repo stands: HEAD, a fingerprint of the working tree, and the files already changed before the agent
// started (with content hashes), so the user's own uncommitted edits are never counted as the agent's change.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { git } from './proc.js'
import { AGENT_DIRS, jsWorkspace, namesFolder, repoPrefs } from './checks.js'

export async function toplevel(run, cwd, opts) {
  const r = await git(run, cwd, ['rev-parse', '--show-toplevel'], opts)
  return r.code === 0 ? r.stdout.trim().replace(/\//g, process.platform === 'win32' ? '\\' : '/') : null
}

/** Is `dir` itself a git work tree? A folder git no longer links, or one inside a parent repo, is not. */
export async function isWorkTree(run, dir) {
  const top = await toplevel(run, dir)
  if (!top) return false
  const real = async (p) => (process.platform === 'win32' ? (await realpath(p)).toLowerCase() : realpath(p))
  return (await real(top)) === (await real(dir))
}

export async function head(run, repo) {
  const r = await git(run, repo, ['rev-parse', 'HEAD'])
  return r.code === 0 ? r.stdout.trim() : ''
}

async function untracked(run, repo) {
  const r = await git(run, repo, ['ls-files', '--others', '--exclude-standard', '-z'])
  return r.stdout.split('\0').filter((n) => n && !AGENT_DIRS.test(n))
}

/** {path: changed lines} since `base` (committed or not), untracked files included. */
export async function changes(run, repo, base) {
  let ref = base
  if (!ref || (await git(run, repo, ['cat-file', '-e', `${ref}^{commit}`])).code !== 0) ref = 'HEAD'
  const out = {}
  const r = await git(run, repo, ['diff', '--numstat', '-z', ref])
  // -z numstat: "added\tdeleted\tpath\0" (renames: "a\td\t\0old\0new\0")
  const parts = r.stdout.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i])
    if (!m) continue
    let path = m[3]
    if (path === '') { path = parts[i + 2]; i += 2 }
    if (!path || AGENT_DIRS.test(path)) continue
    out[path] = (Number(m[1]) || 0) + (Number(m[2]) || 0)
  }
  for (const name of await untracked(run, repo)) {
    try {
      const text = await readFile(join(repo, name), 'utf8')
      out[name] = text.split('\n').length
    } catch { out[name] = 0 }
  }
  return out
}

const ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' } // git's C quoting; other bytes are octal

/** A path as `git diff` prints it: C-quoted when it holds a quote, backslash or control character. */
function unquote(p) {
  if (!p.startsWith('"')) return p
  return p.slice(1, -1).replace(/\\([abtnvfr"\\]|[0-7]{3})/g, (_, c) => ESCAPES[c] ?? String.fromCharCode(parseInt(c, 8)))
}

/** `addedLines(...)[UNREAD]`: [{file, why}] that could not be read. Whoever judges the change must not call it clean. */
export const UNREAD = Symbol('unread')
/** `addedLines(...)[BINARY]`: the files left out for a NUL (binary, or text in UTF-16). Nothing that reads added lines has seen them. */
export const BINARY = Symbol('binary')
const DIFF_MAX = 128 * 1024 * 1024
const FILE_MAX = 16 * 1024 * 1024
const DEP_LINKS = /(^|\/)(node_modules|\.venv|venv)(\/|$)/ // dependency folders the engine links in: never part of a change

/** The first part of `parts` under `root` that is a link, or the final one when it is no regular file; null when the path is plain (or not there yet). */
export function linkedPart(root, parts) {
  let p = root
  for (let i = 0; i < parts.length; i++) {
    p = join(p, parts[i])
    let st
    try { st = lstatSync(p) } catch { return null }
    if (st.isSymbolicLink() || (i < parts.length - 1 ? !st.isDirectory() : !st.isFile())) return parts.slice(0, i + 1).join('/')
  }
  return null
}

/** The text of `root`'s own file `rel`: a regular file reached through no link, of bounded size. → {text} | {why} ('gone': not there). */
export async function readConfined(root, rel) {
  const parts = rel.split('/')
  if (isAbsolute(rel) || parts.includes('..')) return { why: 'the path leaves the repo' }
  if (linkedPart(root, parts)) return { why: 'a link, or no regular file' }
  try {
    if ((await stat(join(root, rel))).size > FILE_MAX) return { why: `larger than ${FILE_MAX >> 20} MB` }
    return { text: await readFile(join(root, rel), 'utf8') }
  } catch (e) { return { why: e.code === 'ENOENT' ? 'gone' : `unreadable (${e.code ?? 'error'})` } }
}

/**
 * The whole output of `git <sub> …` (a diff or a log), through a file: a runner keeps only the tail of a long stdout.
 * The file sits in the repo's git folder, so an unusable temp folder cannot stop the scan. Throws when git fails or the
 * output is too large to read.
 */
export async function gitText(run, repo, sub, args) {
  const at = await git(run, repo, ['rev-parse', '--absolute-git-dir'])
  if (at.code !== 0) throw new Error(`git ${sub} failed (exit ${at.code}): ${at.stderr.trim().slice(-200)}`)
  const dir = mkdtempSync(join(at.stdout.trim(), 'ardhan-diff-'))
  const file = join(dir, 'out')
  try {
    const r = await git(run, repo, ['-c', 'core.quotepath=off', sub, `--output=${file}`, ...args])
    if (r.code !== 0) throw new Error(`git ${sub} failed (exit ${r.code}): ${r.stderr.trim().slice(-200)}`)
    if ((await stat(file)).size > DIFF_MAX) throw new Error(`git ${sub} output is larger than ${DIFF_MAX >> 20} MB`)
    return await readFile(file, 'utf8')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** What `parseDiff` reads: every file as text (a `.gitattributes` entry cannot hide one as binary), with no custom driver. */
export const DIFF_FLAGS = ['-U0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/']

/** {path: [{line, text}]} of the lines a `DIFF_FLAGS` diff adds, line-end `\r` cut. Agent folders and binary files (a NUL) are left out unless `all`. */
export function parseDiff(diff, { all = false } = {}) {
  const out = {}
  let path = null
  let at = 0
  for (const l of diff.split('\n')) {
    let m
    if (l.startsWith('diff --git ')) path = null
    else if ((m = /^\+\+\+ ([\s\S]*?)\t?$/.exec(l)) && path === null) path = m[1] === '/dev/null' || (!all && AGENT_DIRS.test(unquote(m[1]).slice(2))) ? false : unquote(m[1]).slice(2)
    else if (path && (m = /^@@ -\S+ \+(\d+)/.exec(l))) at = Number(m[1])
    else if (path && l.startsWith('+')) (out[path] ??= []).push({ line: at++, text: l.slice(1).replace(/\r$/, '') })
  }
  if (all) return out
  const binary = Object.keys(out).filter((file) => out[file].some((x) => x.text.includes('\0')))
  for (const file of binary) delete out[file]
  if (binary.length) out[BINARY] = binary
  return out
}

/**
 * Where the lines of the old side of a `DIFF_FLAGS --no-renames` diff are on the new side → (path, line) => the new line
 * number, or null when the diff changed or removed that line. A file the diff does not name did not change.
 */
export function lineMap(diff) {
  const hunks = {}
  let path = null
  for (const l of diff.split('\n')) {
    let m
    if (l.startsWith('diff --git ')) path = null
    else if ((m = /^--- ([\s\S]*?)\t?$/.exec(l)) && path === null) path = m[1] === '/dev/null' ? false : unquote(m[1]).slice(2)
    else if (path && (m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l))) (hunks[path] ??= []).push([Number(m[1]), Number(m[2] ?? 1), Number(m[3] ?? 1)])
  }
  return (file, line) => {
    let shift = 0
    for (const [start, gone, added] of Object.hasOwn(hunks, file) ? hunks[file] : []) {
      if (line < start || (!gone && line === start)) break // a hunk that removes nothing sits after `start`
      if (line < start + gone) return null
      shift += added - gone
    }
    return line + shift
  }
}

/**
 * {path: [{line, text}]}: the lines added since `base` (committed or not) with their line number in the file, untracked
 * files included (`parseDiff` says what is left out). A deleted file has no added lines. A file that could not be read is
 * listed under `[UNREAD]`; a diff that cannot be read whole throws.
 */
export async function addedLines(run, repo, base) {
  let ref = base
  if (!ref || (await git(run, repo, ['cat-file', '-e', `${ref}^{commit}`])).code !== 0) ref = 'HEAD'
  const out = parseDiff(await gitText(run, repo, 'diff', [...DIFF_FLAGS, ref]))
  const unread = []
  const binary = out[BINARY] ?? []
  for (const name of await untracked(run, repo)) {
    if (DEP_LINKS.test(name)) continue
    const { text, why } = await readConfined(repo, name)
    if (why) { if (why !== 'gone') unread.push({ file: name, why }); continue }
    if (text.includes('\0')) { binary.push(name); continue }
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === '') lines.pop()
    out[name] = lines.map((t, i) => ({ line: i + 1, text: t }))
  }
  if (unread.length) out[UNREAD] = unread
  if (binary.length) out[BINARY] = binary
  return out
}

export async function fileHash(repo, path) {
  try { return createHash('sha256').update(await readFile(join(repo, path))).digest('hex') } catch { return 'missing' }
}

/** sha256 of `root`'s own file `rel`; 'missing' when it is not there; null when it is no plain file of bounded size (a link, a folder, too large, unreadable). */
export async function plainHash(root, rel) {
  if (linkedPart(root, rel.split('/'))) return null
  try {
    if ((await stat(join(root, rel))).size > FILE_MAX) return null // shortcut: a larger file always counts as changed, stream it if one costs review rounds
    return createHash('sha256').update(await readFile(join(root, rel))).digest('hex')
  } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : null }
}

/** {path: plainHash} of the uncommitted files, untracked included: what a reviewer reads beyond HEAD. */
export async function uncommittedHashes(run, repo) {
  const tracked = (await git(run, repo, ['diff', '--name-only', '-z', '--no-renames', 'HEAD'])).stdout.split('\0')
  const out = {}
  for (const path of [...tracked, ...(await untracked(run, repo))]) {
    if (path && !AGENT_DIRS.test(path) && !DEP_LINKS.test(path)) out[path] = await plainHash(repo, path)
  }
  return out
}

/**
 * `git status --porcelain` of the checkout `cwd` without the untracked dependencies in its package folders `depDirs`: with no
 * ignore rule over them they are still not work. A tracked file below node_modules stays, and a failed status is returned as it is.
 */
export async function treeStatus(run, cwd, depDirs) {
  if (!depDirs?.length) return git(run, cwd, ['status', '--porcelain'])
  const r = await git(run, cwd, ['status', '--porcelain', '-z']) // -z: no name is quoted
  if (r.code !== 0) return r
  const fields = r.stdout.split('\0')
  let stdout = ''
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]
    if (!entry) continue
    const [state, path] = [entry.slice(0, 2), entry.slice(3)]
    if (state === '??' && depDirs.some((d) => `${path}/`.startsWith(`${d}/node_modules/`))) continue
    stdout += /[RC]/.test(state) ? `${state} ${fields[++i]} -> ${path}\n` : `${entry}\n` // a rename: the old name follows
  }
  return { ...r, stdout }
}

/** Files a test or build run writes as a side effect; they are never part of a change. */
export const BUILD_CACHE = /(^|\/)(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.nyc_output|\.turbo)(\/|$)|\.py[co]$/

/** Changes when the code changes: HEAD, tracked edits, and untracked files (name, size, mtime) except build caches. */
export async function fingerprint(run, repo) {
  const h = createHash('sha256')
  h.update(await head(run, repo))
  h.update((await git(run, repo, ['diff', 'HEAD'])).stdout)
  for (const name of (await untracked(run, repo)).filter((n) => !BUILD_CACHE.test(n)).sort().slice(0, 5000)) {
    try {
      const st = await stat(join(repo, name))
      h.update(`${name}\0${st.size}\0${st.mtimeMs}\n`)
    } catch { h.update(name) }
  }
  return h.digest('hex')
}

/** Hash of what an install reads: lockfiles, pnpm-workspace.yaml and every tracked package.json; null when there is no package.json. */
export async function depsStamp(run, dir) {
  const r = await git(run, dir, ['ls-files', '-z', '--', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'pnpm-workspace.yaml', ':(glob)**/package.json'])
  const names = r.stdout.split('\0').filter(Boolean)
  if (!names.some((n) => n === 'package.json' || n.endsWith('/package.json'))) return null
  const h = createHash('sha256')
  for (const n of names) h.update(`${n}\0${await fileHash(dir, n)}\n`)
  return h.digest('hex')
}

export const LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json']
// the file a package manager writes into the node_modules it installed → the lockfile that install came from
const MARKERS = { '.modules.yaml': 'pnpm-lock.yaml', '.yarn-integrity': 'yarn.lock', '.package-lock.json': 'package-lock.json' }

/** Is `folder` a folder of `root` itself, reached through no link? */
export function ownFolder(root, folder) {
  try { return realpathSync(join(root, folder)) === join(realpathSync(root), folder) } catch { return false }
}

/** What `dir/node_modules` is: 'none', 'real', 'link' (or reached through one), or 'unknown' when it cannot be inspected. */
export function depState(dir) {
  const nm = join(dir, 'node_modules')
  try {
    if (lstatSync(nm).isSymbolicLink()) return 'link'
    return realpathSync(nm) === join(realpathSync(dir), 'node_modules') ? 'real' : 'link'
  } catch (e) { return e.code === 'ENOENT' ? 'none' : 'unknown' }
}

/** May a link still sit at `dir/node_modules`? Then nothing is installed into it or removed below it. */
export const linkLeft = (dir) => ['link', 'unknown'].includes(depState(dir))

/** Why nothing may be installed in `folder` of the checkout `root` ('' is the root), checked right before an install; null when it may. */
export function installBlocker(root, folder) {
  if (folder && !ownFolder(root, folder)) return 'it is a link, or is reached through one'
  return linkLeft(join(root, folder)) ? 'a node_modules link is still there' : null
}

/**
 * Where the dependencies of the tree `dir` go. With a package.json at its root: the root (''). Without one: the package folders
 * (a tracked package.json and lockfile of their own) that one of `checks` names. → { folders, skipped: [{folder, why}], error? }
 * With `error` the folders are unknown, not absent.
 */
export async function depFolders(run, dir, checks) {
  if (existsSync(join(dir, 'package.json'))) return { folders: [''], skipped: [] }
  const failed = (r) => ({ folders: [], skipped: [], error: `git ls-files failed (exit ${r.code}): ${r.stderr.trim().slice(-200)}` })
  const r = await git(run, dir, ['ls-files', '-z', '--', ...['package.json', ...LOCKS].map((f) => `:(glob)**/${f}`)])
  if (r.code !== 0) return failed(r)
  // a tracked link to a folder has no tracked package.json below it: it is found by its own entry (mode 120000)
  const all = await git(run, dir, ['ls-files', '-s', '-z'])
  if (all.code !== 0) return failed(all)
  const files = new Set(r.stdout.split('\0').filter((f) => f && !/(^|\/)node_modules\//.test(f) && existsSync(join(dir, f))))
  const commands = checks.flatMap((c) => [c.command, c.related])
  const named = (folder) => commands.some((c) => namesFolder(c, folder))
  const linked = 'it is a link, or is reached through one'
  const isLink = (p) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }
  const links = all.stdout.split('\0').filter((l) => l.startsWith('120000 ')).map((l) => l.slice(l.indexOf('\t') + 1))
    .filter((f) => !/(^|\/)node_modules(\/|$)/.test(f) && isLink(join(dir, f)))
  // nothing below a tracked link is tracked, so a package there is found by the paths a command names (read, never written)
  const reached = (command, link) => {
    const words = String(command ?? '').replace(/\\/g, '/').split(/[\s'"`=(;&|<>,:]+/).map((w) => w.replace(/^\.\//, ''))
    const below = words.filter((w) => w.startsWith(`${link}/`)).flatMap((w) => w.split('/').filter(Boolean).map((_, i, parts) => parts.slice(0, i + 1).join('/')))
    return [link, ...below]
      .filter((p) => !/(^|\/)(\.\.|node_modules)(\/|$)/.test(p) && namesFolder(command, p) && existsSync(join(dir, p, 'package.json')))
      .sort((a, b) => b.split('/').length - a.split('/').length)[0] // the deepest package
  }
  const folders = []
  const skipped = [...new Set(commands.flatMap((c) => links.map((l) => reached(c, l))).filter(Boolean))].map((folder) => ({ folder, why: linked }))
  // sorted by folder, so an outer one comes before one nested in it: its reinstall removes the node_modules below it
  for (const folder of [...files].filter((f) => posix.basename(f) === 'package.json' && f !== 'package.json').map((f) => posix.dirname(f)).sort()) {
    const locked = LOCKS.some((l) => files.has(`${folder}/${l}`))
    if (!named(folder)) { if (locked) skipped.push({ folder, why: 'no check names it' }) }
    else if (!ownFolder(dir, folder)) skipped.push({ folder, why: linked })
    else if (!locked) skipped.push({ folder, why: 'it has no lockfile of its own' })
    else folders.push(folder)
  }
  return { folders, skipped }
}

// a dependency on a folder of the repo: its link inside the main checkout's node_modules leads to the main checkout's code
const LOCAL_DEP = /^(?:file|link|portal):|^\.{0,2}\//
const strings = (v) => (typeof v === 'string' ? [v] : Object.values(v ?? {}).flatMap(strings))
function hasLocalDep(dir) {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const flat = [p.dependencies, p.devDependencies, p.optionalDependencies, p.peerDependencies].flatMap((d) => Object.values(d ?? {}))
    return [...flat, ...strings([p.resolutions, p.overrides, p.pnpm?.overrides])].some((v) => LOCAL_DEP.test(v)) // overrides nest
  } catch { return true } // unreadable: install
}

/**
 * May `folder` of the checkout `root` use the main checkout's node_modules? Only when the lockfile the install came from (its
 * marker says which; no marker, no link) and the package.json are the same in both, the package depends on no local folder,
 * is no workspace and the repo does not need real installs.
 */
function linkable(repo, root, folder) {
  const [main, dir] = [join(repo, folder), join(root, folder)]
  const same = (f) => { try { return readFileSync(join(main, f)).equals(readFileSync(join(dir, f))) } catch { return false } }
  if (!ownFolder(repo, folder) || !ownFolder(root, folder) || jsWorkspace(dir) || repoPrefs(repo).realDeps || hasLocalDep(dir)) return false
  const locks = Object.keys(MARKERS).filter((m) => existsSync(join(main, 'node_modules', m))).map((m) => MARKERS[m])
  return locks.length > 0 && locks.every(same) && same('package.json')
}

// `node_modules/` ignores a folder but not a symlink: an unignored link would be committed
const linkIgnored = async (run, root, folder) => (await git(run, root, ['check-ignore', '-q', '--', `${folder}/node_modules`])).code === 0

/** Link the main checkout's node_modules of `folder` into the checkout `root` → linked. */
export async function linkFolderDeps(run, repo, root, folder) {
  if (!linkable(repo, root, folder)) return false
  const nm = join(root, folder, 'node_modules')
  try { symlinkSync(join(repo, folder, 'node_modules'), nm, 'junction') } catch { return false }
  if (await linkIgnored(run, root, folder)) return true
  unlinkLink(nm) // one that stays is caught by installBlocker
  return false
}

/** Is the link at `folder/node_modules` of `root` still one linkFolderDeps would make? The main checkout may have moved on. */
export async function linkStands(run, repo, root, folder) {
  try {
    if (relative(join(repo, folder, 'node_modules'), resolve(root, folder, readlinkSync(join(root, folder, 'node_modules'))))) return false
  } catch { return false }
  return linkable(repo, root, folder) && linkIgnored(run, root, folder)
}

/** Remove the link `path` itself, never what it points to → false when it is still there. */
export function unlinkLink(path) {
  try { unlinkSync(path) } catch { try { rmdirSync(path) } catch { return false } }
  return true
}

/** Does the link `path` below the checkout `root` lead into the main checkout `repo`: one the engine made? */
function intoMain(path, root, repo) {
  const real = (p) => { try { return realpathSync(p) } catch { return resolve(p) } }
  const within = (base, p) => [resolve(base), real(base)].some((b) => { const r = relative(b, p); return !isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`) })
  let target
  try { target = resolve(dirname(path), readlinkSync(path)) } catch { return true } // unreadable: unlinking removes only the link
  const leads = [target, real(target)] // the target as written: the main checkout's node_modules may itself be a link
  return !leads.some((t) => within(root, t)) && leads.some((t) => within(repo, t))
}

/**
 * Unlink the dependency links of the checkout `root`, before it is removed: a removal that goes through one deletes the main
 * checkout's packages. The root's node_modules link always; with `all` (a checkout with no root package.json, or one that had
 * package folders) also every node_modules link below that leads into the main checkout `repo`, whatever today's package
 * folders are. A folder in `keep` keeps its link. Never follows a link.
 * → false when a link is left or a folder could not be read (`onFail(path, why)` names it): remove nothing then.
 */
export function unlinkDepLinks(root, { repo, all = !existsSync(join(root, 'package.json')), keep = [], onFail = () => {} } = {}) {
  let clean = true
  const fail = (path, why) => { clean = false; onFail(path, why) }
  const drop = (path) => { if (!unlinkLink(path)) fail(path, 'the link could not be removed') }
  if (!keep.includes(root)) {
    const state = depState(root)
    if (state === 'link') drop(join(root, 'node_modules'))
    else if (state === 'unknown') fail(join(root, 'node_modules'), 'it cannot be inspected')
  }
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch (e) {
      if (e.code !== 'ENOENT') fail(dir, e.code ?? 'unreadable') // only a folder that is gone has no link for sure
      return
    }
    for (const e of entries) {
      const path = join(dir, e.name)
      if (e.name === 'node_modules') {
        if (dir !== root && !keep.includes(dir) && e.isSymbolicLink() && intoMain(path, root, repo)) drop(path)
      } else if (e.isDirectory() && e.name !== '.git') walk(path)
    }
  }
  if (all) walk(root)
  return clean
}

/** The starting point of one prompt. */
export async function baseline(run, repo) {
  const pre = {}
  for (const path of Object.keys(await changes(run, repo, 'HEAD'))) pre[path] = await fileHash(repo, path)
  return { baseHead: await head(run, repo), fp: await fingerprint(run, repo), pre }
}

/** {path: lines} changed since `base`, leaving out files whose content is unchanged since `pre`. */
export async function changedSince(run, repo, base, pre = {}) {
  const all = await changes(run, repo, base)
  const out = {}
  for (const [path, n] of Object.entries(all)) {
    if (path in pre && pre[path] === (await fileHash(repo, path))) continue
    out[path] = n
  }
  return out
}
