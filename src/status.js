// `ardhan status`: the view of one run for a reader who must be able to act on it at a glance. Plain lines, no colour
// codes, in a fixed order: what runs now, where the run stands, the last steps, the team, the repairs, the notes from
// the review, and the one thing the human has to do. Pure: the caller passes the clock and the finished runs.
import { upcomingSteps, divergedAdvice } from './store.js'
import { auditHeadline, auditLines, AUDIT_NEXT, AUDIT_RESTART } from './audit.js'
import { RUN_DEFAULTS } from './engine.js'
import { activityOfAgent, clockDay, dur, shortModel, stepAgent, stepCount, mainChatSteps, testerCounts, testerProofPage, waitsOnMainChat } from './follow.js'
import { localMediaPaths, minorKey, openMinors } from './forge.js'
import { headline, restartHint } from './review.js'
import { tokenSummary } from './usage.js'
import { isQueued } from './queue.js'

const MAX_STEPS = 7
const MAX_NOTES = 5
const RUNNING_STAGES = ['plan', 'implement', 'checks', 'review', 'repair']
const STAGE_LABEL = { plan: 'Planning', implement: 'Implementing', checks: 'Running checks', review: 'Reviewing', repair: 'Repairing' }
const MARK = { done: '✔', running: '▶', skipped: '·' } // anything else is a failure: ✖
const clock = (t) => new Date(t).toTimeString().slice(0, 5)
const ago = (s, now) => dur(Math.max(0, ((s.endedAt ?? now) - (s.startedAt ?? now))))
const modelOf = (a) => (a ? `${shortModel(a.model)} · ${a.effort ?? 'default'}` : '')
// Step kind for the time estimate. A repair round adds a repair (or debugger) step that takes about as long as the
// implement step, and the cross-check runs next to the review; finished runs keep no round-2 data of their own.
// shortcut: repair = implement median; upgrade when finished runs with repairs are common.
const KIND = { repair: 'implement', debugger: 'implement', 'cross-check': 'review', 'review-security': 'review', 'review-ui': 'review', 'review-ux': 'review', tester: 'review' }
const kindOf = (s) => (s.key.startsWith('check:') ? 'checks' : (KIND[s.key] ?? s.key))

/** Median of a list of numbers; undefined for none. */
function median(xs) {
  if (!xs.length) return undefined
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

/** How long a finished run spent on one step kind in its first round (check steps add up to `checks`). */
const kindMs = (r, kind) => (r.steps ?? []).filter((s) => !s.task && (s.round ?? 1) === 1 && !KIND[s.key] && kindOf(s) === kind && s.endedAt && s.startedAt)
  .reduce((n, s) => n + (s.endedAt - s.startedAt), 0)

/**
 * `~a–bm left` from the median time each remaining step kind took in finished runs; null when a remaining kind has no
 * data. shortcut: the range is the median ×0.7 to ×1.5, not a measured spread; upgrade when there are many runs.
 */
function timeLeft(run, now, history) {
  if (run.kind === 'review' || run.kind === 'audit') return null // the medians are of implement runs
  const done = history.filter((h) => h.id !== run.id && ['ready', 'done'].includes(h.stage))
  const med = (kind) => median(done.map((h) => kindMs(h, kind)).filter((n) => n > 0))
  const ahead = upcomingSteps(run).map((s) => s.key).filter((k) => k !== 'ready')
  let total = 0
  for (const k of ahead) {
    const m = med(k)
    if (m === undefined) return null
    total += m
  }
  // the step running now, checks included (they are several steps; the time counts from the first of this round)
  const steps = run.steps ?? []
  const cur = [...steps].reverse().find((s) => s.state === 'running' && !s.task)
  const kind = cur ? kindOf(cur) : run.stage === 'checks' ? 'checks' : run.stage === 'repair' ? 'implement' : undefined
  if (kind) {
    const m = med(kind)
    if (m === undefined) return null
    const round = cur?.round ?? run.round ?? 1
    const from = kind === 'checks'
      ? Math.min(...steps.filter((s) => !s.task && kindOf(s) === 'checks' && (s.round ?? 1) === round && s.startedAt).map((s) => s.startedAt), run.stageAt ?? now)
      : (cur?.startedAt ?? run.stageAt ?? now)
    total += Math.max(0, m - (now - from))
  }
  if (!total) return null
  return `~${Math.floor((total * 0.7) / 60_000)}–${Math.max(1, Math.ceil((total * 1.5) / 60_000))}m left`
}

/** The agent a running task works with, and what it does. */
const taskAgent = (run, t) => (run.agents ?? []).findLast((a) => a.id === t.agents?.at(-1))

function taskLine(run, t, long) {
  const a = taskAgent(run, t)
  const at = t.state === 'running' ? [t.stage && `${t.stage}${t.round ? ` ${t.round}` : ''}`] : t.state === 'blocked' ? [t.blocked?.reason] : []
  if (long && t.state === 'running') at.push(a && modelOf(a), activityOfAgent(a))
  const rest = at.filter(Boolean)
  return long ? [`${t.id} ${t.state ?? 'pending'}`, ...rest].join(' · ') : `${t.id} ${t.state ?? 'pending'}${rest.length ? ` (${rest[0]})` : ''}`
}

/** The open MINOR review findings of the run and of its tasks (`openMinors`), once each. */
function minorNotes(run) {
  const seen = new Set()
  const out = []
  for (const unit of [run, ...(run.tasks ?? [])]) {
    for (const f of openMinors(unit)) {
      const key = minorKey(f)
      if (!seen.has(key)) { seen.add(key); out.push(`- ${f.title}${f.file ? ` (${f.file})` : ''}`) }
    }
  }
  return out.slice(0, MAX_NOTES)
}

/**
 * What the engine prepared for the user's one yes (the preview of a waiting implementation run, the draft of a finished review):
 * the head, the preview id or the draft sha, and the exact command that follows the yes. null when nothing is prepared.
 */
function preparedLine(run) {
  const p = run.shipPreview
  if (run.kind === 'review') {
    if (run.stage !== 'ready' || !run.reviewPreparedAt || !run.review?.sha256) return null
    return `Prepared: head ${String(run.review.headSha ?? '').slice(0, 12)} · draft ${run.review.sha256.slice(0, 12)} → ardhan review-post ${run.id} --sha ${run.review.sha256.slice(0, 12)}`
  }
  if (!['ready', 'ship'].includes(run.stage) || !run.shipPreparedAt || !p?.id) return null
  const what = `head ${p.head.slice(0, 12)} · preview ${p.id.slice(0, 12)}`
  // ship refuses with no reviewer (and none by choice): the command would only fail
  if (!p.reviewer && !p.noReviewer) return `Prepared: ${what}, but no reviewer: ardhan ship-preview ${run.id} --reviewer <login> or --no-reviewer first`
  // ship also refuses while the proof names a file on this machine: the command would only fail
  if (localMediaPaths(p.proof).length) return `Prepared: ${what}, but the proof still has local paths: put the uploaded URLs in mr-section.md, then ardhan ship-preview ${run.id}`
  return `Prepared: ${what} → ardhan ship ${run.id} --head ${p.head.slice(0, 12)} --preview ${p.id.slice(0, 12)}`
}

function youLine(run, now) {
  if (waitsOnMainChat(run)) {
    return `You: ${mainChatSteps(run)}`
  }
  if (run.kind === 'audit') {
    if (run.stage === 'done') return `You: ${AUDIT_NEXT}`
    if (run.stage === 'blocked') return `You: fix that cause first, then ${AUDIT_RESTART}`
    if (run.stage === 'cancelled') return `You: ${AUDIT_RESTART}`
  }
  if (run.kind === 'review' && run.stage === 'ready') return `You: read the draft (ardhan review-preview ${run.id}), then say yes to post it`
  if (run.kind === 'resolve' && run.stage === 'ready') return `You: read the merge (ardhan resolve-preview ${run.id}), then say yes to push it or fix it`
  if (run.kind === 'resolve' && (run.stage === 'blocked' || run.stage === 'cancelled')) return 'You: decide, then run ardhan resolve again'
  if (isQueued(run)) return `You: nothing, it ${run.stage === 'approve' ? 'starts' : 'goes on'} by itself${run.queue.error ? ` (last try: ${run.queue.error})` : ''}`
  if (run.stage === 'approve' && run.questions?.length && !run.approval) return `You: answer the ${run.questions.length} questions`
  if (run.stage === 'approve') return 'You: approve the spec'
  if (run.stage === 'ready' || run.stage === 'ship') return 'You: approve marking the MR ready'
  if (run.stage === 'cancelled' && run.blocked?.reason === 'plan_failed') return 'You: start it again (it has no plan to resume)'
  if (run.stage === 'blocked' || run.stage === 'cancelled') return run.kind === 'review' ? `You: ${restartHint(run)}` : 'You: decide on the block'
  if (run.stage === 'paused' && run.paused?.reason === 'remote_diverged') return `You: ${divergedAdvice(run)}`
  if (run.stage === 'paused' && ['user', 'interrupted'].includes(run.paused?.reason)) return 'You: resume it when you want it to go on'
  if (run.stage === 'paused') return `You: resume after ${run.paused?.resetAt ? clockDay(run.paused.resetAt, now) : 'the usage limit resets'}`
  return 'You: nothing'
}

function nowLine(run, now) {
  const steps = run.steps ?? []
  if (waitsOnMainChat(run)) return '⏳ WAITING ON MAIN CHAT'
  if (run.stage === 'ready') return run.kind === 'review' && run.review ? `✅ REVIEW READY · ${headline(run.review)}` : run.kind === 'resolve' ? '⚠ MERGED, NOT PUSHED · checks fail after the merge' : '✅ READY'
  if (run.stage === 'done') return run.kind === 'audit' ? `✅ AUDIT DONE · ${auditHeadline(run.audit)}` : '✅ DONE'
  if (run.stage === 'blocked') return `⛔ BLOCKED (${run.blocked?.reason ?? 'unknown'})`
  if (run.stage === 'cancelled') return `⛔ BLOCKED (${run.blocked?.reason ?? 'stopped by you'})`
  if (isQueued(run)) return `▶ NOW  Queued${run.stage === 'approve' ? '' : run.paused.resetAt ? `, goes on after ${clockDay(run.paused.resetAt, now)}` : ', goes on after a pause'}`
  if (run.stage === 'paused') return '⏸ PAUSED'
  if (run.stage === 'approve') return run.questions?.length && !run.approval ? '▶ NOW  Waiting for your answers to the open questions' : '▶ NOW  Spec ready, waiting for your yes'
  if (run.stage === 'ship') return '▶ NOW  Ship preview ready, waiting for your yes to mark the MR ready'
  const s = steps.findLast((x) => x.state === 'running')
  const a = s ? stepAgent(run, s) : (run.agents ?? []).findLast((x) => x.status === 'running')
  const label = s ? `${s.task ? `${s.task} ` : ''}${s.label}` : run.kind === 'audit' ? 'Auditing' : (STAGE_LABEL[run.stage] ?? run.stage)
  const since = s?.startedAt ?? run.stageAt
  const doing = activityOfAgent(a) ?? (s?.key.startsWith('check:') ? 'running' : undefined)
  return `▶ NOW  ${[label, a && shortModel(a.model), a && (a.effort ?? 'default'), since && dur(now - since), doing].filter(Boolean).join(' · ')}`
}

const TITLE_MAX = 70
/**
 * What a run is about, in one line: the spec's title, else (no spec yet) the goal's first line. A self-fix goal (self.js selfGoal) opens
 * with the same fixed sentence every time, so its title is the issue under it.
 */
export function runTitle(run) {
  if (run.spec?.title != null) return run.spec.title
  const lines = run.goal.split('\n')
  const text = (run.self && lines[2]) || lines[0]
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text
}

/**
 * The status of a run as plain lines. `now`: clock (ms). `history`: the runs in the store (the finished ones give the
 * time left; this run and unfinished ones are ignored).
 * @returns {string[]}
 */
export function statusView(run, { now = Date.now(), history = [] } = {}) {
  const steps = run.steps ?? []
  const lines = [nowLine(run, now)]

  // where the run stands
  const { total } = stepCount(run)
  const running = steps.findLastIndex((s) => s.state === 'running')
  const n = running >= 0 ? running + 1 : steps.length
  const units = [run, ...(run.tasks ?? [])] // a task repairs like the run does
  const repairsOf = (u) => Math.max((u.history ?? []).length - 1, (u.round ?? 1) - 1, 0)
  const repairs = units.reduce((n, u) => n + repairsOf(u), 0)
  const worst = units.reduce((w, u) => (repairsOf(u) > repairsOf(w) ? u : w), run)
  const active = RUNNING_STAGES.includes(run.stage) && !waitsOnMainChat(run)
  const spent = run.execStartedAt ? dur((active ? now : (run.ready?.at ?? run.updatedAt ?? now)) - run.execStartedAt) : 'not started'
  const left = active ? (timeLeft(run, now, history) ?? 'time left unknown') : null
  lines.push([run.id, runTitle(run), `step ${n} of ${Math.max(total, n)}${repairs ? ` (+${repairs} repair)` : ''}`, spent, left].filter(Boolean).join(' · '))

  // the last steps: the older ones fold into one line
  const shown = steps.slice(-MAX_STEPS)
  if (steps.length > shown.length) lines.push(`… ${steps.length - shown.length} earlier steps done`)
  shown.forEach((s, i) => {
    const a = stepAgent(run, s)
    const nr = steps.length - shown.length + i + 1
    lines.push([`${MARK[s.state] ?? '✖'} ${nr} ${s.task ? `${s.task} ` : ''}${s.label}`, modelOf(a), s.startedAt ? ago(s, now) : ''].filter(Boolean).join('  '))
  })

  // the team
  const tasks = run.tasks ?? []
  if (tasks.length > 3) for (const t of tasks) lines.push(taskLine(run, t, true))
  else if (tasks.length) lines.push(`Team: ${tasks.map((t) => taskLine(run, t, false)).join(' · ')}`)

  const tk = tokenSummary(run.usage)
  lines.push(`tokens: ${tk.new} new (out ${tk.output}), ${tk.cached} cached`)

  // repairs, and the notes of a finished run
  if (repairs) lines.push(`Repairs ${repairsOf(worst)} of ${RUN_DEFAULTS.maxRounds} · next: ${typeof worst.ladder?.rung === 'string' ? worst.ladder.rung : 'repair'}`) // shortcut: a project's own maxRounds is not read
  if (run.stage === 'ready' || run.stage === 'done' || waitsOnMainChat(run)) {
    if ((run.stage === 'ready' || waitsOnMainChat(run)) && run.tester) {
      const c = testerCounts(run)
      lines.push(`Real test proof: ${testerProofPage(run)} · ${c.pass} pass, ${c.fail} fail, ${c['not-run']} not run`)
    }
    const notes = minorNotes(run)
    if (notes.length) lines.push('Notes from the review', ...notes)
  }
  if (run.mr?.url) lines.push(`MR: ${run.mr.url}`)
  if (run.kind === 'audit' && run.stage === 'done') lines.push(...auditLines(run.audit))
  else if (run.kind === 'audit') {
    if (run.stage === 'blocked') lines.push(`Cause: ${String(run.blocked?.detail ?? '').slice(0, 300)}`)
    if (run.audit?.report) lines.push(`Report: ${run.audit.report}`)
  }
  const prepared = preparedLine(run)
  if (prepared) lines.push(prepared)
  lines.push(youLine(run, now))
  return lines
}
