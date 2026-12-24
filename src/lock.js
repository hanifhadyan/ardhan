// A run's exclusive lock `<home>/locks/<run>.lock`, shared by the command line and the DeepSeek plugin.
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { alive } from './proc.js'
import { ardhanHome } from './store.js'

export const lockPath = (id) => join(ardhanHome(), 'locks', `${id}.lock`)

/**
 * The run's exclusive lock `<home>/locks/<run>.lock` (holds the owner's pid). Taken with the `wx` flag, so two executors
 * can never run one run. A lock whose pid is dead is taken over under a second `wx` lock (`<run>.lock.reclaim`): the
 * holder of that one re-reads the owner and overwrites the lock in place (it never deletes it), so two contenders that
 * both saw the same dead pid cannot both win. Returns the lock file's path.
 * shortcut: a reused pid looks alive (delete the lock file by hand); a reclaim lock left by a killed process is removed
 * once, which two cleaners could race. Upgrade if either ever happens.
 */
export function takeLock(id) {
  const file = lockPath(id)
  const me = String(process.pid)
  mkdirSync(join(file, '..'), { recursive: true })
  try { writeFileSync(file, me, { flag: 'wx' }); return file } catch (e) { if (e.code !== 'EEXIST') throw e }
  const busy = (owner) => new Error(`run ${id} is already running${owner ? ` (pid ${owner})` : ''}: lock ${file}`)
  const gate = `${file}.reclaim`
  for (let i = 0; ; i++) {
    try { writeFileSync(gate, me, { flag: 'wx' }); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let g
      try { g = parseInt(readFileSync(gate, 'utf8'), 10) } catch { if (i === 0) continue; throw busy() } // released just now: try once more
      if (i === 0 && g && !alive(g)) { try { unlinkSync(gate) } catch { /* removed already */ } continue }
      throw busy() // another process is taking the lock over right now
    }
  }
  try {
    let owner
    try { owner = parseInt(readFileSync(file, 'utf8'), 10) } catch (e) { if (e.code !== 'ENOENT') throw e }
    if (owner !== undefined && (!owner || alive(owner))) throw busy(owner) // an empty file is a lock being written
    try { writeFileSync(file, me, owner === undefined ? { flag: 'wx' } : {}) } catch (e) { if (e.code === 'EEXIST') throw busy(); throw e }
    return file
  } finally { try { unlinkSync(gate) } catch { /* gone */ } }
}

/** Delete the lock, only when this process owns it (a detached executor owns it after the parent handed it over). */
export function releaseLock(file) {
  try { if (Number(readFileSync(file, 'utf8')) === process.pid) unlinkSync(file) } catch { /* gone already */ }
}

/** Engine's `lockRun`: take a run's lock → a function that lets it go. Throws when the run is running or locked. */
export const lockRun = (id) => { const file = takeLock(id); return () => releaseLock(file) }
