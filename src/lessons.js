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

/** Words that alone say no file: names many folders share, and `e.g`/`i.e`, which only look like they have an extension. */
const SHARED_NAME = /^((index|page|layout|route|main|app|readme)(\.[a-z0-9]+)?|e\.g|i\.e)$/
/** The wildcards of a glob, as team.js reads them. */
const WILDCARD = /\*\*\/|\*\*|\*/g
/** A character that makes what is beside it part of a longer name. */
const JOINED = /[\p{L}\p{N}_-]/u

export const slashed = (s) => String(s ?? '').replace(/\\/g, '/').toLowerCase()
/** The folders of a glob before its first `*` or `{`, '' when it starts at the repo root; a path that is no glob, as it is. */
const fixedPart = (p) => {
  const at = p.search(/[*{]/)
  return at < 0 ? p : p.slice(0, Math.max(0, p.lastIndexOf('/', at)))
}
const comparable = (p) => slashed(p).replace(/(:\d+(-\d+)?)+$/, '').replace(/^(\.\/)+/, '').replace(/\/+$/, '')

/** A lesson's word without the punctuation of the sentence around it and a `:line`; the brackets of a route folder stay. */
function trimWord(word) {
  let t = word
  for (let before = ''; before !== t;) {
    before = t
    t = t.replace(/[.:!?]+$/, '').replace(/:\d+(-\d+)?$/, '')
    for (const [open, close] of ['()', '[]', '{}']) {
      const extra = t.split(open).length - t.split(close).length // opened and not closed; < 0: the reverse
      // a pair around the whole word, not `(a)/(b)`
      if (!extra && t.startsWith(open) && t.endsWith(close) && !t.slice(1, -1).split(open)[0].includes(close)) t = t.slice(1, -1)
      else if (extra > 0 && t.startsWith(open)) t = t.slice(1)
      else if (extra < 0 && t.endsWith(close)) t = t.slice(0, -1)
    }
  }
  return t
}

/**
 * Does `text` name `word` as a whole, not as a piece of a longer name or path? Both lower case, with `/`. A literal
 * search, as `text` is untrusted. `path`: nothing but `./` may lead to it. `folder`: more of the path may follow, and
 * anything may follow the `/` a `word` ends with.
 */
function holds(text, word, path, folder) {
  const joined = (c = '') => JOINED.test(c)
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
    const before = text[i - 1]
    const starts = before === '/' ? !path || (text[i - 2] === '.' && text[i - 3] !== '.' && !joined(text[i - 3])) : before !== '.' && !joined(before)
    const [after, next] = [text[i + word.length], text[i + word.length + 1]]
    if (starts && ((folder && word.endsWith('/')) || (!joined(after) && !(after === '.' && joined(next)) && !(after === '/' && !folder)))) return true
  }
  return false
}

/**
 * The lessons in the order a brief takes them: first the relevant ones, then, inside both groups, most hits and then
 * newest. Relevant: a word of the lesson is a path or file name of `paths` (the files, folders and globs an agent works
 * on), or stands literally in one of `texts` (a goal, repair items). Only the lesson is split into words: nothing reads
 * paths out of `texts`, and neither is ever a pattern. Pure.
 */
export function rankLessons(lessons, { paths = [], texts = [] } = {}) {
  const mine = paths.map(comparable).filter(Boolean)
  const names = new Set(paths.filter((p) => !/[\\/]$/.test(p)).map((p) => comparable(p).split('/').pop()))
  const prose = texts.map(slashed)
  // shortcut: a path with a space is found only when it is one of `paths`; one that only a goal or repair text names is matched by its pieces.
  // the parent folders end with `/`: holds() takes them only as named, not for a file inside
  const spaced = mine.map(fixedPart).flatMap((p) => [p, ...p.split('/').slice(0, -1).map((_, i, dirs) => `${dirs.slice(0, i + 1).join('/')}/`)]).filter((p) => p.includes(' '))

  const named = (raw) => {
    const word = comparable(raw)
    if (!word || word.includes('*')) return false
    const path = /[\\/]/.test(raw)
    if (!path && (SHARED_NAME.test(word) || !(names.has(word) || /\.(?=[a-z0-9]*[a-z])[a-z0-9]+$/.test(word)))) return false
    const folder = path && (/[\\/]$/.test(raw) || !/[^/]\.[a-z0-9]+$/.test(word))
    // a one-segment folder keeps its `/`, or the plain word (`test` in "Check `test` fails") would count
    const sought = /[\\/]$/.test(raw) && !word.includes('/') ? `${word}/` : word
    if (prose.some((text) => holds(text, sought, path, folder))) return true
    if (!path) return names.has(word)
    return mine.some((p) => {
      // pathsOverlap reads no braces, and its regex backtracks more with each wildcard: such a glob is only its fixed part
      // shortcut: at the repo root that part holds every path; read the glob itself if that ranks too many lessons.
      const readable = !p.includes('{') && (p.match(WILDCARD)?.length ?? 0) <= 3
      if (readable && pathsOverlap(word, p)) return true
      if (readable && !(folder && p.includes('*'))) return false // a folder can hold a file of a glob it does not match
      const fixed = fixedPart(p)
      return fixed ? pathsOverlap(word, fixed) : !readable
    })
  }
  const relevant = new Set((lessons ?? []).filter((l) => spaced.some((p) => holds(slashed(l.text), p, true, !p.endsWith('/'))) || l.text.split(/[\s"'`,;]+/).map(trimWord).some(named)))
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
