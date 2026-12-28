// The messages for the user's phone (Telegram through config.notify): which work, what Ardhan does on it now, and the
// one thing the user has to do. Pure: each takes a run record and returns Telegram HTML (`plain()` strips it for a
// notifier that sends text only).
//
// Layout, for a reader who glances at a lock screen (a notification preview shows only the first line):
//   ⛔ <b>Needs you</b> — the repairs did not fix it        state, and why in a few words
//   <b>PROJ-97</b> · Make the popup small                  the work: ticket key bold, then its title
//   📁 booking-app
//
//   ✓ Code › ✓ Checks › ▶ <b>Review</b> › Ready             where the run is: progress stays visible
//   <b>Still open</b>                                       a labelled quote of at most 3 short bullets
//   <blockquote>• …</blockquote>
//
//   👉 <b>Next:</b> check the status, then resume or stop   one action; the buttons carry the commands
//   ⏱ 12m in · <code>A-…</code>                            time so far and the run id (tap to copy)
import { basename } from 'node:path'
import { headline } from './review.js'
import { clockDay, mainChatSteps, testerCounts, waitsOnMainChat } from './follow.js'
import { divergedAdvice } from './store.js'
import { auditHeadline, AUDIT_NEXT, AUDIT_RESTART } from './audit.js'

const REASON = {
  needs_info: 'it needs an answer from you', time_budget: 'it ran out of time', repair_limit: 'the repairs did not fix it',
  repeated_failure: 'the same problem kept coming back', no_progress: 'the repairs changed nothing', disputed: 'the repairer says the finding is wrong', no_change: 'nothing was changed',
  audit_failed: 'the audit did not finish', no_report: 'the audit wrote no report', bad_report: 'the audit report cannot be read', no_claude_model: 'no Claude model for the audit',
  agent_failed: 'an agent failed', agent_stalled: 'an agent stalled', model_mismatch: 'the wrong model answered',
  base_failure: 'a check fails on the base commit too', check_config: 'a check cannot start', proof_unavailable: 'the real-test proof report could not be written', partial_work: 'the work of the stopped round is still uncommitted',
}
// blocks whose open repair items say better than the detail what is left to fix
const ITEM_REASONS = new Set(['repair_limit', 'repeated_failure', 'no_progress', 'time_budget'])
const MAX_ITEMS = 3
const STEPS = ['Code', 'Checks', 'Review', 'Ready']

/** Text for Telegram HTML: &, <, > (and " inside an attribute). */
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** The same message as plain text, for a notifier without HTML: a link keeps its URL. */
export const plain = (html) => String(html)
  .replace(/<a href="([^"]*)">([^<]*)<\/a>/g, '$2: $1')
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')

const mins = (ms) => {
  const m = Math.max(0, Math.round(ms / 60_000))
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`
}
/** `12m`, `1h 5m`; '' under a minute (a 0m says nothing) or without a start. */
const spent = (from, to = Date.now()) => (from && to - from >= 60_000 ? mins(to - from) : '')
const cut = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)
const firstLine = (text) => String(text ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''
/** One repair item as the user reads it: its first sentence, the user's own note as "You said". */
const itemText = (text) => cut(firstLine(text).replace(/^The user says:\s*/, 'You said: ').split(/(?<=[.!?])\s/)[0], 140)
const bullets = (items) => [
  ...items.slice(0, MAX_ITEMS).map((i) => `• ${esc(itemText(i.text))}`),
  ...(items.length > MAX_ITEMS ? [`• …and ${items.length - MAX_ITEMS} more`] : []),
]
/** A labelled block: `<b>label</b>` over a quote of the (already escaped) lines; '' without lines. */
function section(label, lines) {
  const kept = lines.filter(Boolean)
  return kept.length ? `<b>${esc(label)}</b>\n<blockquote>${kept.join('\n')}</blockquote>` : ''
}

/** `✓ Code › ▶ <b>Checks</b> › Review › Ready`: steps before `at` are done, `at` runs now (named `label`). */
const tracker = (at, label) => STEPS.map((s, i) => (i < at ? `✓ ${s}` : i === at ? `▶ <b>${esc(label ?? s)}</b>` : s)).join(' › ')

/** `<b>PROJ-97</b> · Make the popup small` when the title starts with a ticket key, else the title. */
function workLine(run) {
  const title = cut(firstLine(run.spec?.title ?? run.goal), 110)
  const m = /^([A-Z][A-Z0-9]*-\d+)\s*[:\-–—]\s*(.+)$/.exec(title)
  return m ? `<b>${esc(m[1])}</b> · ${esc(m[2])}` : esc(title)
}

/** The whole message; empty parts drop out, blocks are a blank line apart. `hint` may hold markup (escaped by the caller). */
function message(run, { icon, head, why, track, body = [], hint, time }) {
  return [
    `${icon} <b>${esc(head)}</b>${why ? ` — ${esc(why)}` : ''}\n${workLine(run)}\n📁 ${esc(basename(run.repo ?? '') || 'repo')}`,
    [track, ...body].filter(Boolean).join('\n'),
    [hint && `👉 <b>Next:</b> ${hint}`, `${time ? `⏱ ${time} · ` : ''}<code>${esc(run.id)}</code>`].filter(Boolean).join('\n'),
  ].filter(Boolean).join('\n\n')
}

/**
 * The message for a run that moved to a working stage (`prev`: the stage before), or null when the move is not one to
 * tell the user about. The finished stages have their own message (endMessage).
 */
export function progressMessage(run, prev) {
  const time = spent(run.execStartedAt) && `${spent(run.execStartedAt)} in`
  const now = (icon, head, { why, track, body } = {}) => message(run, { icon, head, why, track, body, time })
  const round = run.round ?? 1
  if (run.kind === 'resolve') { // its own short track: merge, checks, push
    if (run.stage === 'implement') return now('🔀', 'Resolving merge conflicts')
    if (run.stage === 'checks') return now('🧪', 'Checking the merge')
    return null
  }
  if (run.stage === 'implement') {
    const tasks = (run.tasks ?? []).map((t) => t.id)
    return now('🔨', 'Writing the code', { track: tracker(0), why: tasks.length > 1 ? `${tasks.join(', ')} in parallel` : '' })
  }
  if (run.stage === 'checks') {
    return prev === 'review' ? now('🧪', 'Final checks', { why: 'the whole suite', track: tracker(3, 'Final checks') }) : now('🧪', 'Running the checks', { track: tracker(1) })
  }
  if (run.stage === 'review') {
    if (waitsOnMainChat(run)) return null // its own message when it settles (endMessage), not a review round
    if (run.kind === 'audit') return now('🔎', 'Auditing the codebase')
    if (run.kind === 'review') return now('🔍', 'Reviewing the MR')
    return now('🔍', round > 1 ? 'Reviewing again' : 'Reviewing the change', { why: round > 1 ? `round ${round}` : '', track: tracker(2) })
  }
  if (run.stage === 'repair') {
    const body = [section('Fixing', bullets(run.pendingItems ?? []))]
    if (run.ladder?.rung === 'debug') return now('🔧', 'Finding the root cause', { why: `before repair round ${round + 1}`, track: tracker(0, `Fix ${round + 1}`), body })
    return now('🔧', `Repair round ${round}`, { why: run.ladder?.rung === 'escalate' ? 'on the strongest model' : '', track: tracker(0, `Fix ${round}`), body })
  }
  return null
}

/**
 * The buttons a phone message about `run` carries: `{label, verb}`, `verb` an `ardhan <verb> <run>` the tap runs. A ship or
 * a review post is never a button here: the tap shows its preview first, and only that preview carries the yes.
 */
export function actionsOf(run) {
  const status = { label: '📊 Status', verb: 'status' }
  if (waitsOnMainChat(run)) return [status] // the main chat runs the cases and records them: no stop, no ship
  if (['implement', 'checks', 'review', 'repair'].includes(run.stage)) return [status, { label: '⏹ Stop', verb: 'stop' }]
  if (run.kind === 'resolve') return [status] // a waiting merge is pushed from the chat, after its preview
  if (run.stage === 'ready') return run.kind === 'review' ? [{ label: '📝 Show draft', verb: 'review-preview' }] : [{ label: '🚀 Ship preview', verb: 'ship-preview' }, status]
  if (run.kind === 'audit' && run.stage === 'blocked') return [status] // a new audit, not a resume
  if (['blocked', 'paused'].includes(run.stage)) return [{ label: '▶ Resume', verb: 'resume' }, status]
  return []
}

/**
 * A message too long for one Telegram message (`limit`: the gateway's per-message cut, hosts/hermes/ardhan/telegram.py CHUNK),
 * with the run's learn block as its tail → [the message without the block, ...the block as plain-text chunks in order]. The
 * buttons belong to the first. Any other message comes back whole: `[html]`.
 */
export function splitLearn(html, run, limit = 3800) {
  const tail = run?.learn ? `\n\n${esc(run.learn)}` : ''
  if (!tail || html.length <= limit || !html.endsWith(tail)) return [html]
  const chunks = []
  let cur = ''
  for (const line of run.learn.split('\n').flatMap((l) => l.match(new RegExp(`.{1,${limit}}`, 'gs')) ?? [''])) { // a line over the limit is cut
    if (cur && cur.length + 1 + line.length > limit) { chunks.push(cur); cur = line } else cur = cur ? `${cur}\n${line}` : line
  }
  if (cur) chunks.push(cur)
  return [html.slice(0, -tail.length), ...chunks]
}

/** The message for a finished, stopped or paused run. `posted`: the sentence about a question posted on the ticket. */
export function endMessage(run, { posted = '', previewError = '' } = {}) {
  const time = spent(run.execStartedAt, run.ready?.at ?? run.updatedAt ?? Date.now())
  if (waitsOnMainChat(run)) {
    const c = testerCounts(run)
    return message(run, {
      icon: '⏳', head: 'Waiting on main chat', time, track: tracker(3, 'Real test'),
      why: run.mainChat.movedTo ? 'the branch moved after the proof' : [c['not-run'] && `${c['not-run']} real-test case${c['not-run'] === 1 ? '' : 's'} not run`, c.fail && `${c.fail} real-test case${c.fail === 1 ? '' : 's'} failed`].filter(Boolean).join(', '),
      hint: esc(mainChatSteps(run)),
    })
  }
  if (run.stage === 'ready' && run.kind === 'review') {
    return message(run, { icon: '📝', head: 'Review ready', why: run.review ? headline(run.review) : '', hint: 'read the draft, then post it' })
  }
  if (run.kind === 'audit' && run.stage === 'done') {
    return message(run, { icon: '🔎', head: 'Audit done', why: auditHeadline(run.audit), time, body: [`📄 Report: <code>${esc(run.audit.report)}</code>`], hint: esc(AUDIT_NEXT) })
  }
  if (run.kind === 'resolve' && run.stage === 'done') {
    return message(run, { icon: '🔀', head: 'Conflicts resolved', why: `merge pushed to ${run.resolve?.sourceBranch ?? 'the MR branch'}`, time, body: [run.mr?.url && `🔗 <a href="${esc(run.mr.url)}">Open the MR</a>`] })
  }
  if (run.kind === 'resolve' && run.stage === 'ready') {
    return message(run, { icon: '⚠', head: 'Merged, not pushed', why: 'checks fail after the merge', time, body: [section('Failing', (run.resolve?.failing ?? []).slice(0, MAX_ITEMS).map((f) => `• ${esc(f.name)}`))], hint: 'read the merge in the chat, then push it or fix it' })
  }
  if (run.stage === 'ready') {
    const repairs = Math.max(0, (run.history ?? []).length - 1)
    const text = message(run, {
      icon: '✅', head: 'Ready to ship', why: previewError ? 'checks passed, review clear, but no ship preview' : 'checks passed, review clear', time, track: STEPS.map((s) => `✓ ${s}`).join(' › '),
      body: [repairs && `🔁 ${repairs} repair round${repairs > 1 ? 's' : ''} on the way`, run.mr?.url && `🔗 <a href="${esc(run.mr.url)}">Open the MR</a>`, previewError && `⚠ ${esc(previewError)}`],
      hint: previewError ? `make the ship preview first: <code>ardhan ship-preview ${esc(run.id)}</code>` : 'check the ship preview, then mark the MR ready',
    })
    return run.learn ? `${text}\n\n${esc(run.learn)}` : text // learn-your-project's "New in <repo>" block: plain names, no link
  }
  if (run.stage === 'paused' && run.paused?.reason === 'remote_diverged') {
    return message(run, {
      icon: '⏸', head: 'Paused', why: 'the branch moved on the remote', time, body: [section('Detail', [esc(run.paused.detail)])],
      hint: divergedAdvice(run, { where: `<code>${esc(run.worktree?.path ?? 'the run worktree')}</code>`, resume: 'resume' }),
    })
  }
  if (run.stage === 'paused') {
    const until = run.paused?.resetAt ? ` until ${clockDay(run.paused.resetAt)}` : ''
    return message(run, { icon: '⏸', head: 'Paused', why: `${run.paused?.provider} usage limit${until}`, time, hint: run.queue ? 'nothing: it goes on by itself after the reset' : 'resume after the limit resets' })
  }
  const reason = run.blocked?.reason
  const items = ITEM_REASONS.has(reason) ? run.pendingItems ?? [] : []
  const detail = cut(String(run.blocked?.detail ?? '').trim(), 400)
  const asked = reason === 'needs_info'
  return message(run, {
    icon: '⛔', head: 'Needs you', why: REASON[reason] ?? reason ?? 'it stopped', time,
    body: [items.length ? section('Still open', bullets(items)) : section(asked ? 'Question' : 'Detail', [detail && esc(detail)]), posted && `<i>${esc(posted.trim())}</i>`],
    hint: run.kind === 'audit' ? `check the status, then ${AUDIT_RESTART}` : asked ? 'answer the question, then resume' : 'check the status, then resume or stop it',
  })
}
