// Ardhan's temporary files: where they go (`tempDir` in config.json) and when old ones are deleted.
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync } from 'node:fs'
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { engineAlive } from './queue.js'

const OWN = 'ardhan-tmp'
const IDLE_MS = 24 * 60 * 60_000
const AT_ONCE = 4 // deletes side by side: a run goes on meanwhile
const OLD_BASE = /^wt-[0-9a-f]{24}-\d+-[0-9a-f]{8}$/ // a base checkout in <home>/baseline, where loop.js made them before

/**
 * The machine's own temp folder, also after `useTempDir` or in a child that inherited its variables. The remembered one counts only
 * while the temp folder is still an `ardhan-tmp`: a process that was given another TEMP on purpose keeps that one.
 */
export const systemTmp = () => (basename(tmpdir()) === OWN && process.env.ARDHAN_SYSTEM_TMP) || tmpdir()

/**
 * Make `<tempDir>/ardhan-tmp` the temp folder of this process and of every process it starts. A `tempDir` that cannot be used
 * changes nothing and gives one warning. → the folder, or null.
 */
export function useTempDir(tempDir, warn = (text) => process.stderr.write(`${text}\n`)) {
  if (tempDir === undefined) return null
  try {
    if (typeof tempDir !== 'string' || !isAbsolute(tempDir)) throw new Error('it is not an absolute path')
    const dir = resolve(tempDir, OWN) // resolve: a path without a drive means the same folder in every child
    mkdirSync(dir, { recursive: true })
    if (lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a link`) // the prune empties it: never through a link
    rmdirSync(mkdtempSync(join(dir, 'probe-'))) // throws when nothing can be written there
    process.env.ARDHAN_SYSTEM_TMP = systemTmp()
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir
    return dir
  } catch (e) {
    warn(`ardhan: tempDir ${JSON.stringify(tempDir)} in config.json is not used: ${e.message}. The system temp folder stays.`)
    return null
  }
}

/**
 * Delete `path` with what is in it. A link or junction is unlinked and never followed, also when that fails: `fs.rm` on Windows
 * then empties the folder it points to.
 */
export async function removeTree(path, isDir) {
  isDir ??= (await lstat(path)).isDirectory() // false for a link or junction
  if (!isDir) return unlink(path)
  for (const e of await readdir(path, { withFileTypes: true })) {
    await removeTree(join(path, e.name), e.isDirectory()).catch((err) => { if (err.code !== 'ENOENT') throw err })
  }
  await rmdir(path)
}

// a folder as written and with its links and Windows short names resolved, so that two names of one folder match
const fold = (path) => (process.platform === 'win32' ? path.toLowerCase() : path)
const spellings = async (path) => [resolve(path), await realpath(path).catch(() => resolve(path))].map(fold)

/**
 * Delete temporary entries whose own modification time is older than 24 hours, and older than the start of every live run: all of
 * `tempDir` (what `useTempDir` returned), `ardhan-*` in the system temp folder, leftover base checkouts in `<home>/baseline`.
 * An entry of the system temp folder that is or holds Ardhan's home or the user's folder (`chosen`: `tempDir` in config.json,
 * also when it is refused) stays. A link or junction is removed, never followed. An entry that cannot be deleted stays for the
 * next time. → how many went.
 */
export async function pruneTemp(store, tempDir, { now = Date.now(), chosen } = {}) {
  // nothing a live run made is older than its engine's start
  const cutoff = Math.min(now - IDLE_MS, ...store.list(Infinity).filter((r) => engineAlive(r)).map((r) => r.executor.at ?? 0))
  const system = systemTmp()
  const kept = (await Promise.all([store.root, tempDir, chosen].filter((p) => p && typeof p === 'string').map(spellings))).flat()
  const bases = await spellings(system)
  const holdsKept = (name) => bases.some((base) => {
    const entry = fold(join(base, name))
    return kept.some((path) => path === entry || path.startsWith(entry + sep))
  })
  const places = [
    [tempDir, () => true],
    // an ardhan-tmp there is a temp folder, not an entry of one
    [system, (e) => e.name.startsWith('ardhan-') && e.name !== OWN && !holdsKept(e.name)],
    [join(store.root, 'baseline'), (e) => e.isDirectory() && OLD_BASE.test(e.name)],
  ]
  const found = []
  for (const [dir, ours] of places) {
    if (!dir) continue
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []) // no such folder, or not readable: nothing to delete
    for (const e of entries) if (ours(e)) found.push(join(dir, e.name))
  }
  let removed = 0
  const worker = async () => {
    for (let path; (path = found.pop());) {
      try {
        const stats = await lstat(path)
        if (!(stats.mtimeMs < cutoff)) continue
        await removeTree(path, stats.isDirectory())
        removed++
      } catch { /* gone already (another prune), in use or not ours to delete */ }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, worker))
  return removed
}
