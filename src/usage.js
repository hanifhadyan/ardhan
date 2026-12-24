// Token numbers, in one place. `usage.input` is the whole prompt sent (cache reads and writes included), so a run's
// new work is `input - cacheRead + output` and its cached work is `cacheRead`. Every reader (the board row, `follow`,
// `ardhan status`) takes its numbers from tokenSummary; `ardhan usage` sums per-agent tokens with usageReport.
// Pure: no clock, no disk. Records from before cacheWrite and calls existed read as 0.
import { basename } from 'node:path'

/** The displayed numbers of a `usage` object (a run's, or one agent's `tokens`). */
export function tokenSummary(usage) {
  const input = usage?.input ?? 0
  const output = usage?.output ?? 0
  const cached = usage?.cacheRead ?? 0
  return { new: input - cached + output, cached, output }
}

const REPAIR = new Set(['repairer', 'debugger'])
const REVIEW = new Set(['reviewer', 'cross-check', 'security-reviewer', 'ui-reviewer', 'ux-reviewer', 'tester'])
const DAY = 86_400_000

const add = (row, t) => {
  const s = tokenSummary(t)
  row.new += s.new
  row.cached += s.cached
  row.output += s.output
  row.calls += t?.calls ?? 0
  row.agents += 1
}
const empty = () => ({ new: 0, cached: 0, output: 0, calls: 0, agents: 0 })

/**
 * Totals over run records, summed from each agent's own `tokens` (every agent counts; missing token fields are 0), grouped by
 * project (repo folder name), role and provider/model. Repair share: the new tokens of repairer and debugger agents
 * plus every reviewer or cross-check agent after the first of its role in its unit (the run, or the team task).
 * `days`: only runs created in the last N days (`now` is the clock).
 * @returns {{runs, from?, to?, total, byProject, byRole, byModel, repair: {new, share}}}
 */
export function usageReport(runs, { days, now = Date.now() } = {}) {
  const used = runs.filter((r) => days == null || r.createdAt >= now - days * DAY)
  const total = empty()
  const groups = { byProject: Object.create(null), byRole: Object.create(null), byModel: Object.create(null) } // no prototype: a repo named `__proto__` is a plain key
  let repair = 0
  for (const r of used) {
    const seen = new Set()
    for (const a of [...(r.agents ?? [])].sort((x, y) => (x.startedAt ?? 0) - (y.startedAt ?? 0))) {
      const unit = `${a.role}/${a.task ?? ''}`
      if (REPAIR.has(a.role) || (REVIEW.has(a.role) && seen.has(unit))) repair += tokenSummary(a.tokens).new
      seen.add(unit)
      add(total, a.tokens)
      for (const [group, key] of [['byProject', basename(r.repo ?? '') || '?'], ['byRole', a.role ?? '?'], ['byModel', `${a.provider ?? '?'}/${a.model ?? '?'}`]]) add((groups[group][key] ??= empty()), a.tokens)
    }
  }
  const times = used.map((r) => r.createdAt).filter(Boolean)
  return { runs: used.length, from: times.length ? Math.min(...times) : undefined, to: times.length ? Math.max(...times) : undefined, total, ...groups, repair: { new: repair, share: total.new ? repair / total.new : 0 } }
}

const day = (t) => new Date(t).toISOString().slice(0, 10)
const COLUMNS = ['new', 'cached', 'output', 'calls', 'agents']

/** The text of `ardhan usage`. */
export function usageText(rep, { days } = {}) {
  if (!rep.runs) return `No runs${days != null ? ` in the last ${days} days` : ''}.`
  const line = (name, v) => `${name.padEnd(34)}${COLUMNS.map((c) => String(v[c] ?? c).padStart(12)).join('')}`
  const table = (title, rows) => [`\n${title}`, ...Object.entries(rows).sort((a, b) => b[1].new - a[1].new).map(([k, v]) => line(`  ${k}`, v))]
  return [
    `${rep.runs} runs, ${day(rep.from)} to ${day(rep.to)}${days != null ? ` (last ${days} days)` : ''}`,
    line('', {}),
    line('total', rep.total),
    ...table('by project', rep.byProject),
    ...table('by role', rep.byRole),
    ...table('by model', rep.byModel),
    `\nrepair rounds: ${(rep.repair.share * 100).toFixed(1)}% of new tokens (${rep.repair.new})`,
  ].join('\n')
}
