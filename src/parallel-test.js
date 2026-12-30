// Running the tester on two independent real-test flows at once: which cases may split, and the private checkout each side works in.
// Anything unsure stays with one tester in the run's worktree.
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_DIRS } from './checks.js'
import { git } from './proc.js'
import { head } from './repo.js'
import { removeTree } from './temp.js'

/** `web` or `android` when a case's surface names exactly that one; null for anything else (CLI, HTTP, iOS, "mobile", a device). */
function platformOf(surface) {
  if (/\b(?:ios|iphone|ipad)\b/i.test(surface)) return null
  const android = /\bandroid\b/i.test(surface)
  if (android === /\b(?:web|browser)\b/i.test(surface)) return null
  if (android) return 'android'
  // a web case on a physical phone may use the very device the Android lane drives
  return /\b(?:emulator|device|native)\b|\b(?:real|physical)\b.*\bphone\b/i.test(surface) ? null : 'web'
}

// what ties a case to the other side: it names it, or it needs state that was there before
// shortcut: words only; a case that depends on the other side without saying so is not seen. Upgrade when a spec can declare it.
const CARRIED = /\b(?:same|shared?|sync\w*|previous\w*|earlier|above|aforementioned|already)\b/i
const NAMES_OTHER = { web: /\b(?:android|emulator|phone|mobile)\b/i, android: /\b(?:web|browser|website|site|desktop)\b/i }

/**
 * The cases of `toRun` as two groups two testers may run side by side, `[{ lane: 'web', cases }, { lane: 'android', cases }]`, or
 * null: one tester runs them in order. `cases` are all the spec's cases: a flow counts as a platform only when every case of it does,
 * so a flow the two sides share is never split.
 */
export function testGroups(cases, toRun) {
  const flows = new Map()
  for (const c of cases) {
    const platform = platformOf(c.surface)
    flows.set(c.flow, !flows.has(c.flow) || flows.get(c.flow) === platform ? platform : null)
  }
  const groups = ['web', 'android'].map((lane) => ({ lane, cases: toRun.filter((c) => flows.get(c.flow) === lane) }))
  if (groups.some((g) => !g.cases.length) || groups[0].cases.length + groups[1].cases.length !== toRun.length) return null
  const tied = groups.some((g) => g.cases.some((c) => { const text = `${c.flow} ${c.input} ${c.expected}`; return CARRIED.test(text) || NAMES_OTHER[g.lane].test(text) }))
  return tied ? null : groups
}

const firstLine = (r) => String(r.stderr).trim().split('\n')[0]

/** Does `git status --porcelain` output name a change outside the agent tools' folders? */
export const porcelainDirty = (stdout) => stdout.split('\n').some((l) => l && !AGENT_DIRS.test(l.slice(3)))

/**
 * A detached checkout of `sha` per lane under the temp folder, so each tester builds and writes in its own tree. Throws with the reason
 * when a copy would not be the revision under test or cannot be made; nothing is left then. → { trees (in lane order), dispose }.
 * `worktree(args)`: `git worktree <args>` in the repo; `install(dir)`: the dependencies of one copy; `note(text)`: a copy that stays.
 */
export async function laneCheckouts({ run, source, sha, lanes, worktree, install, note }) {
  const status = await git(run, source, ['status', '--porcelain'])
  if (status.code !== 0) throw new Error(`git status failed: ${firstLine(status)}`)
  if (porcelainDirty(status.stdout)) throw new Error('the worktree has uncommitted files a copy would not hold')
  if ((await head(run, source)) !== sha) throw new Error('the worktree is not at the revision under test')
  if (existsSync(join(source, '.gitmodules'))) throw new Error('submodules are not copied')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ardhan-tester-tree-')))
  const trees = []
  // removeTree, not rmSync: a tester can leave a link or junction to anywhere in its checkout
  const remove = async (path) => {
    try { await removeTree(path) } catch (e) {
      if (e?.code === 'ENOENT') return true
      note(`tester checkout ${path} left: could not remove (${e?.code ?? 'error'})`)
      return false
    }
    return true
  }
  const dispose = async () => {
    for (const dir of trees) {
      if (!await remove(dir)) continue // git must not delete what is left: the temp prune takes it, then git drops the record
      const r = await worktree(['remove', '--force', dir])
      if (r.code !== 0) note(`tester checkout ${dir} is still registered in the repo: ${firstLine(r)}`)
    }
    await remove(root)
  }
  try {
    for (const lane of lanes) {
      const dir = join(root, lane)
      const r = await worktree(['add', '--detach', dir, sha])
      if (r.code !== 0) throw new Error(`git worktree add failed: ${firstLine(r)}`)
      trees.push(dir)
      await install(dir)
    }
  } catch (e) {
    await dispose()
    throw e
  }
  return { trees, dispose }
}
