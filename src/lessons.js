// Lessons per repository: what went wrong in earlier runs and how it was fixed. A retro after each run writes them
// (engine.retro); the planner, engineers and debugger read the best few (briefs.js). They live in ardhanHome, never in
// the user's repository, so no run ever commits them. Pure helpers plus one small JSON file per repo.
// The same store keyed by SELF holds what runs taught about Ardhan itself; self.js fixes those (ardhan self).
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { ardhanHome, atomicWrite, pauseText } from './store.js'
import { pathsOverlap } from './team.js'

export const MAX_LESSONS = 30
export const LESSON_KINDS = ['checks', 'build', 'scope', 'process', 'tests']
/** The key of Ardhan's own lessons (issues in Ardhan, not in the repo a run changed). */
export const SELF = 'ardhan:self'

/** `<ardhanHome()>/lessons/<folder name>-<12 hex of sha256(absolute path)>.json`; SELF: `<ardhanHome()>/lessons/_ardhan-self.json` */
export function lessonsPath(repo) {
  if (repo === SELF) return join(ardhanHome(), 'lessons', '_ardhan-self.json')
  const abs = resolve(repo)
  const name = basename(abs).replace(/[^\w.-]+/g, '-').slice(0, 40) || 'repo'
  return join(ardhanHome(), 'lessons', `${name}-${createHash('sha256').update(abs).digest('hex').slice(0, 12)}.json`)
}

/** The comparison key of a lesson: lower case, paths and digits masked, so "run 3 in /tmp/a" equals "run 7 in /tmp/b". */
export function normalizeLesson(text) {
  return String(text ?? '').toLowerCase()
    .replace(/[a-z]:\\\S*|[^\s:]*[\\/][^\s:]*/g, '<path>')
    .replace(/\d+/g, '#')
    .replace(/[\s.!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The saved lessons of a repo; [] when there is no file or it is unreadable. */
export function loadLessons(repo) {
  try {
    const list = JSON.parse(readFileSync(lessonsPath(repo), 'utf8')).lessons
    return Array.isArray(list) ? list.filter((l) => l && typeof l.id === 'string' && typeof l.text === 'string') : []
  } catch { return [] }
}

function save(repo, lessons) {
  const path = lessonsPath(repo)
  mkdirSync(join(path, '..'), { recursive: true })
  atomicWrite(path, JSON.stringify({ repo: repo === SELF ? SELF : resolve(repo), lessons }, null, 2))
}

/** Change one saved lesson in place (`fn(lesson)`); false when there is no lesson with that id. */
export function updateLesson(repo, id, fn) {
  const lessons = loadLessons(repo)
  const l = lessons.find((x) => x.id === id)
  if (!l) return false
  fn(l)
  save(repo, lessons)
  return true
}

/**
 * Add lessons `[{ text, kind?, runId?, sameAs? }]`. A lesson whose normalised text is already saved, or whose `sameAs` is
 * the id of a saved one (the retro said it is the same problem in other words), bumps that one's `hits` and `at` instead
 * of adding; a run that already holds that lesson does not bump it again. Over MAX_LESSONS the least-hit, then oldest, are dropped.
 * shortcut: read-modify-write without a lock: two runs ending in the same millisecond can lose one lesson; the file is never corrupt (atomic write). Lock if runs of one repo ever end together.
 * @returns {{added: number, bumped: number}}
 */
export function addLessons(repo, list) {
  const lessons = loadLessons(repo)
  const seen = new Set() // a repeat inside one call counts once
  let added = 0
  let bumped = 0
  const now = Date.now()
  for (const item of list ?? []) {
    const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    const key = normalizeLesson(text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const old = lessons.find((l) => (item.sameAs && l.id === item.sameAs) || normalizeLesson(l.text) === key)
    if (old) {
      if (item.runId && (old.runs?.includes(item.runId) || old.runId === item.runId)) continue // this run already counted: a resumed run's later retro adds nothing
      old.hits = (old.hits || 1) + 1
      old.at = now
      if (item.runId) old.runId = item.runId
      if (item.runId) old.runs = [...new Set([...(old.runs ?? []), item.runId])].slice(-10)
      bumped++
      continue
    }
    let id
    do id = randomBytes(4).toString('hex'); while (lessons.some((l) => l.id === id))
    lessons.push({ id, text, kind: LESSON_KINDS.includes(item.kind) ? item.kind : 'process', at: now, runId: item.runId ?? null, hits: 1, ...(item.runId && { runs: [item.runId] }) })
    added++
  }
  if (lessons.length > MAX_LESSONS) {
    const drop = new Set([...lessons].sort((a, b) => a.hits - b.hits || a.at - b.at).slice(0, lessons.length - MAX_LESSONS))
    lessons.splice(0, lessons.length, ...lessons.filter((l) => !drop.has(l)))
  }
  if (added || bumped) save(repo, lessons)
  return { added, bumped }
}

/** @returns {boolean} true when a lesson with that id was removed */
export function removeLesson(repo, id) {
  const lessons = loadLessons(repo)
  const left = lessons.filter((l) => l.id !== id)
  if (left.length === lessons.length) return false
  save(repo, left)
  return true
}

/** @returns {number} how many lessons were deleted */
export function clearLessons(repo) {
  const n = loadLessons(repo).length
  rmSync(lessonsPath(repo), { force: true })
  return n
}

/** File names many folders share: one of them alone in a lesson does not say which file is meant. */
const SHARED_NAME = /^(index|page|layout|route|main|app|readme)(\.[a-z0-9]+)?$/
/** A word that names a file without a slash: an extension, or a file that has none. */
const FILE_NAME = /\.[a-z0-9]+$|^(dockerfile|jenkinsfile|makefile)$/i
/** The base name of another file without an extension (LICENSE, Gemfile), known only from the paths worked on. */
// shortcut: a capital marks it, so the "or" of an `and/or` path is no file, and a lower-case `bin/tool` needs its folder in the lesson.
const BARE_NAME = /^[^.*]*[A-Z][^.*]*$/
/** tsc writes `file(line,col)`. A route group `(shop)` follows a slash, so it stays. */
const LINE_COL = /(?<![\s/(])\(\d+(,\d+)?\)(?![\w/])/g
/** A quoted or backticked span on one line; the bounds keep it linear on huge check output. */
const QUOTED = /(?<![\w/])(?:"([^"\n]{1,300})"|'([^'\n]{1,300})'|`([^`\n]{1,300})`)(?![\w/])/g
/** The wildcards of a glob, as team.js reads them. */
const WILDCARD = /\*\*\/|\*\*|\*/g

/** `(x)` around the whole word, not `(a)/(b)`. */
const wraps = (t, open, close) => t.startsWith(open) && t.endsWith(close) && [...t.slice(1, -1)].reduce((d, c) => (d < 0 ? d : d + (c === open) - (c === close)), 0) === 0

/** A word without the punctuation of the sentence around it; the brackets of a route folder stay. */
function trimPath(word) {
  let t = word
  for (let before = ''; before !== t;) {
    before = t
    t = t.replace(/[.:!?]+$/, '').replace(/(:\d+(-\d+)?)+$/, '')
    for (const [open, close] of ['()', '[]', '{}']) {
      const extra = t.split(open).length - t.split(close).length // opened and not closed; < 0: the reverse
      if (wraps(t, open, close)) t = t.slice(1, -1)
      else if (extra > 0 && t.startsWith(open)) t = t.slice(1)
      else if (extra < 0 && t.endsWith(close)) t = t.slice(0, -1)
    }
  }
  return t
}

/** A quoted span that is one path with spaces in it (`src/account settings/page.tsx`), else null: not a command, a sentence or a list. */
// shortcut: the first folder has no space and no flag marks a command; `node_modules/.bin/x src/a.js` reads as one path.
function spacedPath(span) {
  const t = trimPath(span.trim())
  const words = t.split(/\s+/)
  const one = words.length > 1 && words[0].includes('/') && /(\.[a-z0-9]+|\/)$/i.test(t) && !/[&;|<>$=*,]/.test(t)
  return one && !words.slice(0, -1).some((w) => /(\.[a-z0-9]+|\/)$/i.test(w)) && !words.some((w) => w.startsWith('-')) ? t : null
}

/** The paths and file names written in prose (a lesson, a goal, a repair item), with `/` as the separator. `names`: more bare words that count, lower case. Specs: ticket.js scopePaths. */
// shortcut: a path with spaces is read as two words unless it is quoted.
export function pathsIn(text, names) {
  const spaced = []
  const prose = String(text ?? '').replace(/\\/g, '/').replace(LINE_COL, '').replace(QUOTED, (quoted, a, b, c) => {
    const path = spacedPath(a ?? b ?? c)
    if (path) spaced.push(path)
    return path ? ' ' : quoted
  })
  const words = prose.match(/(?:[^\s"'`,;<>|={]|\{[^}\s]{0,300}\})+/g) ?? [] // unbounded, a run of `{` is quadratic
  // check output is untrusted and can hold huge words: none that long is a path, and trimPath is quadratic
  return [...spaced, ...words.filter((w) => w.length <= 300).map(trimPath).filter((t) => t.includes('/') || FILE_NAME.test(t) || names?.has(t.toLowerCase()))]
}

const comparable = (p) => String(p).replace(/\\/g, '/').toLowerCase().replace(/(:\d+(-\d+)?)+$/, '').replace(/^(\.\/)+/, '').replace(/\/+$/, '')

/** `a.{js,ts}` → `a.js`, `a.ts`: pathsOverlap reads `*` only. */
// shortcut: stops past 64 paths and compares the rest as written, so brace runs in check output cannot explode.
function braces(path) {
  const out = [path]
  for (let i = 0; i < out.length && out.length <= 64;) {
    const p = out[i]
    const m = /\{([^{}]*,[^{}]*)\}/.exec(p)
    if (m) out.splice(i, 1, ...m[1].split(',').map((x) => p.slice(0, m.index) + x + p.slice(m.index + m[0].length)))
    else i++
  }
  return out
}

/** Can the glob hold a file inside this folder? pathsOverlap tests a glob only against a path as written. */
function reaches(glob, folder) {
  const pattern = glob.split('/')
  return folder.split('/').every((dir, i, dirs) => {
    const deep = dirs.slice(0, i + 1).some((_, k) => pattern[k]?.includes('**')) // `**` takes any number of folders
    return deep || (i < pattern.length - 1 && pathsOverlap(dir, pattern[i]))
  })
}

/**
 * The lessons in the order a brief takes them: first the ones that name a file or folder of `paths` (the files, folders
 * and globs an agent works on), then, inside both groups, most hits and then newest. A lesson's path with a folder matches
 * that path or what holds it (and a named folder, what is inside); a bare file name matches that name anywhere, unless
 * many folders share it. A lesson's text is never read as a pattern. Pure.
 */
export function rankLessons(lessons, paths = []) {
  // shortcut: a glob with more than 3 wildcards matches nothing, as each one multiplies the backtracking; raise it if a real scope needs more.
  const mine = [...new Set(paths.flatMap((p) => braces(comparable(p))).filter((p) => p && (p.match(WILDCARD)?.length ?? 0) <= 3))]
  const names = new Set(mine.map((p) => p.slice(p.lastIndexOf('/') + 1)))
  const bare = new Set(paths.map((p) => String(p).replace(/\\/g, '/').replace(/(:\d+(-\d+)?)+$/, '').split('/').pop()).filter((n) => BARE_NAME.test(n)).map((n) => n.toLowerCase()))
  const named = (word) => {
    const t = comparable(word)
    if (!t || t.includes('*')) return false
    if (!word.includes('/')) return !SHARED_NAME.test(t) && names.has(t)
    const folder = word.endsWith('/') || !/[^/]\.[a-z0-9]+$/.test(t)
    return mine.some((p) => pathsOverlap(t, p) || (folder && p.includes('*') && reaches(p, t)))
  }
  const relevant = new Set(mine.length ? (lessons ?? []).filter((l) => pathsIn(l.text, bare).some(named)) : [])
  return [...(lessons ?? [])].sort((a, b) => relevant.has(b) - relevant.has(a) || (b.hits || 0) - (a.hits || 0) || (b.at || 0) - (a.at || 0))
}

const one = (s, n = 200) => String(s ?? '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, n)

/**
 * Short facts from a finished run record, without a model (engine.retro turns them into lessons). Pure.
 * [] for a run that was READY in round 1 and has nothing else worth keeping.
 * A repaired item is named by the first line of its text (history `texts`, parallel to `items`); a record from before that falls back to the fingerprint.
 * Stalled or timed-out agents of every role come from `run.agents[].stopReason`; implementer and repairer stalls are already in the round history (with their round), so only the other roles are read from `agents`.
 * The user's corrections (`run.corrections`, recorded by the CLI: a re-plan, a stop, a resume with a note) come first: they
 * are the strongest signal. A stopped run yields only those.
 */
export function factsOf(run) {
  if (!run) return []
  const facts = correctionFacts(run)
  if (run.stage === 'cancelled') return facts
  const units = [{ id: null, history: run.history }, ...(run.tasks ?? []).map((t) => ({ id: t.id, history: t.history }))]
  for (const { id, history } of units) {
    const who = id ? ` (task ${id})` : ''
    const open = new Map() // fingerprint → { round it first appeared, first line of its text }
    for (const e of history ?? []) {
      if (e.results) { // this round checked the code: an item that is gone now was fixed
        for (const [fp, first] of open) if (!e.items?.includes(fp)) { facts.push(`repair${who}: "${one(first.text, 160)}" appeared in round ${first.round} and was fixed in round ${e.round}`); open.delete(fp) }
      }
      ;(e.items ?? []).forEach((fp, i) => { if (!open.has(fp) && !/^(scope|agent):/.test(fp)) open.set(fp, { round: e.round, text: e.texts?.[i]?.slice(0, 200) || fp }) }) // scope and stalled rounds have their own fact
      if (e.noop) facts.push(`no-op repair round ${e.round}${who}: the agent changed nothing and said "${one(e.said, 250)}"`)
      if (e.stalled) facts.push(`an agent stalled (no output for a long time) in round ${e.round}${who}`)
      if (e.timeout) facts.push(`an agent ran past its time limit in round ${e.round}${who}`)
      if (e.scope) facts.push(`scope: ${id ? `task ${id}` : 'the run'} changed files it does not own in round ${e.round}`)
    }
  }
  for (const a of run.agents ?? []) {
    if (['implementer', 'repairer', 'retro'].includes(a.role) || !['stalled', 'timeout'].includes(a.stopReason)) continue
    const where = a.task ? ` (task ${a.task})` : ''
    facts.push(a.stopReason === 'stalled' ? `the ${a.role} agent stalled (no output for a long time)${where}` : `the ${a.role} agent ran past its time limit${where}`)
  }
  for (const [name, b] of Object.entries(run.baseFailures ?? {})) {
    const names = typeof b === 'object' ? (b.names ?? []).slice(0, 3).join(', ') : ''
    facts.push(`check ${name} was already failing on the base commit${names ? ` (${names})` : ''}`)
  }
  for (const t of run.tasks ?? []) if (t.state === 'blocked') facts.push(`task ${t.id} blocked (${t.blocked?.reason}): ${one(t.blocked?.detail, 250)}`)
  for (const n of run.notes ?? []) {
    const m = /^merge conflict in (\S+): (.+?);/.exec(n.text)
    if (m) facts.push(`merge conflict in ${m[1]}: ${m[2]}`)
    if (/edited outside Ardhan/.test(n.text)) facts.push('the user: edited the MR description by hand, so Ardhan kept it instead of writing its own')
    if (/cannot use a linked node_modules/.test(n.text)) facts.push('build: it cannot use a linked node_modules in a worktree; dependencies were installed for real')
  }
  const rounds = run.history?.length ?? 0
  if (run.outcome === 'BLOCKED') facts.push(`outcome: blocked (${run.blocked?.reason}): ${one(run.blocked?.detail, 300)}`)
  else if (facts.length && run.outcome === 'READY') facts.push(`outcome: ready after ${rounds} round(s)`)
  else if (facts.length && run.outcome === 'PAUSED') facts.push(run.paused?.reason === 'remote_diverged' ? `outcome: paused, ${one(run.paused.detail, 200)}` : `outcome: ${pauseText(run).replace(/^(?!paused)/, 'paused, ')}`)
  return [...new Set(facts)].slice(0, 25)
}

/** What the user corrected on this run, as facts. `run.corrections`: [{ kind: 'replan'|'stop'|'note', text?, stage? }]. */
function correctionFacts(run) {
  return (run.corrections ?? []).slice(-5).map((c) => c.kind === 'stop'
    ? `the user: stopped the run during ${c.stage ?? 'its work'}`
    : c.kind === 'replan'
      ? `the user: rejected an earlier spec ("${one(c.from, 120)}") and asked for this instead: "${one(c.text, 250)}"`
      : `the user: sent the run back${c.stage ? ` at ${c.stage}` : ''} with this note: "${one(c.text, 250)}"`)
}
