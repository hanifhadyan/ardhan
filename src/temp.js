// Ardhan's temporary files: where they go (`tempDir` in config.json, else maybe a folder on Ardhan's drive) and when old ones are
// deleted.
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from 'node:path'
import { engineAlive } from './queue.js'
import { SELF_REPO } from './self.js'

const OWN = 'ardhan-tmp'
const IDLE_MS = 24 * 60 * 60_000
const AT_ONCE = 4 // reads or deletes side by side: a run goes on meanwhile
const OLD_BASE = /^wt-[0-9a-f]{24}-\d+-[0-9a-f]{8}$/ // a base checkout in <home>/baseline, where loop.js made them before

/**
 * The machine's own temp folder, also after `useTempDir` or in a child that inherited its variables. The remembered one counts only
 * while the temp folder is still an `ardhan-tmp`: a process that was given another TEMP on purpose keeps that one.
 */
export const systemTmp = () => (basename(tmpdir()) === OWN && process.env.ARDHAN_SYSTEM_TMP) || tmpdir()
const useAsTemp = (dir) => { process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir }

/**
 * The folder that holds `ardhan-tmp` without a `tempDir`: `<drive>\tmp` of Ardhan's repository `repo`, on Windows when the system
 * temp folder `temp` is on another drive. Else undefined, also for a repository that is the drive root or lies in `<drive>\tmp`:
 * the prune must never reach the code.
 */
export function driveTemp(platform, repo, temp) {
  if (platform !== 'win32') return undefined
  const { root } = win32.parse(repo)
  if (!/^[a-z]:/i.test(root) || root.slice(0, 2).toLowerCase() === temp.slice(0, 2).toLowerCase()) return undefined
  const [first] = win32.relative(root, repo).toLowerCase().split(win32.sep)
  return first === '' || first === 'tmp' ? undefined : win32.join(root, 'tmp')
}

/**
 * Make `<tempDir>/ardhan-tmp` the temp folder of this process and of every process it starts; without a `tempDir`,
 * `<driveFolder>/ardhan-tmp` when there is one, or the `ardhan-tmp` a parent already redirected to. A folder that cannot be used
 * gives one warning and leaves the system temp folder, also in a child that inherited the redirect. → the folder for `pruneTemp` to
 * empty, or null when there is none. That is also so for an inherited `ardhan-tmp` that is not the drive folder's: it stays the
 * temp folder, but the live runs that protect its entries may be in the parent's home, which this process does not see.
 */
export function useTempDir(tempDir, warn = (text) => process.stderr.write(`${text}\n`), driveFolder = driveTemp(process.platform, SELF_REPO, systemTmp())) {
  const configured = tempDir !== undefined
  // beside a remembered system temp folder, an ardhan-tmp is the parent's redirect, which this process keeps; any other TEMP
  // was given on purpose (the tests): no drive folder then
  const remembered = Boolean(process.env.ARDHAN_SYSTEM_TMP)
  const inherited = remembered && basename(tmpdir()) === OWN
  if (!configured && (!driveFolder || (remembered && !inherited))) return null
  const parent = configured ? tempDir : inherited ? dirname(tmpdir()) : driveFolder
  try {
    if (typeof parent !== 'string' || !isAbsolute(parent)) throw new Error('it is not an absolute path')
    const dir = resolve(parent, OWN) // resolve: a path without a drive means the same folder in every child
    mkdirSync(dir, { recursive: true })
    if (lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a link`) // the prune empties it: never through a link
    rmdirSync(mkdtempSync(join(dir, 'probe-'))) // throws when nothing can be written there
    process.env.ARDHAN_SYSTEM_TMP = systemTmp()
    useAsTemp(dir)
    return !configured && inherited && fold(dir) !== fold(resolve(driveFolder, OWN)) ? null : dir
  } catch (e) {
    if (systemTmp() !== tmpdir()) useAsTemp(systemTmp()) // inherited from the parent: off the refused folder
    const refused = configured ? `tempDir ${JSON.stringify(tempDir)} in config.json` : `the temporary folder ${join(parent, OWN)}`
    warn(`ardhan: ${refused} is not used: ${e.message}. The system temp folder stays.`)
    return null
  }
}

const unlessGone = (e) => { if (e.code !== 'ENOENT') throw e }

/**
 * Delete `path` with what is in it. A link or junction is unlinked and never followed, also when that fails: `fs.rm` on Windows
 * then empties the folder it points to.
 */
export async function removeTree(path) {
  const before = await lstat(path, { bigint: true })
  if (!before.isDirectory()) return unlink(path) // a file, a link or a junction
  const entries = await readdir(path, { withFileTypes: true })
  // readdir follows a link: the list counts only while `path` is still the folder that was looked at
  const after = await lstat(path, { bigint: true })
  if (!after.isDirectory() || after.ino !== before.ino || after.dev !== before.dev) throw new Error(`${path} was replaced while it was deleted`)
  // shortcut: Node has no openat, so a swap between this check and a delete below still redirects it. The prune moves an entry
  // away first (discard); a native handle-bound delete if something ever follows it there.
  for (const e of entries) {
    const child = join(path, e.name)
    await (e.isDirectory() ? removeTree(child) : unlink(child)).catch(unlessGone)
  }
  await rmdir(path)
}

/**
 * Delete one entry of the prune. A folder is first moved into the new folder `box`, so that nobody who knows its old path reaches
 * into what is being deleted; one that cannot be deleted goes back.
 */
async function discard(path, box) {
  if (!(await lstat(path)).isDirectory()) return unlink(path)
  await mkdir(box, { mode: 0o700 })
  try {
    const moved = join(box, basename(path))
    await rename(path, moved)
    await removeTree(moved).catch(async (e) => {
      await rename(moved, path).catch(() => {}) // it stays in `box` then, which a later prune takes
      throw e
    })
  } finally { await rmdir(box).catch(() => {}) }
}

// a folder as written and with its links and Windows short names resolved, so that two names of one folder match
const fold = (path) => (process.platform === 'win32' ? path.toLowerCase() : path)
const spellings = async (path) => [resolve(path), await realpath(path).catch(() => resolve(path))].map(fold)

/** `work` on every item, AT_ONCE side by side. */
async function each(items, work) {
  let next = 0
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (next < items.length) await work(items[next++]) }))
}

/**
 * When the engine of the oldest live run started (Infinity: none runs). Not `store.list`: that reads all records before it yields,
 * and leaves out one it cannot read, which may be the live one. Here such a record throws.
 */
async function oldestLiveStart(runsDir) {
  let oldest = Infinity
  const files = await readdir(runsDir).catch((e) => { unlessGone(e); return [] })
  await each(files.filter((f) => f.endsWith('.json')), async (f) => {
    const path = join(runsDir, f)
    let run
    try { run = JSON.parse(await readFile(path, 'utf8')) } catch (e) {
      if (e.code === 'ENOENT') return
      throw new Error(`the run record ${path} cannot be read (${e.message})`)
    }
    if (engineAlive(run)) oldest = Math.min(oldest, run.executor.at ?? 0)
  })
  return oldest
}

/**
 * Delete temporary entries whose own modification time is older than 24 hours, and older than the start of every live run: all of
 * `tempDir` (what `useTempDir` returned), `ardhan-*` in the system temp folder, leftover base checkouts in `<home>/baseline`.
 * An entry that is or holds Ardhan's home or the user's folder (`chosen`: `tempDir` in config.json, also when it is refused)
 * stays, and so does everything in a folder that is the home itself. A link or junction is removed, never followed. An entry that
 * cannot be deleted stays for the next time. → how many went. Throws, with nothing deleted, when a run record cannot be read.
 */
export async function pruneTemp(store, tempDir, { now = Date.now(), chosen } = {}) {
  // nothing a live run made is older than its engine's start
  const cutoff = Math.min(now - IDLE_MS, await oldestLiveStart(store.runsDir))
  const home = await spellings(store.root)
  const kept = [...home, ...(await Promise.all([tempDir, chosen].filter((p) => p && typeof p === 'string').map(spellings))).flat()]
  const random = (bytes) => randomBytes(bytes).toString('hex')
  const trash = () => `ardhan-prune-${random(6)}`
  // [folder, which entries are Ardhan's, a name there for discard's box: one a later prune takes if this one is killed]
  const places = [
    [tempDir, () => true, trash],
    // an ardhan-tmp there is a temp folder, not an entry of one
    [systemTmp(), (e) => e.name.startsWith('ardhan-') && e.name !== OWN, trash],
    [join(store.root, 'baseline'), (e) => e.isDirectory() && OLD_BASE.test(e.name), () => `wt-${random(12)}-${process.pid}-${random(4)}`],
  ]
  const found = []
  for (const [dir, ours, boxName] of places) {
    if (!dir) continue
    const bases = await spellings(dir)
    if (bases.some((base) => home.includes(base))) continue
    const holdsKept = (name) => bases.some((base) => {
      const entry = fold(join(base, name))
      return kept.some((path) => path === entry || path.startsWith(entry + sep))
    })
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []) // no such folder, or not readable: nothing to delete
    for (const e of entries) if (ours(e) && !holdsKept(e.name)) found.push([join(dir, e.name), join(dir, boxName())])
  }
  let removed = 0
  await each(found, async ([path, box]) => {
    try {
      if (!((await lstat(path)).mtimeMs < cutoff)) return
      await discard(path, box)
      removed++
    } catch { /* gone already (another prune), in use or not ours to delete */ }
  })
  return removed
}
