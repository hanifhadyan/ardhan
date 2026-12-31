// Two repairers at once in a team run's combined verification round: which findings may split between them.
// Anything unsure (shared, unowned, dependent) stays with one repairer. The engine runs and integrates the lanes.
import { ownsPath, ancestors } from './team.js'

/** The reviewers' findings: the only items that name the file they are about. */
const FINDING = /^(review|cross|sec|ui|ux):/
/** A path written in prose: words joined by slashes, or a name with an extension. */
const PATHS = /[\w@.-]*[\w@-](?:\/[\w@.-]+)+|[\w@.-]*[\w@-]\.[A-Za-z]{1,5}/g
/** Criteria written as a range: `AC1-AC3`, `AC1–3`, `AC1 to AC3`. */
const RANGES = /\bACs?\s*(\d+)\s*(?:[–—-]|\.\.+|…|to\b|through\b|thru\b)\s*(?:ACs?\s*)?(\d+)/gi
/** More numbers behind one `AC`, which naming an id does not find: `AC1/2`, `AC1, 2`, `AC1 and 2`. */
const NUMBERS = /\bACs?\s*\d+(?:\s*(?:[\/,&+]|and\b|or\b))+\s*\d/i
const plain = (line) => line.replace(/[`*]/g, '')
const inRange = (line, n) => [...plain(line).matchAll(RANGES)].some(([, from, to]) => +from <= n && n <= +to)

/**
 * The items as two lanes `[{ id, title, files, done, items }]`, one repairer each, or null: one repairer takes them all.
 * A lane is one or more whole tasks of the spec (`tasks`: tasksOf); `id` is its first task, whose worktree the lane uses.
 * Every item must belong to one task: a finding by its file, an unmet criterion (`ac:<id>`) by the findings that name it
 * (`affects`) and the Done when lines that do, which together must point at exactly one. Every path an item's text names must
 * belong to that task too; the tasks found must be at least two, none depending on another. A bare file name in the text means
 * every file of that name, owned or in `known` (the repo's tracked files); one that is nowhere yet, with a known file's
 * extension, keeps one repairer when a folder or glob could own it, as does a path with a folder and an extension that no
 * task owns.
 */
// shortcut: a `test:` or `check:` item names no file, so a round that holds one is repaired by one repairer;
// split those too once the runner reports the files of each.
// shortcut: a criterion is read only as written on the `Done when:` line. A range there keeps one repairer for every
// criterion it covers; a number list (`AC1/2`) or a task with nothing on that line, for every criterion; a sub-bullet under
// a filled line is not read. Parse those, or split on a range, if a lane is ever given a criterion that is another task's or
// too many rounds stay serial.
export function repairLanes(items, tasks, known = []) {
  const ownersOf = (path) => tasks.filter((t) => ownsPath(t.files, path))
  const meant = (name) => (name.includes('/') ? ownersOf(name) : tasks.filter((t) => ownsPath(t.files, name) || t.files.some((f) => f.endsWith(`/${name}`))))
  const files = [...known, ...items.flatMap((i) => (i.file ? [i.file.replace(/:\d.*$/, '')] : []))]
  const ext = (p) => /\.[A-Za-z0-9]+$/.exec(p)?.[0].toLowerCase()
  const kinds = new Set(files.map(ext))
  const open = tasks.some((t) => t.files.some((f) => f.includes('*') || f.endsWith('/') || !/\.[^/.]+$/.test(f))) // a folder or glob is owned
  // may the item's text mean a file that is not `task`'s alone?
  const strays = (item, task) => (item.text.match(PATHS) ?? []).some((p) => {
    const name = p.replace(/\.+$/, '')
    const real = name.includes('/') ? [] : files.filter((f) => f === name || f.endsWith(`/${name}`))
    const owners = [...meant(name), ...real.flatMap(ownersOf)]
    if (owners.some((t) => t !== task) || real.some((f) => !ownersOf(f).length)) return true
    if (owners.length) return false
    return name.includes('/') ? /\/[^/]*\.[A-Za-z]{1,5}$/.test(name) : open && kinds.has(ext(name))
  })
  const criterion = (id) => String(id).trim().toUpperCase()
  const found = new Map() // task id → its items
  const add = (task, item) => found.set(task.id, [...(found.get(task.id) ?? []), item])
  const claims = new Map() // criterion id → the tasks whose findings name it
  const unmet = []
  for (const item of items) {
    if (item.fp.startsWith('ac:')) { unmet.push(item); continue }
    if (!FINDING.test(item.fp) || !item.file) return null
    const own = ownersOf(item.file.replace(/:\d.*$/, ''))
    if (own.length !== 1 || strays(item, own[0])) return null
    const affects = item.affects ?? []
    // structured output is not type-checked: `'AC1, AC2'` would claim nothing, `[['AC1']]` would read as AC1
    if (!Array.isArray(affects) || !affects.every((id) => typeof id === 'string')) return null
    for (const id of affects.map(criterion)) {
      if (!/^AC\d+$/.test(id)) return null
      claims.set(id, [...(claims.get(id) ?? []), own[0]])
    }
    add(own[0], item)
  }
  for (const item of unmet) {
    const id = criterion(item.fp.slice(3))
    // a task whose line cannot be read in full may be a second owner
    if (!/^AC\d+$/.test(id) || tasks.some((t) => !t.done.length || t.done.some((d) => inRange(d, +id.slice(2)) || NUMBERS.test(plain(d))))) return null
    const named = new RegExp(`\\b${id}\\b`, 'i')
    const own = new Set([...(claims.get(id) ?? []), ...tasks.filter((t) => t.done.some((d) => named.test(d)))])
    const [task] = own
    if (own.size !== 1 || strays(item, task)) return null
    add(task, item)
  }
  const owners = tasks.filter((t) => found.has(t.id))
  if (owners.length < 2 || owners.some((t) => owners.some((o) => ancestors(tasks, t.id).has(o.id)))) return null
  const lanes = [[], []]
  const load = (lane) => lane.reduce((n, t) => n + found.get(t.id).length, 0)
  for (const t of owners) lanes[load(lanes[0]) <= load(lanes[1]) ? 0 : 1].push(t)
  return lanes.map((ts) => ({ id: ts[0].id, title: ts.map((t) => t.title).join('; '), files: ts.flatMap((t) => t.files), done: ts.flatMap((t) => t.done), items: ts.flatMap((t) => found.get(t.id)) }))
}
