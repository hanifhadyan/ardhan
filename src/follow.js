// `ardhan follow`: one short line per thing that happens in a run, for a chat that watches a background run (Hermes
// heartbeat, Claude Code Monitor). Pure diffing of two run records; the loop in bin/ardhan.mjs reads the store.
import { upcomingSteps, divergedAdvice, pauseText } from './store.js'
import { auditHeadline, auditLines, AUDIT_NEXT, AUDIT_RESTART } from './audit.js'
import { join } from 'node:path'
import { proofDir } from './proof-report.js'
import { headline, loadReview, restartHint, reviewPreviewText } from './review.js'
import { resolvePreviewText } from './resolve.js'
import { tokenSummary } from './usage.js'
import { alive } from './proc.js'

const END = new Set(['ready', 'blocked', 'paused', 'cancelled', 'done'])
const endsHere = (run) => END.has(run?.stage) || waitsOnMainChat(run)
/** A READY stamped before this execution began: a resume starts a new execution (a fresh `execStartedAt`) with the old block still in the record. */
const readyBeforeExec = (run) => run?.stage === 'ready' && run.ready?.at < run.execStartedAt
/**
 * A READY the run has left: an old READY (see above) whose resume executor can still move the stage (pid alive, no `endedAt`).
 * Once that executor crashed or ended, the old READY is the end again. A fresh READY never looks up the pid.
 */
const staleReady = (run, isAlive = alive) => readyBeforeExec(run) && Boolean(run.executor && !run.executor.endedAt && isAlive(run.executor.pid))
const clock = (t = Date.now()) => new Date(t).toTimeString().slice(0, 5)
/** A coming time, with its day when that is not today (a weekly limit): `18:00`, `Sun Dec 27 18:00`. */
export const clockDay = (t, now = Date.now()) => {
  const day = new Date(t).toDateString()
  return `${day === new Date(now).toDateString() ? '' : `${day.slice(0, 10)} `}${clock(t)}`
}
export const dur = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s` : `${Math.round(ms / 1000)}s`)
/** claude-sonnet-5-5 → Sonnet 5.5; gpt-6.1-sol → GPT-6.1-sol */
export function shortModel(id = '') {
  const m = /^claude-([a-z]+)-(\d+)(?:[-.](\d+))?/.exec(id)
  if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
  return id.replace(/^gpt/, 'GPT')
}

/** The agent that runs (or ran) a step: of the step's role, started at or after the step, of the same task. */
const ROLE_OF = { implement: 'implementer', repair: 'repairer', review: 'reviewer', 'cross-check': 'cross-check', 'review-security': 'security-reviewer', 'review-ui': 'ui-reviewer', 'review-ux': 'ux-reviewer', tester: 'tester', debugger: 'debugger', plan: 'planner', audit: 'auditor' }
function agentFor(run, step) {
  if (step.key.startsWith('check:')) return undefined // a check's name is the project's: `check:audit` is not the auditor's step
  const role = ROLE_OF[step.key]
  return [...(run.agents ?? [])].reverse().find((a) => (!role || a.role === role || (role === 'reviewer' && a.role === 'task-reviewer'))
    && a.startedAt >= (step.startedAt ?? 0) - 2000 && (a.task ?? null) === (step.task ?? null))
}
/** The agent of a step that an agent runs (a check step has none). */
export const stepAgent = (run, step) => (/implement|repair|review|cross|debug|plan|tester|audit/.test(step.key) ? agentFor(run, step) : undefined)
/** Tools whose target is a file path. The board shows the target only for these. */
export const FILE_TOOLS = /^(Read|Edit|Write|MultiEdit|NotebookEdit|read_file|write_file|patch)$/
const SHELL_TOOLS = /^(bash|terminal|shell)$/i
const MAX_TARGET = 60
/** A shell command as its program and subcommand: `cd web && rtk git diff abc -- x | tail` → `git diff`. */
function commandName(command) {
  const parts = command.split(/&&|\|\||[;|]/).map((p) => p.trim().split(/\s+/).filter((w) => w && !/^\w+=/.test(w)))
  const words = parts.find((w) => w.length && w[0] !== 'cd') ?? []
  if (words[0] === 'rtk') words.shift()
  const sub = words.slice(1).find((w) => !/^--[\w-]+$/.test(w)) // `git --no-pager diff` → diff
  return [words[0], /^[a-z][\w:-]*$/.test(sub ?? '') ? sub : ''].join(' ').trim()
}
/** An activity short enough for one chat line: a shell command shrinks to its program, a long target is cut. */
export function shortActivity(text) {
  const [tool, ...rest] = String(text).split(' ')
  const target = rest.join(' ')
  if (SHELL_TOOLS.test(tool) && target) return `${tool} ${commandName(target)}`.trim()
  return target.length > MAX_TARGET ? `${tool} ${target.slice(0, MAX_TARGET - 1)}…` : String(text)
}
/** What a running agent is doing right now (`Edit src/engine.js`), shortened; nothing once it ended. */
export const activityOfAgent = (a) => (a?.status === 'running' && a.activity ? shortActivity(a.activity) : undefined)

/** Planned total: steps so far plus the pipeline steps still ahead (repairs add steps; the total says so). */
export function stepCount(run) {
  const done = (run.steps ?? []).length
  const ahead = waitsOnMainChat(run) ? 0 : upcomingSteps(run).length // a wait on the main chat has no step ahead: READY comes from proof-report
  return { at: done, total: done + ahead }
}

/**
 * The lines to print for the change from `prev` to `run` (prev undefined: the first look). Besides the step lines, one
 * `… <step> · <what the agent does>` line when an agent's live activity changed, at most one per agent per minute.
 * `seen` remembers what was last shown per agent (a module-level map by default: one `follow` process, one run;
 * the caller needs no state). `now`: clock (ms).
 */
const SEEN = new Map()
const ACTIVITY_EVERY = 60_000
/** The main chat that started the run does the real test of a READY (the progress tab runs `follow` too: it shows the same line). */
const REAL_TEST = 'Real test: do it in the main chat that started this run.'
/**
 * The real-test cases of a run by status: `{ pass, fail, 'not-run' }` (zeros when it has none yet). The counts are those of the proof
 * report last rendered for the current head (the engine's, or the main chat's `ardhan proof-report` after it ran the not-run cases);
 * with none for this head, the tester's own per-case state. That state stays the tester's: it decides what runs again.
 */
export function testerCounts(run) {
  const n = { pass: 0, fail: 0, 'not-run': 0 }
  const shown = run.proofCounts
  if (shown && shown.head === (run.ready?.head ?? run.mainChat?.head ?? run.verified?.head)) { for (const k of Object.keys(n)) n[k] = Number(shown[k]) || 0; return n }
  for (const c of Object.values(run.tester?.cases ?? {})) if (c.status in n) n[c.status] += 1
  return n
}
/**
 * A run that finished its rounds with real-test cases the main chat still has to run (or a failed one): it stays at `review` with a
 * `mainChat` marker, never READY, until `ardhan proof-report` brings its head to 0 not-run and 0 fail. Every view asks this one question.
 */
export const waitsOnMainChat = (run) => !run?.kind && run?.stage === 'review' && Boolean(run.mainChat)
/**
 * What the main chat does next for a run that waits on it, in one order: run the not-run cases and record them with `proof-report`, then fix
 * the failed ones and resume with a note. A branch that moved after the proof only resumes. Every view takes its text from here.
 * `page`: the proof page to name beside the not-run cases (the `follow` line).
 */
export function mainChatSteps(run, { page } = {}) {
  const c = testerCounts(run)
  const resume = `ardhan resume ${run.id} --note \"…\"`
  if (run.mainChat?.movedTo) return `the branch moved after the proof: ${resume} checks the new commits`
  const record = `ardhan proof-report ${run.id} --manifest ${testerManifest(run)}`
  const fix = `fix the ${c.fail} failed real-test case(s)${page && !c['not-run'] ? ` (${page})` : ''}`
  const runIt = page ? `run ${c['not-run']} not-run cases (${page})` : `run the ${c['not-run']} not-run cases in the main chat`
  if (c['not-run'] && c.fail) return `${runIt} and record them with ${record}, then ${fix} and resume with ${resume}`
  if (c.fail) return `${fix}, then ${resume}`
  return `${runIt}, then record them with ${record}`
}
/** The proof page the tester's results end up in. */
export const testerProofPage = (run) => join(proofDir(run.id), 'index.html')
/** The manifest `ardhan proof-report` takes: the tester's merged one, where the main chat sets its cases' status. */
export const testerManifest = (run) => join(proofDir(run.id), 'manifest.json')
/** With a tester the main chat verifies its proof: a READY run has no case left to run (the not-run ones were recorded while it waited). */
const realTest = (run) => (run.tester ? `Real test: verify the tester's proof (${testerProofPage(run)}).` : REAL_TEST)
export function followLines(prev, run, { now = Date.now(), seen = SEEN, alive: isAlive } = {}) {
  const out = []
  const t = clock(now)
  const shown = (a) => seen.set(`${run.id}/${a.id}`, { text: activityOfAgent(a), at: now })
  const steps = run.steps ?? []
  const before = prev?.steps ?? []
  const { total } = stepCount(run)
  const extra = (run.history ?? []).length > 1 ? ` (+${run.history.length - 1} repair)` : ''
  if (!prev) out.push(`[${t}] following ${run.id} · ${run.spec?.title ?? run.goal.split('\n')[0].slice(0, 70)} · now: ${run.kind === 'audit' && (run.stage === 'plan' || run.stage === 'review') ? 'audit' : run.stage}`)
  steps.forEach((s, i) => {
    const old = before[i]
    const who = s.task ? `${s.task} ` : ''
    if (!old || (old.key !== s.key)) {
      const a = stepAgent(run, s)
      const model = a ? ` · ${shortModel(a.model)} · ${a.effort ?? 'default'}` : ''
      const doing = activityOfAgent(a) ? ` · ${activityOfAgent(a)}` : ''
      if (s.state === 'running') {
        out.push(`[${t}] ▶ step ${i + 1} of ${Math.max(total, i + 1)}${extra}: ${who}${s.label}${model}${doing}`)
        if (doing) shown(a)
      }
    }
    if (s.state !== 'running' && (!old || old.state === 'running' || old.key !== s.key)) {
      const mark = s.state === 'done' ? '✔' : s.state === 'skipped' ? '·' : '✖'
      out.push(`[${t}] ${mark} ${who}${s.label}${s.endedAt && s.startedAt ? ` ${dur(s.endedAt - s.startedAt)}` : ''}${s.detail ? ` — ${String(s.detail).slice(0, 160)}` : ''}`)
    }
  })
  for (const a of run.agents ?? []) {
    const doing = activityOfAgent(a)
    const last = seen.get(`${run.id}/${a.id}`)
    if (!doing || !a.id || doing === last?.text || (last && now - last.at < ACTIVITY_EVERY)) continue
    const s = steps.findLast((x) => x.state === 'running' && stepAgent(run, x)?.id === a.id)
    out.push(`[${t}] … ${s ? `${s.task ? `${s.task} ` : ''}${s.label}` : a.role} · ${doing}`)
    shown(a)
  }
  for (const task of run.tasks ?? []) {
    const old = prev?.tasks?.find((x) => x.id === task.id)
    if (old && old.state !== task.state) out.push(`[${t}] ${task.id} → ${task.state}${task.blocked ? ` (${task.blocked.reason ?? task.blocked})` : ''}`)
  }
  for (const n of (run.notes ?? []).slice(prev?.notes?.length ?? run.notes?.length ?? 0)) {
    if (/already failing|merged|merge|conflict|changed nothing|quota|stalled|cross-check:/i.test(n.text)) out.push(`[${clock(n.at)}] · ${n.text.slice(0, 200)}`)
  }
  // a wait on the main chat stays at `review` (no stage change): its line comes when the previous record was not waiting yet
  if (endsHere(run) && !staleReady(run, isAlive) && (prev?.stage !== run.stage || readyBeforeExec(prev) || (waitsOnMainChat(run) && !waitsOnMainChat(prev)))) {
    const tokens = tokenSummary(run.usage)
    const spent = run.execStartedAt ? ` · ${dur((run.ready?.at ?? run.updatedAt ?? Date.now()) - run.execStartedAt)}` : ''
    if (run.stage === 'ready' && run.kind === 'review' && run.review) out.push(`[${t}] ✅ REVIEW READY · ${headline(run.review)} · You: read the draft below, then say yes to post or tell me what to change.`)
    else if (run.stage === 'ready' && run.kind === 'resolve') out.push(`[${t}] ⚠ MERGED, NOT PUSHED · ${(run.resolve?.failing ?? []).map((f) => f.name).join(', ')} fail after the merge · You: read the merge below, then say yes to push it or tell me what to change.`)
    else if (run.stage === 'done' && run.kind === 'resolve') out.push(`[${t}] ✅ ${run.resolve?.nothing ? 'NO CONFLICTS · nothing to do' : `RESOLVED AND PUSHED · ${run.resolve?.files?.length ?? 0} file(s) · ${run.mr?.url ?? run.resolve?.sourceBranch ?? ''}`}${spent}`)
    else if (run.stage === 'done' && run.kind === 'audit') {
      out.push(`[${t}] ✅ AUDIT DONE · ${auditHeadline(run.audit)}${spent} · ${(tokens.new / 1e6).toFixed(1)}M new tokens · You: ${AUDIT_NEXT}.`, ...auditLines(run.audit))
    }
    else if (run.stage === 'ready') {
      out.push(`[${t}] ✅ READY${spent} · ${(tokens.new / 1e6).toFixed(1)}M new tokens (+${(tokens.cached / 1e6).toFixed(1)}M cached) · You: review, then approve the push. ${realTest(run)}`)
      if (run.learn) out.push(...run.learn.split('\n')) // learn-your-project's "New in <repo>" block, no timestamps
    }
    else if (run.stage === 'paused' && run.paused?.reason === 'remote_diverged') out.push(`[${t}] ⏸ PAUSED: ${run.paused.detail} · You: ${divergedAdvice(run)}.`)
    else if (run.stage === 'paused') out.push(`[${t}] ⏸ PAUSED: ${pauseText(run, run.paused?.resetAt ? ` until ${clockDay(run.paused.resetAt, now)}` : '')} · You: ${['user', 'interrupted'].includes(run.paused?.reason) ? 'resume it when you want' : `${run.queue ? 'nothing, it goes on by itself' : 'resume'} after the reset`}.`)
    else if (run.stage === 'blocked') out.push(`[${t}] ⛔ BLOCKED (${run.blocked?.reason}): ${String(run.blocked?.detail ?? '').slice(0, 300)} · You: ${run.kind === 'audit' ? AUDIT_RESTART : run.kind === 'review' ? restartHint(run) : run.kind === 'resolve' ? 'decide, then run ardhan resolve again' : 'resume it yourself with a note when the approved spec, the user\'s earlier words or a setup fix already settle it; ask the user only for a real choice'}.`)
    else if (waitsOnMainChat(run)) {
      out.push(`[${t}] ⏳ WAITING ON MAIN CHAT · ${mainChatSteps(run, { page: testerProofPage(run) })}`)
    }
    else out.push(`[${t}] ■ ${run.stage}${spent}${run.kind === 'review' && run.stage === 'cancelled' ? ` · You: ${restartHint(run)}.` : run.kind === 'audit' && run.stage === 'cancelled' ? ` · You: ${AUDIT_RESTART}.` : ''}`)
    if (run.kind === 'audit' && run.stage !== 'done' && run.audit?.report) out.push(`Report: ${run.audit.report}`) // a done audit has it in its own lines
  }
  return out
}

/** A one-line "still alive" summary: what runs now and for how long. */
export function nowLine(run) {
  const s = [...(run.steps ?? [])].reverse().find((x) => x.state === 'running')
  if (!s) return `[${clock()}] … ${run.kind === 'audit' ? 'audit' : run.stage}`
  const a = agentFor(run, s)
  const { total } = stepCount(run)
  const i = run.steps.indexOf(s) + 1
  const doing = activityOfAgent(a) ? ` · ${activityOfAgent(a)}` : ''
  return `[${clock()}] … still on step ${i} of ${Math.max(total, i)}: ${s.task ? `${s.task} ` : ''}${s.label}${a ? ` · ${shortModel(a.model)} · ${a.effort ?? 'default'}` : ''} · ${dur(Date.now() - s.startedAt)}${doing}`
}

/**
 * The text that follows a finished run's end line: a review's draft (the same text as `ardhan review-preview`) or a resolve's
 * waiting merge (as `ardhan resolve-preview`). It marks that text shown (`reviewShownAt` with the draft's sha, or
 * `resolveShownAt`) the same way, so the user's yes after it counts. Null for any other run or no saved draft.
 */
export function reviewDraftAtEnd(run, store) {
  if (run?.kind === 'resolve' && run.stage === 'ready') {
    store.update(run.id, (x) => { x.resolveShownAt = Date.now() })
    return resolvePreviewText(run)
  }
  const saved = run?.kind === 'review' && run.stage === 'ready' && run.review && loadReview(run.id)
  if (!saved) return null
  store.update(run.id, (x) => { x.reviewShownAt = Date.now(); x.reviewShownSha256 = saved.sha256 })
  return reviewPreviewText(run, saved)
}

export const isEnd = (run, { alive: isAlive } = {}) => endsHere(run) && !staleReady(run, isAlive)
