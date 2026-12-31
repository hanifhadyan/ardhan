// Running the tester on two independent real-test flows at once: which cases may split, and the private checkout each side works in.
// Anything unsure stays with one tester in the run's worktree.
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_DIRS } from './checks.js'
import { git } from './proc.js'
import { head, treeStatus } from './repo.js'
import { removeTree } from './temp.js'

// words about how a window looks and moves, and the ones that join them: they name no platform and no device
const LOOK = 'viewport|width|height|wide|narrow|small|large|window|size|sized|resolution|portrait|landscape|zoom|dark|light|theme|mode|colou?r|scheme|contrast|high|reduced|motion|system|animations?|removed|px|\\d+(?:x\\d+)?(?:px)?|and|a|an|the|in|on|at|with'
// a "mobile viewport" is a size of a browser window, not a phone
const NARROW = /\b(?:mobile|phone|tablet)(?:[- ]sized?)?[- ](?:viewport|width)s?\b/gi
// a surface with no window of its own
const SERVICE = 'https?|api|swagger|openapi|redoc|database|db|sql|postgres(?:ql)?|mysql|sqlite|psql'

// The words a surface may hold to be plainly one side. Anything else (a phone, a device or its name, "mobile", shared state)
// is unsure: a web case on a phone may use the very device the Android lane drives.
const PLAIN = {
  web: new RegExp(`^(?:web|browser|desktop|chrome|chromium|firefox|safari|edge|headless|site|website|ui|page|app|screen|${LOOK})$`),
  android: new RegExp(`^(?:android|emulator|ui|app|screen|${LOOK})$`),
  service: new RegExp(`^(?:${SERVICE}|rest|docs?|endpoints?|web|browser|ui|page|${LOOK})$`),
}
const NAMES_SERVICE = new RegExp(`^(?:${SERVICE})$`)

const wordsOf = (surface) => String(surface).toLowerCase().replace(NARROW, 'viewport').split(/[^a-z0-9]+/).filter(Boolean)

/** `web` or `android` when every word of a case's surface is plainly of that platform; null for anything else (CLI, HTTP, iOS). */
export function platformOf(surface) {
  const words = wordsOf(surface)
  const lane = words.includes('android') ? 'android' : words.includes('web') || words.includes('browser') ? 'web' : null
  return lane && words.every((w) => PLAIN[lane].test(w)) ? lane : null
}

/** The tester a case goes to: the `web` one also takes a plain HTTP, API docs or database surface; null: unsure. */
function sideOf(surface) {
  const words = wordsOf(surface)
  return platformOf(surface) ?? (words.some((w) => NAMES_SERVICE.test(w)) && words.every((w) => PLAIN.service.test(w)) ? 'web' : null)
}

// what ties a case to the other side: it names it, it names another case, or it needs state that was there before
// shortcut: words only; a case that depends on the other side without saying so is not seen. Upgrade when a spec can declare it.
const CARRIED = /\b(?:same|shared?|sync\w*|previous\w*|earlier|above|aforementioned|already|depends? on|AC ?-?\d+|(?:case|scenario|flow|step) ?#?\d+|the other (?:case|flow|test|side))\b/i
const NAMES_OTHER = {
  web: /\b(?:android|emulator|phone|mobile)\b/i,
  // the last branch: an HTTP call written as method and path (`POST /login`)
  android: new RegExp(`\\b(?:web|browser|website|site|desktop|(?:${SERVICE}|endpoint)s?)\\b|\\b(?:get|post|put|patch|delete|head|options)[\`'"]*\\s+[\`'"]*/`, 'i'),
}
// an HTTP or database case has no app of its own: an "app" there, unless the web app, is taken as the Android one
const BARE_APP = /(?<!\bweb[- ])\bapp(?:s|lication(?!\/)s?)?\b/i // "application/json" names no app

/**
 * The cases of `toRun` as two groups two testers may run side by side, `[{ lane: 'web', cases }, { lane: 'android', cases }]`, or
 * null: one tester runs them in order. `cases` are all the spec's cases: a flow counts for a side only when every case of it does,
 * so a flow the two sides share is never split.
 */
export function testGroups(cases, toRun) {
  const flows = new Map()
  for (const c of cases) {
    const side = sideOf(c.surface)
    flows.set(c.flow, !flows.has(c.flow) || flows.get(c.flow) === side ? side : null)
  }
  const groups = ['web', 'android'].map((lane) => ({ lane, cases: toRun.filter((c) => flows.get(c.flow) === lane) }))
  if (groups.some((g) => !g.cases.length) || groups[0].cases.length + groups[1].cases.length !== toRun.length) return null
  const tied = groups.some((g, i) => g.cases.some((c) => {
    const text = `${c.flow} ${c.input} ${c.expected.replace(/\(also proves [^)]*\)$/, '')}` // the suffix names a criterion, not a case
    // a flow of the other side named as one ("the Checkout flow")
    const names = groups[1 - i].cases.some((o) => new RegExp(`\\b${o.flow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (?:flow|case|scenario)\\b`, 'i').test(text))
    return names || CARRIED.test(text) || NAMES_OTHER[g.lane].test(text.replace(NARROW, 'viewport')) ||
      (g.lane === 'web' && !platformOf(c.surface) && BARE_APP.test(text))
  }))
  return tied ? null : groups
}

const firstLine = (r) => String(r.stderr).trim().split('\n')[0]

/** Does `git status --porcelain` output name a change outside the agent tools' folders? */
export const porcelainDirty = (stdout) => stdout.split('\n').some((l) => l && !AGENT_DIRS.test(l.slice(3)))

/**
 * A detached checkout of `sha` per lane under the temp folder, so each tester builds and writes in its own tree. Throws with the reason
 * when a copy would not be the revision under test or cannot be made; nothing is left then. → { trees (in lane order), dispose }.
 * `worktree(args)`: `git worktree <args>` in the repo; `install(dir)`: the dependencies of one copy; `note(text)`: a copy that stays.
 * `depDirs()`: the package folders whose untracked dependencies are no change (read again after the installs).
 */
export async function laneCheckouts({ run, source, sha, lanes, worktree, install, note, depDirs = () => [] }) {
  const status = await treeStatus(run, source, depDirs())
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
    }
    // wait for every install, a failed one too: cleanup must not remove a checkout under an active installer
    const installed = await Promise.allSettled(trees.map((dir) => install(dir)))
    const failed = installed.find((s) => s.status === 'rejected')
    if (failed) throw failed.reason
    for (const [i, dir] of trees.entries()) {
      // a checkout hook or the install can change what is tested: the tester takes the tree as it finds it
      const now = await treeStatus(run, dir, depDirs())
      if (now.code !== 0 || porcelainDirty(now.stdout) || (await head(run, dir)) !== sha) {
        throw new Error(`preparing the ${lanes[i]} checkout changed it from the revision under test`)
      }
    }
  } catch (e) {
    await dispose()
    throw e
  }
  return { trees, dispose }
}
