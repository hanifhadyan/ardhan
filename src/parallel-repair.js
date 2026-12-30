// Two repairers at once in a team run's combined verification round: which findings may split between them.
// Anything unsure (shared, unowned, dependent) stays with one repairer. The engine runs and integrates the lanes.
import { ownsPath, ancestors } from './team.js'

/** The reviewers' findings: the only items that name the file they are about. */
const FINDING = /^(review|cross|sec|ui|ux):/
/** A path written in prose: words joined by slashes, or a name with an extension. */
const PATHS = /[\w@.-]*[\w@-](?:\/[\w@.-]+)+|[\w@.-]*[\w@-]\.[A-Za-z]{1,5}/g

/**
 * The items as two lanes `[{ id, title, files, done, items }]`, one repairer each, or null: one repairer takes them all.
 * A lane is one or more whole tasks of the spec (`tasks`: tasksOf); `id` is its first task, whose worktree the lane uses.
 * Every item must be a finding whose file, and every path its text names, belong to one and the same task; the tasks
 * found must be at least two, none depending on another. A bare file name in the text means every file of that name, owned
 * or in `known` (the repo's tracked files); one that is nowhere yet, with a known file's extension, keeps one repairer when a
 * folder or glob could own it, as does a path with a folder and an extension that no task owns.
 */
// shortcut: an `ac:`, `test:` or `check:` item names no file, so a round that holds one is repaired by one repairer;
// split those too once the reviewer or the runner reports the files of each.
export function repairLanes(items, tasks, known = []) {
  const ownersOf = (path) => tasks.filter((t) => ownsPath(t.files, path))
  const meant = (name) => (name.includes('/') ? ownersOf(name) : tasks.filter((t) => ownsPath(t.files, name) || t.files.some((f) => f.endsWith(`/${name}`))))
  const files = [...known, ...items.flatMap((i) => (i.file ? [i.file.replace(/:\d.*$/, '')] : []))]
  const ext = (p) => /\.[A-Za-z0-9]+$/.exec(p)?.[0].toLowerCase()
  const kinds = new Set(files.map(ext))
  const open = tasks.some((t) => t.files.some((f) => f.includes('*') || f.endsWith('/') || !/\.[^/.]+$/.test(f))) // a folder or glob is owned
  const found = new Map() // task id → its items
  for (const item of items) {
    if (!FINDING.test(item.fp) || !item.file) return null
    const own = ownersOf(item.file.replace(/:\d.*$/, ''))
    if (own.length !== 1) return null
    const unsure = (name) => {
      const real = name.includes('/') ? [] : files.filter((p) => p === name || p.endsWith(`/${name}`))
      const owners = [...meant(name), ...real.flatMap(ownersOf)]
      if (owners.some((t) => t !== own[0]) || real.some((p) => !ownersOf(p).length)) return true
      if (owners.length) return false
      return name.includes('/') ? /\/[^/]*\.[A-Za-z]{1,5}$/.test(name) : open && kinds.has(ext(name))
    }
    if ((item.text.match(PATHS) ?? []).some((p) => unsure(p.replace(/\.+$/, '')))) return null
    found.set(own[0].id, [...(found.get(own[0].id) ?? []), item])
  }
  const owners = tasks.filter((t) => found.has(t.id))
  if (owners.length < 2 || owners.some((t) => owners.some((o) => ancestors(tasks, t.id).has(o.id)))) return null
  const lanes = [[], []]
  const load = (lane) => lane.reduce((n, t) => n + found.get(t.id).length, 0)
  for (const t of owners) lanes[load(lanes[0]) <= load(lanes[1]) ? 0 : 1].push(t)
  return lanes.map((ts) => ({ id: ts[0].id, title: ts.map((t) => t.title).join('; '), files: ts.flatMap((t) => t.files), done: ts.flatMap((t) => t.done), items: ts.flatMap((t) => found.get(t.id)) }))
}
