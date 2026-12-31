// Where a repo stands: HEAD, a fingerprint of the working tree, and the files already changed before the agent
// started (with content hashes), so the user's own uncommitted edits are never counted as the agent's change.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, posix } from 'node:path'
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
  if (!all) for (const [file, lines] of Object.entries(out)) if (lines.some((x) => x.text.includes('\0'))) delete out[file]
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
  for (const name of await untracked(run, repo)) {
    if (DEP_LINKS.test(name)) continue
    const { text, why } = await readConfined(repo, name)
    if (why) { if (why !== 'gone') unread.push({ file: name, why }); continue }
    if (text.includes('\0')) continue // binary
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === '') lines.pop()
    out[name] = lines.map((t, i) => ({ line: i + 1, text: t }))
  }
  if (unread.length) out[UNREAD] = unread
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
function ownFolder(root, folder) {
  try { return realpathSync(join(root, folder)) === join(realpathSync(root), folder) } catch { return false }
}

/**
 * Where the dependencies of the tree `dir` go. With a package.json at its root: the root (''). Without one: the package folders
 * (a tracked package.json and lockfile of their own) that one of `checks` names. → { folders, skipped: [{folder, why}] }
 */
export async function depFolders(run, dir, checks) {
  if (existsSync(join(dir, 'package.json'))) return { folders: [''], skipped: [] }
  const r = await git(run, dir, ['ls-files', '-z', '--', ...['package.json', ...LOCKS].map((f) => `:(glob)**/${f}`)])
  // no list, no folder: the caller says `error` and goes on to its own look at the tree (a worktree that lost its link)
  if (r.code !== 0) return { folders: [], skipped: [], error: `git ls-files failed (exit ${r.code}): ${r.stderr.trim().slice(-200)}` }
  const files = new Set(r.stdout.split('\0').filter((f) => f && !/(^|\/)node_modules\//.test(f) && existsSync(join(dir, f))))
  const commands = checks.flatMap((c) => [c.command, c.related])
  const folders = []
  const skipped = []
  // sorted by folder, so an outer one comes before one nested in it: its reinstall removes the node_modules below it
  for (const folder of [...files].filter((f) => posix.basename(f) === 'package.json' && f !== 'package.json').map((f) => posix.dirname(f)).sort()) {
    const locked = LOCKS.some((l) => files.has(`${folder}/${l}`))
    if (!commands.some((c) => namesFolder(c, folder))) { if (locked) skipped.push({ folder, why: 'no check names it' }) }
    else if (!ownFolder(dir, folder)) skipped.push({ folder, why: 'it is a link, or is reached through one' })
    else if (!locked) skipped.push({ folder, why: 'it has no lockfile of its own' })
    else folders.push(folder)
  }
  return { folders, skipped }
}

/**
 * Link the main checkout's node_modules of the package folder `folder` into `dir` (that folder in a checkout) → linked. Only when
 * the lockfile the install came from (its marker says which; no marker, no link) and the package.json are the same in both, the
 * folder is no workspace and the repo does not need real installs.
 */
export function linkFolderDeps(repo, folder, dir) {
  const main = join(repo, folder)
  const same = (f) => { try { return readFileSync(join(main, f)).equals(readFileSync(join(dir, f))) } catch { return false } }
  if (jsWorkspace(dir) || repoPrefs(repo).realDeps || !ownFolder(repo, folder)) return false
  const locks = Object.keys(MARKERS).filter((m) => existsSync(join(main, 'node_modules', m))).map((m) => MARKERS[m])
  if (!locks.length || !locks.every(same) || !same('package.json')) return false
  try { symlinkSync(join(main, 'node_modules'), join(dir, 'node_modules'), 'junction') } catch { return false }
  return true
}

/** Remove the link `path` itself, never what it points to → false when it is still there. */
export function unlinkLink(path) {
  try { unlinkSync(path) } catch { try { rmdirSync(path) } catch { return false } }
  return true
}

/**
 * Unlink every node_modules LINK below `root`, before a checkout is removed: a removal that goes through one deletes the main
 * checkout's packages. Never follows a link. It looks at every folder, not only today's package folders: the checks or the
 * packages may have changed since a link was made. → false when a link is left: remove nothing then.
 */
export function unlinkDepLinks(root) {
  let clean = true
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return } // gone, or unreadable: nothing is removed through it either
    for (const e of entries) {
      const path = join(dir, e.name)
      if (e.name === 'node_modules') {
        if (e.isSymbolicLink() && !unlinkLink(path)) clean = false
      } else if (e.isDirectory() && e.name !== '.git') walk(path)
    }
  }
  walk(root)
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
