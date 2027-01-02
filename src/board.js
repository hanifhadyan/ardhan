// `ardhan board`: every run at a glance, as one JSON read model for both front ends (`ardhan ui` and the Hermes
// dashboard tab). Pure: the caller passes the clock. Status text comes from statusView, never rebuilt here. Only
// titles, labels, status lines and counts leave in the three lists of `ardhan board --json`. `runs`, for the local page only, also carries
// planner questions, the MR description, review drafts and real-test proof (through the caller's reader), the text of acceptance criteria
// and Done-when lines, and what agents answered about the work (findings, summaries, evidence, why a step failed), always through
// `quote` of timeline.js. No prompt, note or rest of the spec.
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { runTitle, statusView } from './status.js'
import { FILE_TOOLS, shortActivity, shortModel, stepAgent, testerCounts, waitsOnMainChat } from './follow.js'
import { mrKey, proofWarning, reviewerLine } from './forge.js'
import { blockedText, quote, timelineOf, worktrees } from './timeline.js'
import { isApproval, isNamedYes } from './approval.js'
import { tokenSummary } from './usage.js'
import { BLOCKED, pauseText, realTestCases, todoItem } from './store.js'
import { isQueued } from './queue.js'
import { sha256 } from './review.js'

const FINISHED = ['done', 'cancelled']
const WAITING = ['approve', 'ready', 'ship', 'blocked', 'paused']
/** A run the user has to act on: a waiting stage outside the queue, or a run that waits on the main chat (stage `review`, which otherwise runs). */
const needsYou = (r) => (WAITING.includes(r.stage) && !isQueued(r)) || waitsOnMainChat(r)

/** One line for why a waiting run waits. */
export function why(r) {
  if (waitsOnMainChat(r)) {
    const c = testerCounts(r)
    return `Waiting on main chat: ${r.mainChat.movedTo ? 'the branch moved after the proof' : [c['not-run'] && `${c['not-run']} not-run cases`, c.fail && `${c.fail} failed cases`].filter(Boolean).join(', ')}`
  }
  if (r.stage === 'approve') return 'Spec ready for your yes'
  if (r.stage === 'ready') return r.kind === 'review' ? `Review draft ready${r.review ? `: ${r.review.verdict}` : ''}` : r.kind === 'resolve' ? 'Merge resolved, checks fail' : 'Checks and review passed'
  if (r.stage === 'ship') return 'Ship preview ready'
  if (r.stage === 'blocked') return `Blocked: ${r.blocked?.reason ?? 'unknown'}`
  return r.paused?.reason === 'remote_diverged' ? 'Remote branch changed' : r.paused?.reason || r.paused?.provider ? pauseText(r).replace(/^./, (c) => (r.paused.provider ? c : c.toUpperCase())) : 'Provider usage limit'
}

/** The fields every entry has. */
const entry = (r) => ({
  id: r.id,
  title: runTitle(r),
  repo: basename(r.repo ?? ''),
  stage: r.stage,
  ...(r.kind === 'review' && { kind: 'review', ...(r.review && { verdict: r.review.verdict, counts: r.review.counts }) }),
  ...(r.kind === 'resolve' && { kind: 'resolve' }),
  ...(r.kind === 'audit' && { kind: 'audit', ...(r.audit?.report && { verdict: r.audit.verdict, counts: r.audit.counts, report: r.audit.report }) }),
  ...(r.mr?.url && { mr: r.mr.url }),
  ...(r.ticket?.ref && { ticket: r.ticket.ref }),
  startedAt: r.execStartedAt ?? r.createdAt,
  updatedAt: r.updatedAt,
})

function needsYouEntry(r, lines) {
  return {
    ...entry(r),
    you: lines.at(-1), // statusView ends with the You: line
    why: why(r),
    at: r.ready?.at ?? r.paused?.at ?? r.stageAt ?? r.updatedAt, // when it started to wait
    ...(r.paused?.resetAt && { resetAt: r.paused.resetAt }),
  }
}

function runningEntry(r, lines) {
  // lines[1] is `<id> · <title> · step N of M · <spent> · <left>`: cut the known head, split the rest
  const [step, spent, left] = lines[1].slice(`${r.id} · ${runTitle(r)} · `.length).split(' · ')
  return {
    ...entry(r),
    now: lines[0].replace(/^▶ NOW\s+/, ''), // role, model, effort, time on step, activity
    step, // "step 2 of 5", with "(+1 repair)" after a repair round
    spent,
    left, // "~3–9m left" or "time left unknown"
    tasks: (r.tasks ?? []).map((t) => ({ id: t.id, state: t.state ?? 'pending', title: String(t.title ?? '').slice(0, 100) })),
  }
}

function recentEntry(r) {
  return {
    ...entry(r),
    outcome: r.stage === 'done' ? 'done' : 'stopped',
    spentMs: r.execStartedAt ? (r.ready?.at ?? r.updatedAt ?? r.execStartedAt) - r.execStartedAt : null,
    tokens: tokenSummary(r.usage).new, // new tokens only; the cache reads are `cached`
    cached: tokenSummary(r.usage).cached,
  }
}

/** A file tool's path as the worktree sees it; a path outside every worktree (or climbing out of it) shrinks to its file name. */
function relPath(p, roots) {
  for (const root of roots) {
    const rel = relative(root, resolve(root, p))
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/')
  }
  return !isAbsolute(p) && !p.split(/[\\/]/).includes('..') ? p : basename(p)
}

const SHELL_TOOLS = /^(bash|terminal|shell)$/i // as in follow.js
const PROGRAM = /^[A-Za-z][\w.+-]*$/ // a bare name: no path, no flag
// The subcommands that may follow a program. Any other word could be an argument (`echo hunter`), so it never leaves.
const SUBCOMMANDS = Object.fromEntries(Object.entries({
  git: 'add branch checkout cherry-pick clone commit diff fetch grep log merge pull push rebase reset restore show stash status switch tag worktree',
  npm: 'ci install run run-script test start build publish',
  pnpm: 'install run test build add',
  yarn: 'install run test build add',
  bun: 'install run test build add',
  cargo: 'build check clippy fmt run test',
  go: 'build fmt generate mod run test vet',
  docker: 'build compose exec images logs ps pull run',
  gh: 'api issue pr repo run',
  glab: 'api ci issue mr repo',
  pip: 'install list',
}).map(([program, words]) => [program, new Set(words.split(' '))]))
/**
 * What the agent does, safe to show on the local page (the Now rows): a file tool keeps its path (relative to `roots`, the
 * worktrees it may work in); a shell tool keeps only its program, and its subcommand when the pair is a known one (SUBCOMMANDS);
 * any other tool keeps its name. A command or a search query can hold a token (`curl -H "Authorization: Bearer ***"`), so
 * those never leave.
 */
export function safeActivity(text, roots = []) {
  const [tool, ...target] = String(text).split(' ')
  if (FILE_TOOLS.test(tool)) { const p = target.join(' ').trim(); return p ? `${tool} ${relPath(p, roots)}` : tool }
  if (!SHELL_TOOLS.test(tool)) return tool
  const [, program, sub] = shortActivity(text).split(' ')
  return PROGRAM.test(program ?? '') && !/^(for|while|until|if|then|do|case|function|select)$/.test(program) ? [tool, program, SUBCOMMANDS[program]?.has(sub) && sub].filter(Boolean).join(' ') : tool
}
/** What the legacy surfaces (the status lines, `ardhan board`, the Hermes dashboard) show of an activity, as before: the tool name, and the target of a file tool only. */
const plainActivity = (text) => { const [tool, ...target] = String(text).split(' '); return FILE_TOOLS.test(tool) ? `${tool} ${target.join(' ')}`.trim() : tool }
/** The worktrees an agent works in: its team task's, then the run's. */
export const rootsOf = (r, a) => [(r.tasks ?? []).find((t) => t.id === a.task)?.worktree?.path, r.worktree?.path].filter(Boolean)
export const safeRun = (r) => ({ ...r, agents: (r.agents ?? []).map((a) => (a.activity ? { ...a, activity: plainActivity(a.activity) } : a)) })

// ---------------------------------------------------------------- usage: tokens per model and stage, bands, rates, plans

const DAY = 86_400_000
const MIN = 60_000
const BASELINE_DAYS = 30
const BASELINE_MIN = 10 // runs (or runs that used a stage) a band needs
// role → stage, in flow order (the key order of the values). A role not listed counts as Build, so the stages add up to the run.
const STAGE_OF = { planner: 'Plan', implementer: 'Build', reviewer: 'Review', 'task-reviewer': 'Review', 'cross-check': 'Review', 'security-reviewer': 'Review', tester: 'Real test', 'ui-reviewer': 'UI / UX', 'ux-reviewer': 'UI / UX', repairer: 'Repair', debugger: 'Repair', auditor: 'Audit', retro: 'Retro' }
const STAGES = [...new Set(Object.values(STAGE_OF))]
const PLANS = { claude: 'Claude Max', codex: 'ChatGPT Plus' }
const colorOf = (m = '') => (/opus/i.test(m) ? 'opus' : /sonnet/i.test(m) ? 'sonnet' : /haiku/i.test(m) ? 'haiku' : /fable/i.test(m) ? 'fable' : /^gpt/i.test(m) ? 'gpt' : 'other')

/** What an agent has used: its final `tokens`, or the running count while it works. */
const tokensOf = (a) => a.tokens ?? (a.status === 'running' ? a.liveTokens : undefined)

/** New tokens per minute of a running agent that has a count; null otherwise (a dash on the page). */
function rateOf(a, now) {
  const mins = (now - a.startedAt) / MIN
  return a.status === 'running' && tokensOf(a) && mins > 0 ? Math.round(tokenSummary(tokensOf(a)).new / mins) : null
}
/** One row per agent: stage, model key, new and cached tokens, rate. */
const agentRows = (r, now) => (r.agents ?? []).map((a) => {
  const { new: n, cached } = tokenSummary(tokensOf(a))
  return { a, stage: STAGE_OF[a.role] ?? 'Build', key: `${a.provider ?? '?'}/${a.model ?? '?'}`, new: n, cached, rate: rateOf(a, now) }
})
const sum = (rows, f = 'new') => rows.reduce((n, x) => n + x[f], 0)

/** Whole percents of `nums` that add up to 100 (largest remainder); all 0 when there is nothing. */
function shares(nums) {
  const add = (xs) => xs.reduce((a, b) => a + b, 0)
  const n = nums.map((x) => Math.max(0, x))
  const total = add(n)
  if (!total) return n.map(() => 0)
  const raw = n.map((x) => (x * 100) / total)
  const out = raw.map(Math.floor)
  raw.map((x, i) => [x - out[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, 100 - add(out)).forEach(([, i]) => { out[i] += 1 })
  return out
}

/**
 * Where `x` new tokens sit among `values`, by nearest rank (rank = ceil(p·n/100)): Small below p25, Normal to p75, Big to p95,
 * Over above. Null with fewer than 10 values. `fewer` counts the values below x.
 */
export function bandOf(values, x) {
  if (values.length < BASELINE_MIN) return null
  const s = [...values].sort((a, b) => a - b)
  const at = (p) => s[Math.max(1, Math.ceil((p * s.length) / 100)) - 1]
  const [p25, p75, p95] = [at(25), at(75), at(95)]
  return { name: x < p25 ? 'small' : x <= p75 ? 'normal' : x <= p95 ? 'big' : 'over', p25, p75, p95, n: s.length, fewer: s.filter((v) => v < x).length }
}

/** The finished runs a band compares against: `{ id, total, stages: Map(stage → new tokens) }`. */
const baselineOf = (all, now) => all.filter((r) => r.stage === 'done' && !r.kind && r.createdAt >= now - BASELINE_DAYS * DAY).map((r) => {
  const rows = agentRows(r, now)
  return { id: r.id, total: sum(rows), stages: new Map(STAGES.map((s) => [s, rows.filter((x) => x.stage === s)]).filter(([, g]) => g.length).map(([s, g]) => [s, sum(g)])) }
})

/** The model rows of `rows`, biggest first: `{ key, name, color, plan, new, cached, all }`. */
function modelsOf(rows) {
  const by = new Map()
  for (const x of rows) {
    const m = by.get(x.key) ?? { key: x.key, name: shortModel(x.a.model), color: colorOf(x.a.model), plan: PLANS[x.a.provider] ?? null, new: 0, cached: 0 }
    by.set(x.key, m)
    m.new += x.new
    m.cached += x.cached
  }
  return [...by.values()].map((m) => ({ ...m, all: m.new + m.cached })).sort((a, b) => b.new - a.new)
}

/** A run's `usage`: totals, models, stages in flow order (each with its model split, its agents and its band) and the run's band. */
function usageEntry(r, now, baseline) {
  const rows = agentRows(r, now)
  const others = baseline.filter((b) => b.id !== r.id)
  const models = modelsOf(rows)
  const pct = shares(models.map((m) => m.new))
  const total = sum(rows)
  const cached = sum(rows, 'cached')
  return {
    totals: { new: total, cached, all: total + cached },
    rate: rows.some((x) => x.rate != null) ? sum(rows.filter((x) => x.rate != null), 'rate') : null, // new tokens per minute of the agents working now; null when none has a count
    models: models.map(({ key, ...m }, i) => ({ id: key, ...m, pct: pct[i] })), // `id` is provider/model: two model ids can share one short name
    stages: STAGES.map((name) => [name, rows.filter((x) => x.stage === name)]).filter(([, g]) => g.length).map(([name, g]) => ({
      name,
      new: sum(g),
      cached: sum(g, 'cached'),
      all: sum(g) + sum(g, 'cached'),
      models: modelsOf(g).map((m) => ({ id: m.key, name: m.name, color: m.color, new: m.new, cached: m.cached, all: m.all })),
      agents: g.map((x) => ({ role: x.a.role, task: x.a.task ?? null, model: shortModel(x.a.model), color: colorOf(x.a.model), effort: x.a.effort ?? null, new: x.new, cached: x.cached, all: x.new + x.cached, status: x.a.status ?? null, rate: x.rate })),
      band: bandOf(others.filter((b) => b.stages.has(name)).map((b) => b.stages.get(name)), sum(g)),
    })),
    band: bandOf(others.map((b) => b.total), total),
  }
}

const VERBS = { Read: 'reading', read_file: 'reading', Edit: 'editing', MultiEdit: 'editing', NotebookEdit: 'editing', patch: 'editing', Write: 'writing', write_file: 'writing', Grep: 'searching', Glob: 'searching', search_files: 'searching' }
/** An activity as the page says it, from its safe form: `{ verb: 'editing', target: 'src/a.js' }`. */
export function doingOf(text, roots) {
  const [tool, ...target] = (text ? safeActivity(text, roots) : '').split(' ')
  return { verb: !tool ? 'working' : (VERBS[tool] ?? (SHELL_TOOLS.test(tool) ? 'running' : tool)), target: target.join(' ') }
}

const MAX_ITEM = 200
/**
 * What a running builder or tester goes through, with how far it says it is: `{ id, text, state }`. The state comes from its own todo list:
 * `doing`, `claimed` (it says done; nothing has checked that) or `todo`. Only a review's verdict on a criterion makes one `met` or `open`,
 * and an open one the agent works on again shows its new claim. Other roles have no list.
 */
function itemsOf(r, a) {
  const builds = a.role === 'implementer' || a.role === 'repairer'
  const task = (r.tasks ?? []).find((t) => t.id === a.task)
  const list = a.role === 'tester' ? realTestCases(r.spec?.text).map((c) => ({ id: c.key, text: `${c.surface} · ${c.input}` }))
    : !builds ? [] : task ? (task.done ?? []).map((text, i) => ({ id: `${task.id}.${i + 1}`, text: String(text) })) : criteriaOf(r)
  return list.map(({ id, text, state }) => {
    const mine = (a.todos ?? []).filter((t) => todoItem(t) === id.toUpperCase())
    const said = mine.some((t) => t.status === 'in_progress') ? 'doing' : mine.length && mine.every((t) => t.status === 'completed') ? 'claimed' : null
    return { id, text: text.slice(0, MAX_ITEM), state: said === 'doing' || state !== 'met' ? said ?? state ?? 'todo' : state }
  })
}

/** The agent of a step, as `ardhan follow` finds it, and the implementer of a conflict resolution (follow does not know that step). */
const agentOfStep = (r, s) => (s.key === 'resolve' ? [...(r.agents ?? [])].reverse().find((a) => a.role === 'implementer' && a.startedAt >= (s.startedAt ?? 0) - 2000) : stepAgent(r, s))
// What the page says a step does, by its key: phase, sentence, and the sentence in an MR review when that one differs.
const DOES = {
  plan: ['Planning', 'Reading the project and writing the plan'], // the planner has no step: nowRows makes its row
  worktree: ['Setting up', 'Making a separate copy of the project and installing its packages'],
  worktrees: ['Setting up', 'Making separate copies of the old and the new code and installing their packages'],
  clone: ['Setting up', 'Making a separate copy of the project'],
  read: ['Setting up', 'Reading the merge request', 'Reading the merge request, its notes and its ticket'],
  conflicts: ['Setting up', 'Finding the files that conflict'],
  implement: ['Building', 'Writing the code for the spec'],
  baseline: ['Testing', 'Running the checks on the old code, to know what already failed'],
  regression: ['Testing', 'Running the new test on the old code, where it must fail, and on the new code'],
  tester: ['Testing', 'Trying the change in the real app, case by case'],
  'checks-base': ['Testing', 'Running the checks on the code before the merge request'],
  'checks-head': ['Testing', 'Running the checks on the merge request'],
  'checks-security': ['Testing', 'Scanning the merge request for known security problems'],
  checks: ['Testing', 'Running the checks on the merged code'],
  guard: ['Testing', 'Making sure no conflict is left', 'Making sure the merge request did not change during the review'],
  review: ['Reviewing', 'Reading the new code for mistakes and comparing it with the spec', 'Reading the merge request for mistakes'],
  'review-security': ['Reviewing', 'Looking for security problems in the new code', 'Looking for security problems in the merge request'],
  'cross-check': ['Reviewing', 'Letting a second model check the new code', 'Letting a second model check the merge request'],
  'review-ui': ['Reviewing', 'Checking how the changed screens look'],
  'review-ux': ['Reviewing', 'Checking how easy the changed screens are to use'],
  audit: ['Reviewing', 'Reading the whole project to find problems'],
  repair: ['Fixing', 'Fixing what the review, tests or checks found'],
  resolve: ['Fixing', 'Resolving the merge conflicts'],
  debugger: ['Finding the cause', 'Finding out why the last fix did not work'],
}
const AGAIN = new Set(['review', 'review-security', 'cross-check', 'review-ui', 'review-ux', 'regression', 'tester'])
const PHASE_OF_STAGE = { plan: 'Planning', approve: 'Planning', checks: 'Testing', review: 'Reviewing', repair: 'Fixing' } // for a key DOES does not know

/** `{ phase, does }` of a step: from its key, round and task and the run's kind, never from its label. */
function saidOf(r, s) {
  // "again" names a repair only when this unit's round had one that finished: a re-check after a resume had none
  const again = !(s.round >= 1) ? '' : (r.steps ?? []).some((x) => x.key === 'repair' && x.state === 'done' && x.round === s.round && x.task === s.task) ? `again after repair round ${s.round}` : s.round > 1 ? `again (round ${s.round})` : ''
  if (s.key.startsWith('check:')) {
    const name = s.key.slice('check:'.length)
    const rest = name.startsWith('final') ? name.slice('final'.length) : ''
    // the engine records a whole-suite check under its plain name with stage `final`. `check:finalize` is the key of the check
    // `finalize` and of the whole suite's `ize`, and records stay after a round: only the one running now says which it is
    const checks = (s.task ? (r.tasks ?? []).find((t) => t.id === s.task) : r)?.checks
    const running = (n) => Object.hasOwn(checks ?? {}, n) && checks[n]?.status === 'RUNNING'
    const whole = running(rest) && checks[rest].stage === 'final' && !running(name)
    const what = whole ? rest : name
    const subject = what !== 'unit' ? `the check "${what}"` : whole ? 'the whole unit test suite' : 'the unit tests'
    return { phase: 'Testing', does: `Running ${subject} ${again || 'on the new code'}` }
  }
  if (!Object.hasOwn(DOES, s.key)) return { phase: PHASE_OF_STAGE[r.stage] ?? 'Building', does: `Running the step "${s.key}"` }
  const [phase, plain, mrReview] = DOES[s.key]
  const words = (r.kind === 'review' && mrReview) || plain
  if (s.key === 'implement' && s.task) return { phase, does: `Writing the code for task ${s.task}` }
  if (s.key === 'repair') return { phase, does: s.round ? `${words} (round ${s.round})` : words }
  return { phase, does: AGAIN.has(s.key) && again ? `${words}, ${again}` : words }
}

/** One row per running step of a run (team tasks too): label, phase, what it does in words, who runs it, rate and, with an agent, a verb with a safe target. A run planning has no step (`ardhan follow` shows none), so its running planner gives the Plan row. */
function nowRows(r, now) {
  const row = (step, label, a) => {
    const base = { label, ...saidOf(r, step), ...(step.task && { task: step.task }), startedAt: step.startedAt ?? null }
    if (!a) return { ...base, model: null, effort: null, rate: null }
    const live = a.status === 'running'
    const log = live ? a.log ?? [] : [] // already safe: host.js stores it that way
    const { verb, target } = log.at(-1) ?? doingOf(live ? a.activity : '', rootsOf(r, a))
    return { ...base, agent: a.id, role: a.role, model: shortModel(a.model), effort: a.effort ?? 'default', rate: rateOf(a, now), verb, target, log, items: itemsOf(r, a) }
  }
  const active = (r.steps ?? []).filter((s) => s.state === 'running')
  // parallel repair: the engine wraps its lanes in a repair step of no task and no agent, which is not one more repairer
  const running = active.filter((s) => s.key !== 'repair' || s.task || agentOfStep(r, s) || !active.some((x) => x.key === 'repair' && x.task && x.round === s.round))
  const rows = running.map((s) => row(s, `${s.task ? `${s.task} ` : ''}${s.label}`, agentOfStep(r, s)))
  const planner = r.stage === 'plan' && !running.length && [...(r.agents ?? [])].reverse().find((a) => a.role === 'planner' && a.status === 'running')
  return planner ? [row({ key: 'plan', startedAt: planner.startedAt }, 'Plan', planner)] : rows
}

/** The quota windows the file holds for a provider, as `{ windows, at }`; nothing for a missing or malformed entry. A window that has reset since is left out: its number is about the time before. */
function quotaOf(file, provider, now) {
  const q = file?.[provider]
  if (!q || !Array.isArray(q.windows) || !Number.isFinite(q.at)) return {}
  const windows = q.windows.filter((w) => w && Number.isFinite(w.usedPercent) && !(w.resetsAt <= now) && typeof w.name === 'string' && w.name).map((w) => ({ name: w.name, usedPercent: w.usedPercent, ...(Number.isFinite(w.resetsAt) && { resetsAt: w.resetsAt }) }))
  return windows.length ? { windows, at: q.at } : {}
}

/** One entry per subscription: new tokens of the last 24 hours (live counts included) split by model, and the quota file's windows. */
function plansOf(all, now, quota) {
  return Object.entries(PLANS).map(([provider, name]) => {
    const rows = []
    const runs = new Set()
    for (const r of all) {
      for (const x of agentRows(r, now)) {
        if (x.a.provider !== provider || !((x.a.endedAt ?? x.a.startedAt) >= now - DAY)) continue
        rows.push(x)
        runs.add(r.id)
      }
    }
    const models = modelsOf(rows)
    const pct = shares(models.map((m) => m.new))
    return { name, provider, new: sum(rows), runs: runs.size, models: models.map(({ key, ...m }, i) => ({ name: m.name, color: m.color, new: m.new, pct: pct[i] })), ...quotaOf(quota, provider, now) }
  })
}

// ---------------------------------------------------------------- runs[]: the flow board's one list

const COLUMNS = { plan: 'plan', implement: 'build', checks: 'build', repair: 'build', review: 'review', ready: 'approve', ship: 'approve', paused: 'approve', blocked: 'answer', done: 'done' }
const asking = (r) => r.stage === 'approve' && Boolean(r.questions?.length) && !r.approval // the same test statusView's You: line makes
// an audit plans nothing: until its executor starts it already counts as review work
const columnOf = (r) => (r.stage === 'approve' ? (asking(r) ? 'answer' : 'approve') : (COLUMNS[r.kind === 'audit' && r.stage === 'plan' ? 'review' : r.stage] ?? 'build'))

const titleCase = (s) => s.split(/[-_.\s]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
const KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/

/** The MR (or PR) of a run as the user says it: `!67` / `#12`, and the word for it. Null when there is none yet. */
function mrOf(r) {
  const url = r.mr?.url ?? ''
  const n = r.mr?.iid ?? r.mr?.adopted?.iid ?? r.reviewOf?.iid ?? /\/(?:merge_requests|pull)\/(\d+)/.exec(url)?.[1]
  if (!n) return null
  const github = (r.mr?.forge ?? r.reviewOf?.forge) === 'github' || /\/pull\/\d+/.test(url)
  return { word: github ? 'PR' : 'MR', ref: `${github ? '#' : '!'}${n}` }
}

/**
 * `yes` only when the hook would let it through (isNamedYes) and isApproval reads the whole message as a yes with the id out (a
 * ticket key such as `NO-1` would not), else the "show me" message, which the hook never lets through.
 */
const yesOr = (r, yes, showMe) => (isNamedYes(yes, r.id) && isApproval(yes.replace(new RegExp(`(?<![\\w-])${r.id}(?![\\w-])`, 'g'), '')) ? yes : showMe)

/** The review draft a yes would post: readable, and the one this run recorded (a file that changed since is not). Else null. */
function draftOf(r, readers) {
  const d = read(readers.draft, r.id)
  return typeof d?.markdown === 'string' && d.markdown && d.sha256 === r.review?.sha256 ? d : null
}

/** The thread ids a partial post chose with `--only`, when that left others out: `review-post` then refuses the whole draft. */
function postedSubset(r, d) {
  return Object.keys(r.posted ?? {}).length && r.postSelection?.length < d.rendered?.threads?.length ? r.postSelection : null
}

/** A decision read before the run changed is refused with this: on the page's request, and again by the command that claims the run. */
export const CHANGED = 'This changed since you read it, so nothing was done. Read it again.'

/**
 * The one decision the page offers for a run: `{ action: 'approve'|'answer'|'ship'|'resume'|'post', run, sha, note? }`, or null.
 * `gone`: its engine died (queue.js engineGone). `sha` names exactly what the user read: the spec's sha256, the question list, the
 * preview's id, the draft's sha256, or for a resume the approved spec and this stop. `note`: a resume that needs the user's words.
 * Ship needs what `ardhan ship` needs: a prepared preview, a reviewer or none by choice, no local path in the proof.
 */
export function decisionOf(r, gone = false, readers = {}) {
  if (!r || waitsOnMainChat(r) || isQueued(r)) return null
  const decision = (action, sha) => ({ action, run: r.id, sha })
  if (r.kind === 'review') {
    const d = r.stage === 'ready' && (r.reviewPreparedAt || r.reviewShownAt) ? draftOf(r, readers) : null
    return d && !postedSubset(r, d) ? decision('post', d.sha256) : null
  }
  if (r.kind) return null
  // a branch that diverged needs more than a click
  const canGoOn = gone || (r.stage === 'paused' && r.paused?.reason !== 'remote_diverged') || r.stage === 'blocked'
  if (canGoOn) {
    if (!r.approval || r.approval.sha256 !== r.spec?.sha256) return null
    const stop = [r.spec.sha256, r.stage, r.stageAt, r.paused?.reason, r.paused?.at, r.blocked?.reason, r.blocked?.detail]
    return { ...decision('resume', sha256(JSON.stringify(stop))), ...(r.stage === 'blocked' && r.blocked?.reason === 'needs_info' && { note: true }) }
  }
  if (r.stage === 'approve') {
    if (!r.questions?.length) return r.spec?.sha256 ? decision('approve', r.spec.sha256) : null
    return asking(r) && r.questionsShownAt ? decision('answer', sha256(JSON.stringify(r.questions))) : null
  }
  const p = r.shipPreview
  return ['ready', 'ship'].includes(r.stage) && r.shipPreparedAt && p?.id && (p.reviewer || p.noReviewer) && !proofWarning(p, 'mr-section.md') ? decision('ship', p.id) : null
}

/** What the user says to Ardhan about a waiting run, and what it does: `{ kind: answer|yes, ask, questions, message, does }`. */
function waitOf(r, { name, mr, you, panel }) {
  const at = `${name} (${r.id}${mr ? `, ${mr.word} ${mr.ref}` : ''})`
  const base = { questions: [] }
  if (asking(r)) {
    const questions = r.questions.map(String)
    return { ...base, kind: 'answer', ask: `Answer ${questions.length} question${questions.length === 1 ? '' : 's'}`, questions, does: 'Your words go to the planner as decisions. It plans this run again and may ask again.',
      message: `Ardhan, my answers for ${name} (${r.id}):\n${questions.map((_, i) => `${i + 1}. `).join('\n')}` }
  }
  if (waitsOnMainChat(r)) return { ...base, kind: 'yes', ask: why(r), does: you.replace(/^You: /, ''), message: `Ardhan, ${r.mainChat.movedTo ? 'resume with a note to check the new commits of' : `${[testerCounts(r)['not-run'] && 'run the not-run real-test cases', testerCounts(r).fail && 'fix the failed ones'].filter(Boolean).join(', then ')} of`} ${at}.` }
  if (r.stage === 'approve') return { ...base, kind: 'yes', ask: 'Approve the spec', does: 'Shows the spec to read; approving it starts the run.', message: `Ardhan, show me the spec of ${at}.` }
  if (r.stage === 'blocked') {
    const d = decisionOf(r)
    // a question is shown whole: the note answers it
    return { ...base, kind: 'answer', ask: `Blocked: ${BLOCKED[r.blocked?.reason] ?? r.blocked?.reason ?? 'unknown'}`, detail: blockedText({ detail: r.blocked?.detail }, worktrees(r), r.blocked?.reason === 'needs_info' ? Infinity : undefined),
      does: !d ? 'Tell Ardhan in the chat what to do.' : d.note ? 'Resume goes on from the last saved step with your note as the answer.' : 'Resume tries again from the last saved step, with your note when you add one.', message: `Ardhan, my decision for ${name} (${r.id}):\n` }
  }
  if (r.stage === 'paused') return { ...base, kind: 'yes', ask: why(r), does: you.replace(/^You: /, ''), message: `Ardhan, resume ${at}.` }
  if (r.kind === 'resolve') return { ...base, kind: 'yes', ask: 'Push the merge?', does: 'Shows the merge; a yes after it pushes it to the MR branch.', message: `Ardhan, show me the merge of ${at}.` }
  if (r.kind === 'review') {
    const of = mr?.ref ?? 'the MR'
    const showMe = `Ardhan, show me the review draft of ${of} (${r.id}).`
    const only = panel.draft?.only?.join(',') // a partial post of some findings: the chat posts the rest of that choice
    // a yes needs a draft the board could read, that is the one the run recorded, and that the engine prepared
    return { ...base, kind: 'yes', ask: `Post the review of ${of}?`, message: panel.draft?.prepared ? yesOr(r, `Ardhan, yes post the review of ${of} (${r.id})${only ? `, only ${only}` : ''}.`, showMe) : showMe,
      does: only ? `Part of this review is on the MR already, posted with --only ${only}. A yes in the chat posts the rest of those findings; there is no button for it.` : 'Posts one resolvable thread per finding on the MR. The verdict and summary stay in the local draft.' }
  }
  const p = r.shipPreview
  const v = panel.preview
  // a yes needs the preview made by the engine, somebody to review, and a proof ship accepts (no local path in it: ship refuses it)
  const ready = v?.prepared && (v.reviewer || v.noReviewer) && !v.localPathWarning
  return { ...base, kind: 'yes', ask: `Mark ${mr ? `${mr.word} ${mr.ref}` : 'the MR'} ready?`, does: `Writes the full description, ${p?.reviewer ? `adds ${p.reviewer} as reviewer` : 'adds no reviewer'}, marks the MR ready and moves the ticket to review. Never merges.`,
    message: ready ? yesOr(r, `Ardhan, yes ship ${at}.`, `Ardhan, show me the preview of ${at}.`) : `Ardhan, show me the preview of ${at}.` }
}

/**
 * The acceptance criteria of an implementation run, from plan time: `todo` before a code review has answered; then `met` or
 * `open` from the latest round whose run-level review was committed (`history[].review` is the reviewer's summary, written with
 * the round's items once the reviewer, the cross-check and the tester are all in), with that round; at ready, ship and done
 * from `status`. A round not committed yet ticks live, step by step (`liveMarks`). Only the text and the reviewer's reason leave, cut; review and
 * resolve runs have none.
 */
function criteriaOf(r) {
  if (r.kind || !Array.isArray(r.criteria)) return []
  const settled = r.stage === 'ready' || r.stage === 'ship' || r.stage === 'done'
  const verdict = settled ? null : (r.history ?? []).findLast((h) => typeof h?.review === 'string' && Number.isInteger(h.round))
  const open = verdict && new Set((verdict.items ?? []).map(String).filter((i) => i.startsWith('ac:') || i.startsWith('test:')).map((i) => i.split(':')[1]))
  const live = settled ? null : liveMarks(r, verdict?.round ?? 0)
  return r.criteria.filter((c) => c && typeof c === 'object').map((c) => {
    const base = { id: String(c.id), text: quote(c.text, [], 600) + (c.text?.length === 300 ? '…' : '') } // the record keeps 300 characters
    if (c.evidence) base.evidence = quote(c.evidence, worktrees(r), 400) // the reviewer's reason
    if (settled) return { ...base, state: c.status === 'done' ? 'met' : c.status === 'failed' ? 'open' : 'todo' }
    if (live?.open.has(base.id)) return { ...base, state: 'open', round: live.round }
    if (live?.met.has(base.id)) return { ...base, state: 'met', round: live.round }
    if (!verdict) return { ...base, state: 'todo' }
    return { ...base, state: open.has(base.id) ? 'open' : 'met', round: verdict.round }
  })
}

/**
 * The answers of the newest round after `after` that are in before its verdict is committed: the run's code reviewer ticks a
 * criterion met or open; a cross-check's unmet criterion and a failed real-test case only make one open. A criterion no answer
 * named yet keeps its earlier state. Team task steps never count.
 */
function liveMarks(r, after) {
  const done = (r.steps ?? []).filter((s) => !s.task && s.state === 'done' && (s.ac || s.fails))
  const round = Math.max(0, ...done.map((s) => s.round ?? 1))
  if (round <= after) return null
  const met = new Set()
  const open = new Set()
  for (const s of done.filter((x) => (x.round ?? 1) === round)) {
    for (const c of Array.isArray(s.ac) ? s.ac : []) if (!c.met) open.add(String(c.id)); else if (s.key === 'review') met.add(String(c.id))
    for (const id of Array.isArray(s.fails) ? s.fails : []) open.add(String(id))
  }
  return { round, met, open }
}

/** Repairs so far, counted as statusView counts them (the run's and its tasks'). */
const repairsOf = (r) => [r, ...(r.tasks ?? [])].reduce((n, u) => n + Math.max((u.history ?? []).length - 1, (u.round ?? 1) - 1, 0), 0)

/** Run a caller's reader; one that fails costs its panel, never the board. */
const read = (fn, ...args) => { try { return fn?.(...args) ?? undefined } catch { return undefined } }

/** `/uploads/…` path of each proof image → `/proof/<run>/<rel>`, for the files that exist. */
function imagesOf(id, readers) {
  const out = {}
  for (const [rel, up] of Object.entries(read(readers.uploads, id) ?? {})) {
    if (typeof up !== 'string' || !up.startsWith('/uploads/') || rel.startsWith('/') || rel.split(/[\\/]/).includes('..')) continue
    if (read(readers.exists, id, rel) === true) out[up] = `/proof/${id}/${rel.split('/').map(encodeURIComponent).join('/')}`
  }
  return out
}

/**
 * What proves a run's work: the real-test cases of its proof manifest with their screenshots and videos, and the newest result of each
 * check. `head` is the commit the tests ran on; `final` says the run ended on that same commit. Null when there is nothing yet.
 */
function proofOf(r, readers) {
  if (r.kind) return null
  const roots = worktrees(r)
  const flows = read(readers.manifest, r.id)?.flows
  const cases = (Array.isArray(flows) ? flows : []).flatMap((f) => (Array.isArray(f?.cases) ? f.cases : [])).filter((c) => c && typeof c === 'object').slice(0, MAX_CASES).map((c) => ({
    criterion: String(c.criterion ?? '').split('#')[0], status: ['pass', 'fail'].includes(c.status) ? c.status : 'not-run',
    ...Object.fromEntries(['surface', 'input', 'expected', 'actual', 'reason'].filter((k) => c[k]).map((k) => [k, quote(c[k], roots, 700)])),
    media: (Array.isArray(c.media) ? c.media : []).filter((m) => typeof m?.path === 'string' && MEDIA.test(m.path) && read(readers.exists, r.id, m.path) === true)
      .map((m) => ({ url: `/proof/${r.id}/${m.path.split('/').map(encodeURIComponent).join('/')}`, caption: quote(m.caption, roots, 200), video: !IMAGE.test(m.path) })),
  }))
  const checks = Object.entries(r.checks && typeof r.checks === 'object' ? r.checks : {}).map(([name, c]) => ({ name, state: { PASS: 'pass', FAIL: 'fail', ERROR: 'fail' }[c?.status] ?? 'skipped', ms: c?.ms ?? null }))
  if (!cases.length && !checks.length) return null
  const head = cases.length ? r.proofCounts?.head ?? r.tester?.head ?? null : null
  return { cases, checks, head: head && String(head).slice(0, 7), final: Boolean(head) && head === r.ready?.head, page: cases.length && read(readers.exists, r.id, 'index.html') === true ? `/proof/${r.id}/index.html` : null }
}

/** The panel data of a waiting run: the spec to approve, the ship preview, or the review draft. */
function panelOf(r, readers) {
  if (decisionOf(r)?.action === 'approve') return { spec: r.spec.text }
  if (r.stage !== 'ready' && r.stage !== 'ship') return {}
  const images = imagesOf(r.id, readers)
  const withImages = Object.keys(images).length ? { images } : {}
  if (r.kind === 'review') {
    const d = draftOf(r, readers)
    const only = d && postedSubset(r, d)
    return d ? { draft: { markdown: d.markdown, verdict: r.review?.verdict, counts: r.review?.counts, prepared: Boolean(r.reviewPreparedAt), ...(only && { only }) }, ...withImages } : {}
  }
  const p = r.shipPreview
  if (r.kind || !p) return {}
  const counts = r.tester || r.proofCounts ? testerCounts(r) : null
  return {
    preview: {
      title: p.title, body: p.body, commits: p.commits, stat: p.stat, reviewer: p.reviewer ?? null, noReviewer: Boolean(p.noReviewer), mr: p.mrUrl ?? null,
      proofCounts: counts, proofPage: read(readers.exists, r.id, 'index.html') === true ? `/proof/${r.id}/index.html` : null, prepared: Boolean(r.shipPreparedAt),
      localPathWarning: proofWarning(p, 'mr-section.md') || null, noReviewerWarning: p.reviewer || p.noReviewer ? null : reviewerLine(p),
    },
    ...withImages,
  }
}

const MAX_FILES = 300
const MAX_CASES = 100
const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i
const MEDIA = /\.(?:png|jpe?g|gif|webp|webm|mp4)$/i // what the page can show

// `Work <n>`: n is the trailing number of a slug id (A-agent-ardhan-47, or A-proj-112-4 → 112); a dated id (A-20261118-1505-4870) has none
const workName = (id) => { const n = /^A-(?!\d)[\w-]*?-(\d+)(?:-\d+)?$/.exec(id)?.[1]; return n ? `Work ${n}` : 'Work' }

function runEntry(r, { lines, runs, readers, now, baseline }) {
  // one read of a waiting draft: the panel and the decision speak of the same text
  const draft = r.kind === 'review' && (r.stage === 'ready' || r.stage === 'ship') ? read(readers.draft, r.id) : undefined
  const once = { ...readers, draft: () => draft }
  const panel = panelOf(r, once)
  const name = r.kind === 'audit' ? 'Audit' : r.ticket?.ref || KEY.exec(runTitle(r))?.[0] || workName(r.id)
  const mr = mrOf(r)
  const you = lines.at(-1)
  const waiting = needsYou(r)
  // its engine died without ending the run (a crash, a restart): its steps and agents still read "running", but nobody works on it
  const stopped = !waiting && r.stage !== 'done' && Boolean(r.executor?.pid) && !r.executor.endedAt && read(readers.alive, r.executor.pid) === false
  const usage = usageEntry(r, now, baseline)
  const decision = waiting || stopped ? decisionOf(r, stopped, once) : null
  const guide = new Map((Array.isArray(r.reviewGuide) ? r.reviewGuide : []).map((g) => [g?.file, quote(g?.check, worktrees(r))])) // what the reviewer says to look at
  // the engine's rule: an earlier finished review (it saved a draft) of the same MR, whichever clone it ran from (mrKey: host, project, number)
  const key = r.kind === 'review' ? mrKey(r.mr?.url) : null
  const older = Boolean(key) && runs.some((o) => o.id !== r.id && o.kind === 'review' && o.review?.sha256 && o.createdAt < r.createdAt && mrKey(o.mr?.url) === key)
  return {
    ...(r.stage === 'done' ? recentEntry(r) : entry(r)),
    column: columnOf(r),
    name,
    project: titleCase(basename(r.repo ?? '')),
    ref: mr?.ref ?? null,
    followUp: Boolean(r.continues) || older,
    repairs: repairsOf(r),
    live: stopped ? 'Stopped: its engine is gone' : lines[0].replace(/^▶ NOW\s+/, ''),
    you,
    ...(waiting && { at: r.ready?.at ?? r.paused?.at ?? r.stageAt ?? r.updatedAt, why: why(r), wait: { ...waitOf(r, { name, mr, you, panel }), ...(decision && { decision }) } }),
    ...(stopped && { at: r.updatedAt, wait: { kind: 'yes', ask: 'Stopped: its engine is gone', questions: [], does: 'Continues the run from its last saved step.', message: `Ardhan, resume ${name} (${r.id}${mr ? `, ${mr.word} ${mr.ref}` : ''}).`, ...(decision && { decision }) } }),
    can: r.stage === 'done' ? [] : [...(!r.kind && !waiting && !stopped && r.executor?.pid && !r.executor.endedAt ? ['pause'] : []), 'cancel'], // what the page can stop
    timeline: timelineOf(r, { stopped }),
    proof: proofOf(r, readers),
    criteria: criteriaOf(r),
    files: Object.entries(r.files && typeof r.files === 'object' ? r.files : {}).slice(0, MAX_FILES).map(([path, f]) => ({ path, lines: f?.lines ?? null, ...(guide.get(path) && { check: guide.get(path) }) })),
    tasks: (r.tasks ?? []).map((t) => ({ id: t.id, state: t.state ?? 'pending', title: String(t.title ?? '').slice(0, 100) })),
    usage: stopped && usage ? { ...usage, rate: null } : usage,
    now: waiting || stopped || r.stage === 'done' ? [] : nowRows(r, now),
    ...panel,
  }
}

/**
 * `limit` caps each list (default 5: at most five things at once). Runs are newest first within each group; recent
 * runs by when they finished, not when they started. `runs` is the flow board's list: every unfinished run and the
 * 10 newest done ones, each in one column. `readers` ({ draft(id) → { markdown }, uploads(id) → { <proof file>: '/uploads/…' },
 * exists(id, <proof file>) → boolean, manifest(id) → the proof manifest, quota() → { <provider>: { windows, at } }, alive(pid) → boolean }) are the caller's reads from disk: with none, nothing
 * is read, a review run has no draft, the plans have no quota windows and a dead engine is not noticed.
 * @returns {{ at: number, needsYou: object[], running: object[], recent: object[], runs: object[], plans: object[] }}
 */
export function board(store, { now = Date.now(), limit = 5, readers = {} } = {}) {
  const all = store.list(Infinity) // every record: a run still waiting must not fall behind newer finished ones
  const lines = new Map()
  const view = (r) => { if (!lines.has(r.id)) lines.set(r.id, statusView(safeRun(r), { now, history: all })); return lines.get(r.id) }
  const out = { at: now, needsYou: [], running: [], recent: [], runs: [], plans: [] }
  for (const r of all) {
    if (FINISHED.includes(r.stage)) out.recent.push(recentEntry(r))
    else if (needsYou(r)) out.needsYou.push(needsYouEntry(r, view(r)))
    else out.running.push(runningEntry(r, view(r)))
  }
  for (const k of ['needsYou', 'running']) out[k].sort((a, b) => b.startedAt - a.startedAt)
  out.recent.sort((a, b) => b.updatedAt - a.updatedAt)
  for (const k of ['needsYou', 'running', 'recent']) out[k] = out[k].slice(0, limit)

  const live = all.filter((r) => !FINISHED.includes(r.stage)).sort((a, b) => (b.execStartedAt ?? b.createdAt) - (a.execStartedAt ?? a.createdAt))
  const done = all.filter((r) => r.stage === 'done').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10)
  const baseline = baselineOf(all, now)
  out.runs = [...live, ...done].map((r) => runEntry(r, { lines: view(r), runs: all, readers, now, baseline }))
  out.plans = plansOf(all, now, read(readers.quota))
  return out
}
