// Ardhan's temporary files: where they go (`tempDir` in config.json).
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

const OWN = 'ardhan-tmp'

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
