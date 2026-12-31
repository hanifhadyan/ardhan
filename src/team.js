// Team mode, phase 2a: the spec's optional `## Tasks` section, its validation and a pure scheduler.
// No I/O. Nothing here runs a task: the engine only stores the tasks for now.
//
//   ### T1: <title>
//   - Files: src/a.js, test/a.test.mjs
//   - Depends: T0, T2          (optional)
//   - Done when: <one testable outcome>

const list = (s) => s.split(',').map((x) => x.trim().replace(/^`+|`+$/g, '')).filter(Boolean)
const ids = (s) => (/^none$/i.test(s.trim()) ? [] : list(s).map((x) => x.toUpperCase()))

/** The spec's `## Tasks` as [{id, title, files, depends, done}] in spec order; [] without the section. */
export function parseTasks(specText) {
  // Markdown allows up to 3 spaces of indent and any spaces/tabs after the `#`s: `  ##  Tasks` is a valid heading.
  const section = String(specText ?? '').split(/^ {0,3}##[ \t]+Tasks\b[^\n]*(?:\n|$)/m)[1]?.split(/^ {0,3}##[ \t]+/m)[0] ?? ''
  const out = []
  // shortcut: a `###` heading that is not `T<n>` is skipped, not reported; upgrade if planners get it wrong.
  for (const block of section.split(/^ {0,3}###[ \t]+/m).slice(1)) {
    const [head, ...lines] = block.split(/\r?\n/)
    const h = /^(T\d+)\s*[:.)-]?\s*(.*)$/i.exec(head.trim())
    if (!h) continue
    const t = { id: h[1].toUpperCase(), title: h[2].trim(), files: [], depends: [], done: [] }
    for (const line of lines) {
      const m = /^\s*[-*]\s*(files|depends|done when)\s*:\s*(.*)$/i.exec(line)
      if (!m) continue
      const key = m[1].toLowerCase()
      if (key === 'files') t.files.push(...list(m[2]))
      else if (key === 'depends') t.depends.push(...ids(m[2]))
      else if (m[2].trim()) t.done.push(m[2].trim())
    }
    out.push(t)
  }
  return out
}

const norm = (p) => p.replace(/^\.\//, '')
const isGlob = (p) => p.includes('*')
// `**/` also matches no directory at all (`src/**/*.js` owns `src/a.js`), as in every glob tool
const globRe = (g) => new RegExp(`^${g.replace(/\*\*\/|\*\*|\*|[.+?^${}()|[\]\\]/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : m === '*' ? '[^/]*' : `\\${m}`))}$`)
const under = (dir, p) => p.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

/** Do two owned paths clash: equal, one a directory prefix of the other, or a glob matching the other. */
// shortcut: a glob is only tested against the other path as written, so `src/**/*.js` vs the directory `src/lib/` is missed; two globs are compared by fixed prefix only (`src/*.js` vs `src/a*` → true even if no file fits both); upgrade if that bites.
export function pathsOverlap(a, b) {
  a = norm(a); b = norm(b)
  if (a === b || under(a, b) || under(b, a)) return true
  if ((isGlob(a) && globRe(a).test(b)) || (isGlob(b) && globRe(b).test(a))) return true
  // two globs: overlap when their fixed prefixes (up to the first *) overlap
  return isGlob(a) && isGlob(b) && fixedPrefixesOverlap(a, b)
}

const fixedPrefixesOverlap = (a, b) => {
  const x = a.slice(0, a.indexOf('*')), y = b.slice(0, b.indexOf('*'))
  return x.startsWith(y) || y.startsWith(x)
}

/** The tests beside a file with its base name: a/x.mjs and a/x.test.mjs both give a/x.test.* and a/x.spec.*. None for a glob. */
const siblingTests = (p) => {
  const m = !isGlob(p) && /^(.+?)(?:\.(?:test|spec))?\.[^./]+$/.exec(norm(p))
  return m ? [`${m[1]}.test.*`, `${m[1]}.spec.*`] : []
}

/**
 * May a task that owns files change p: whatever pathsOverlap accepts, or a test file beside an owned file with
 * the same base name (the planner gives the tests of a file to the task that owns it).
 */
// shortcut: a glob p gets no sibling match (two globs are only compared by prefix, so it would flag unrelated pairs), so a task owning a.js and one owning a glob that covers a.test.js are not flagged; upgrade if that bites.
export const ownsPath = (files, p) => files.some((f) => pathsOverlap(f, p) || (!isGlob(p) && siblingTests(f).some((g) => pathsOverlap(g, p))))

const clash = (x, y) => {
  for (const a of x.files) for (const b of y.files) if (ownsPath([a], b) || ownsPath([b], a)) return [a, b]
  return null
}

/** Ids a task depends on, directly or through others (cycle safe). */
export function ancestors(tasks, id) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const seen = new Set()
  const walk = (i) => { for (const d of byId.get(i)?.depends ?? []) if (!seen.has(d)) { seen.add(d); walk(d) } }
  walk(id)
  return seen
}

/**
 * The files a task may change: its own, plus those of every task it depends on. Those tasks are merged before it
 * starts, so their files are free again (a test the dependency owns often needs the dependent's change too).
 */
export function ownedFiles(tasks, id) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  return [...new Set([...(byId.get(id)?.files ?? []), ...[...ancestors(tasks, id)].flatMap((d) => byId.get(d)?.files ?? [])])]
}

/** Problems that make the task list unusable; [] when valid. */
export function validateTasks(tasks, { maxTasks = 6 } = {}) {
  const problems = []
  const byId = new Map()
  if (tasks.length > maxTasks) problems.push(`${tasks.length} tasks, at most ${maxTasks} allowed`)
  for (const t of tasks) {
    if (byId.has(t.id)) problems.push(`duplicate task id ${t.id}`)
    byId.set(t.id, t)
    if (!t.files.length) problems.push(`${t.id} has no Files`)
  }
  for (const t of tasks) for (const d of t.depends) if (!byId.has(d)) problems.push(`${t.id} depends on ${d}, which does not exist`)
  // cycles: depth-first; a dependency still on the path is a cycle
  const done = new Set()
  const path = []
  const visit = (id) => {
    if (path.includes(id)) { problems.push(`dependency cycle ${[...path.slice(path.indexOf(id)), id].join(' -> ')}`); return }
    if (done.has(id) || !byId.has(id)) return
    path.push(id)
    for (const d of byId.get(id).depends) visit(d)
    path.pop()
    done.add(id)
  }
  for (const t of tasks) visit(t.id)
  // two tasks may own the same path only when one (transitively) waits for the other
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const [x, y] = [tasks[i], tasks[j]]
      if (x.id === y.id || ancestors(tasks, x.id).has(y.id) || ancestors(tasks, y.id).has(x.id)) continue
      const c = clash(x, y)
      if (c) problems.push(`${x.id} (${c[0]}) and ${y.id} (${c[1]}) own overlapping paths and neither depends on the other`)
    }
  }
  return problems
}

/** Parse and validate a spec's tasks: each starts `pending`; throws one error that lists every problem. */
export function tasksOf(specText, opts) {
  const tasks = parseTasks(specText)
  const problems = validateTasks(tasks, opts)
  if (problems.length) throw new Error(`the spec's tasks are not valid:\n- ${problems.join('\n- ')}`)
  return tasks.map((t) => ({ ...t, state: 'pending' }))
}

/** One line per task for a plan printout: `T1 [src/a.js, src/b.js] after T0`. */
export const taskLine = (t) => `${t.id} [${t.files.join(', ')}]${t.depends.length ? ` after ${t.depends.join(', ')}` : ''}`

/** Ids that may start now. `state` maps id → pending|running|ready|merged|blocked (a missing id is pending). */
export function nextTasks(tasks, state, { maxParallel = 3 } = {}) {
  const at = (id) => state[id] ?? 'pending'
  const running = tasks.filter((t) => at(t.id) === 'running')
  const out = []
  for (const t of tasks) {
    if (running.length >= maxParallel) break
    if (at(t.id) !== 'pending' || !t.depends.every((d) => at(d) === 'merged')) continue
    if (running.some((r) => clash(r, t))) continue
    running.push(t) // a task picked now counts as running for the rest of this pass
    out.push(t.id)
  }
  return out
}

/** `done` when every task is merged; `stuck` = pending tasks that can never start because a dependency is blocked. */
export function teamStatus(tasks, state) {
  const at = (id) => state[id] ?? 'pending'
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const dead = (id, seen = new Set()) => {
    if (at(id) === 'blocked') return true
    if (seen.has(id) || at(id) !== 'pending') return false
    seen.add(id)
    return (byId.get(id)?.depends ?? []).some((d) => dead(d, seen))
  }
  return {
    done: tasks.every((t) => at(t.id) === 'merged'),
    stuck: tasks.filter((t) => at(t.id) === 'pending' && t.depends.some((d) => dead(d))).map((t) => t.id),
  }
}
