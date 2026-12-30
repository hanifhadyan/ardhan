// What happened in a run, in the order it happened and in plain words: the chapters of the board's Timeline tab. Pure: it reads the run
// record only. Unlike the status lines, a chapter quotes what an agent answered (a finding, a reviewer's summary, why a step failed),
// so every quote goes through `quote`: secrets out, local paths out, cut.
import { win32 } from 'node:path'
import { redact } from './proof-report.js'
import { BLOCKED, pauseText } from './store.js'
import { testerCounts } from './follow.js'

const ABSOLUTE = /(?<![\w:/.])(?:[A-Za-z]:[\\/]|\/(?:home|Users|root|tmp|var|private)\/)[^\s`'"<>|,;)]+/g
/** An agent's words, safe and short enough for the local page. `roots`: the run's worktrees, whose files keep their relative path. */
export function quote(text, roots = [], max = 300) {
  let s = redact(String(text ?? '')).value
  for (const root of roots) s = s.replaceAll(`${root}\\`, '').replaceAll(`${root}/`, '').replaceAll(root, 'the worktree')
  s = s.replace(ABSOLUTE, (p) => win32.basename(p)).replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}
export const worktrees = (r) => [...(r.tasks ?? []).map((t) => t.worktree?.path), r.worktree?.path].filter(Boolean)

const some = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const list = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join(''))
const capital = (s) => s.replace(/^./, (c) => c.toUpperCase())
const span = (steps) => ({ startedAt: Math.min(...steps.map((s) => s.startedAt ?? Infinity)), endedAt: steps.some((s) => !s.endedAt) ? null : Math.max(...steps.map((s) => s.endedAt)) })

// a reviewer lane: the step that runs it → its name, its role, the prefixes of the repair items it writes
const LANES = {
  review: { lane: 'code', label: 'Code review', role: 'reviewer', items: ['review'] },
  'cross-check': { lane: 'cross', label: 'Cross-check', role: 'cross-check', items: ['cross'] },
  'review-security': { lane: 'sec', label: 'Security review', role: 'security-reviewer', items: ['sec'] },
  'review-ui': { lane: 'ui', label: 'UI review', role: 'ui-reviewer', items: ['ui'] },
  'review-ux': { lane: 'ux', label: 'UX review', role: 'ux-reviewer', items: ['ux'] },
  tester: { lane: 'test', label: 'Real test', role: 'tester', items: ['test'] },
}
const FIXES = { repair: ['Repair', 'repairer'], debugger: ['Root cause', 'debugger'], regression: ['Regression test', null], baseline: ['Checks on the base commit', null] }

const CODES = new RegExp(`\\b(?:${Object.keys(BLOCKED).join('|')}): `, 'g')
const KINDS = ['check', 'review', 'ac', 'cross', 'sec', 'ui', 'ux', 'test', 'scope', 'note', 'repro', 'agent']
const BARE = { scope: 'Changed files outside the plan', agent: 'An agent did not finish', note: 'Your note', repro: 'The regression test' } // items that say too little without their text

/** The repair items of a round as problems to read: `{ title, file?, why?, severity? }`, each once. An older record has no `texts`: the item then names itself. */
function problemsOf(h, prefixes, roots) {
  const out = (h?.items ?? []).map((item, i) => ({ item: String(item), text: h.texts?.[i] })).filter(({ item }) => prefixes.includes(item.split(':')[0])).map(({ item, text }) => {
    const [kind, name] = item.split(':')
    if (kind === 'check') return { title: quote(`The check ${name} ${/could not run/.test(text ?? '') ? 'could not run' : 'failed'}.`, roots) } // the rest is raw test output
    const scan = /^sec: (\S+:\d+) SEC-\S+ (.+?)(?: — (.*))?$/.exec(quote(text, roots, 700)) // the security scan writes its own form
    if (scan) return { title: capital(scan[2]), file: scan[1], ...(scan[3] && { why: capital(scan[3]) }) }
    const m = /^\[(\w+)\]\s*(.*)$/s.exec(text ?? '')
    const said = m?.[2] ?? text ?? [BARE[kind], ...item.split(':').slice(1)].filter((x) => x && !/^\d+$/.test(x)).join(': ')
    const full = quote(said, roots, 700) + (text?.length === 200 ? '…' : '') // an older record kept the first 200 characters
    const at = /^(.+?) \((\S.*?:[\d,-]+)\)\.?(?: (.*))?$/.exec(full) ?? /^(.+?\.)() (.*)$/.exec(full) // `title (file:line). why`, else its first sentence
    return { ...(m && { severity: m[1].toLowerCase() }), title: at?.[1] ?? full, ...(at?.[2] && { file: at[2] }), ...(at?.[3] && { why: at[3] }) }
  })
  return [...new Map(out.map((p) => [`${p.title} ${p.file}`, p])).values()]
}
/** Why it is blocked, in words: the reason, then the detail without the reason codes and without saying the same twice. */
export function blockedText(blocked, roots, max = 600) {
  const words = BLOCKED[blocked?.reason] ?? ''
  const detail = quote(blocked?.detail, roots, max).replace(CODES, '')
  return [words && capital(words), detail && capital(words && detail.startsWith(words) ? detail.slice(words.length).replace(/^[.\s]+/, '') : detail)].filter(Boolean).join('. ')
}
/** Tries of the same step before its last one: why each ended. */
const earlier = (steps, roots) => steps.slice(0, -1).filter((s) => s.state !== 'done').map((s) => (s.state === 'failed' ? `An earlier try failed: ${quote(s.detail || 'no reason recorded', roots, 200)}` : 'An earlier try was cut off when the run stopped.'))

/** The checks of one round, newest result per check. */
function checksEvent(steps, h, roots) {
  const last = [...new Map(steps.filter((s) => s.key.startsWith('check:')).map((s) => [s.key, s])).values()]
  if (!last.length) return null
  const of = (state) => last.filter((s) => s.state === state).map((s) => s.label)
  const [bad, good, running] = [of('failed'), of('done'), of('running')]
  return { label: 'Checks', role: null, state: bad.length ? 'fail' : running.length ? 'running' : 'pass', ...span(last), tries: [], problems: problemsOf(h, ['check'], roots),
    said: capital([bad.length && `${list(bad)} failed`, running.length && `${list(running)} still running`, good.length && `${list(good)} passed`].filter(Boolean).join('; ') || 'skipped') }
}

/**
 * The review rounds of an implementation run: per round what was repaired, the checks, and a chip for each reviewer lane that ran in it
 * (state pass, fail, running; `repaired` when it failed and a later round exists), with what each said and found. Steps are matched on
 * their `round`, never on their place in the list; the failures of a round are the `history` items of that round, by prefix.
 */
function roundsOf(r, roots) {
  const steps = (r.steps ?? []).filter((s) => !s.task) // a team task's own review belongs to its task
  const history = r.history ?? []
  const numbers = [...new Set([...steps.map((s) => s.round ?? 1), ...history.map((h) => h.round), ...(r.round ? [r.round] : [])].filter(Number.isInteger))].sort((a, b) => a - b)
  const last = numbers.at(-1)
  return numbers.map((round) => {
    const h = history.findLast((x) => x.round === round)
    const before = history.findLast((x) => x.round < round)
    const mine = steps.filter((s) => (s.round ?? 1) === round)
    const items = history.filter((x) => x.round === round).flatMap((x) => x.items ?? []).map(String)
    const open = (prefix) => items.filter((i) => i.startsWith(`${prefix}:`))
    const chips = []
    for (const [key, { lane, label, role, items: prefixes }] of Object.entries(LANES)) {
      const tries = mine.filter((x) => x.key === key)
      const s = tries.at(-1)
      if (!s) continue
      const own = prefixes.flatMap(open).length
      const failed = own || (s.state === 'done' ? Number(s.open) || 0 : 0) // a step's own blocking count shows as soon as it answers, before the round is in
      const state = failed ? 'fail' : s.state === 'running' ? 'running' : s.state === 'done' ? 'pass' : s.state === 'skipped' ? 'skipped' : s.state === 'failed' ? 'fail' : 'waiting' // an unknown or stale state is not a failure
      const met = (s.ac ?? []).filter((c) => c.met).length
      const counts = lane === 'test' && round === last && s.state === 'done' ? testerCounts(r) : null
      const said = s.state === 'failed' ? `Did not finish: ${quote(s.detail || 'no reason recorded', roots, 200)}`
        : state === 'running' ? 'Working on it now.' : state === 'skipped' ? 'Skipped.' : state === 'waiting' ? 'Not started.'
          : [counts && counts.pass + counts.fail + counts['not-run'] ? `${some(counts.pass, 'case')} passed, ${counts.fail} failed, ${counts['not-run']} not run.` : failed ? `Found ${some(failed, 'problem')} to fix.` : lane === 'test' ? 'No case failed.' : 'Found nothing to fix.',
            s.ac?.length && `${met} of ${some(s.ac.length, 'criterion', 'criteria')} met.`].filter(Boolean).join(' ')
      const summary = quote({ code: h?.review, cross: h?.cross }[lane] ?? '', roots)
      chips.push({ lane, label, role, state, open: failed, ...(failed && round < last && { repaired: true }), ...span([s]), said, ...(summary && { summary }), tries: earlier(tries, roots), problems: problemsOf(h, prefixes, roots) })
    }
    const ran = chips.find((c) => c.lane === 'code' && (c.state === 'pass' || c.state === 'fail'))
    // a criterion is unmet when the reviewer said so (`ac:<id>`) or its real test failed (`test:<id>:<n>`)
    const unmet = [...new Set([...open('ac'), ...open('test')].map((i) => i.split(':')[1]))]
    const total = (r.criteria ?? []).length
    const fixes = Object.entries(FIXES).flatMap(([key, [label, role]]) => {
      const tries = mine.filter((s) => s.key === key)
      const s = tries.at(-1)
      if (!s) return []
      const todo = before?.items?.length
      const why = key === 'repair' ? (todo ? `Worked on ${todo === 1 ? 'the problem' : `the ${todo} problems`} of round ${before.round}.` : before ? `Worked on a follow-up: round ${before.round} had nothing left to fix.` : 'Repaired the work.')
        : key === 'debugger' ? 'Looked for the cause, because the repairs did not hold.' : key === 'regression' ? 'Ran the new test on the old code, where it has to fail.' : 'Looked whether the same checks already failed before this work.'
      return [{ label, role, state: s.state === 'done' ? 'pass' : s.state === 'failed' ? 'fail' : s.state, ...span([s]), said: s.state === 'failed' ? `${why} It did not finish: ${quote(s.detail || 'no reason recorded', roots, 200)}` : why, tries: earlier(tries, roots), problems: [] }]
    }).sort((a, b) => a.startedAt - b.startedAt)
    const checks = checksEvent(mine, h, roots)
    // every other problem, so none is counted without being shown: an unmet criterion, a note of the user, a finding of the security scan when no security reviewer ran
    const shown = new Set([...mine.flatMap((s) => LANES[s.key]?.items ?? []), ...(checks ? ['check'] : [])])
    const rest = problemsOf(h, items.map((i) => i.split(':')[0]).filter((kind) => !shown.has(kind)), roots)
    const small = (h?.findings ?? []).filter((f) => f.severity === 'MINOR').map((f) => ({ title: quote(f.title, roots, 200), ...(f.file && { file: quote(f.file, roots, 200) }) }))
    return { round, chips, criteria: ran && total ? { total, met: Math.max(0, total - unmet.length), open: unmet } : null, fixes, checks, rest, small, found: h ? items.length : null }
  })
}

/** Where the work was done: the copy of the repository, then the one builder or each team task. */
function buildOf(r, roots) {
  const steps = r.steps ?? []
  const events = []
  const copy = steps.filter((s) => s.key === 'worktree').slice(0, 1)
  if (copy.length) events.push({ label: 'Own copy', role: null, state: copy[0].state === 'done' ? 'pass' : copy[0].state === 'failed' ? 'fail' : copy[0].state, ...span(copy), problems: [], tries: [],
    said: copy[0].state === 'failed' ? `Could not be made: ${quote(copy[0].detail || 'no reason recorded', roots, 200)}` : `Made a separate copy of the project${r.worktree?.branch ? `, on branch ${r.worktree.branch}` : ''}, so your own files stay untouched.` })
  const built = (own) => { const tries = own.filter((s) => s.key === 'implement'); return { tries, last: tries.at(-1) } }
  if (!r.tasks?.length) {
    const { tries, last } = built(steps)
    if (last) events.push({ label: 'Build', role: 'implementer', state: last.state === 'done' ? 'pass' : last.state === 'failed' ? 'fail' : last.state, ...span([last]), tries: earlier(tries, roots), problems: [],
      said: last.state === 'failed' ? `Did not finish: ${quote(last.detail || 'no reason recorded', roots, 200)}` : last.state === 'done' ? 'Wrote the change and its tests.' : 'Writing the change and its tests.' })
  }
  for (const t of r.tasks ?? []) {
    const own = steps.filter((s) => s.task === t.id && !s.integration) // a repair of the whole branch belongs to its round, not to the build
    const { tries, last } = built(own)
    const state = t.state === 'merged' || t.state === 'done' ? 'pass' : t.state === 'blocked' ? 'fail' : t.state === 'running' ? 'running' : 'waiting'
    const repairs = Math.max(0, (t.round ?? 1) - 1)
    const checks = checksEvent(own, null, roots)
    const review = own.findLast((s) => s.key === 'review')
    const blocked = t.blocked && (typeof t.blocked === 'object' ? t.blocked : { detail: t.blocked })
    events.push({ label: `${t.id} · ${quote(t.title, roots, 100)}`, role: 'implementer', state, ...(own.length ? span(own) : { startedAt: null, endedAt: null }), tries: earlier(tries, roots),
      said: state === 'waiting' ? 'Waits for its turn.' : [state === 'fail' && blocked ? `Stopped. ${blockedText(blocked, roots, 260)}` : last && (last.state === 'done' ? 'Built.' : last.state === 'running' ? 'Being built.' : 'The build did not finish.'),
        repairs > 0 && `${some(repairs, 'repair')}.`, checks && `${checks.said}.`, review?.state === 'done' && (Number(review.open) ? `Its review found ${some(Number(review.open), 'problem')}.` : 'Its review found nothing to fix.'), state === 'pass' && 'Joined with the rest.'].filter(Boolean).join(' '),
      problems: problemsOf({ items: (t.history ?? []).flatMap((h) => h.items ?? []), texts: (t.history ?? []).flatMap((h) => (h.items ?? []).map((_, i) => h.texts?.[i])) }, KINDS, roots) })
  }
  return events
}

/** How it ended, or why it stands still. */
function endOf(r, roots, stopped) {
  const at = (title, state, startedAt, said) => ({ title, state, startedAt: startedAt ?? r.stageAt ?? r.updatedAt ?? null, endedAt: null, said, events: [] })
  const out = []
  if (stopped) return [at('Stopped', 'fail', r.updatedAt, 'Its engine ended without a result (a crash or a restart). Resume goes on from the last saved step.')]
  if (r.stage === 'blocked') out.push(at('Stopped: it needs you', 'fail', null, `${blockedText({ reason: r.blocked?.reason }, roots) || 'It could not go on'}. What you can do is at the top.`))
  if (r.stage === 'paused') out.push(at('Paused', 'waiting', r.paused?.at, `${capital(quote(pauseText(r), roots))}.`))
  if (r.ready?.at && ['ready', 'ship', 'done'].includes(r.stage)) out.push(at('Ready', 'pass', r.ready.at, `Ardhan's checks and reviews are finished for commit ${String(r.ready.head ?? '').slice(0, 7)}.`))
  if (r.ship?.at) out.push(at('Shipped', 'pass', r.ship.at, 'You said yes, and the merge request was marked ready.'))
  if (r.mrClosed) out.push(at(/merged/i.test(r.mrClosed.state) ? 'Merged' : 'Closed', /merged/i.test(r.mrClosed.state) ? 'pass' : 'waiting', r.mrClosed.at, /merged/i.test(r.mrClosed.state) ? 'The merge request was merged.' : 'The merge request was closed without a merge.'))
  return out
}

/**
 * The chapters of a run: `{ title, state, startedAt, endedAt, said, events }`, a round also with `round`, `criteria`, `small`. An event is
 * `{ label, role, state, startedAt, endedAt, said, summary?, tries, problems }`. `state` is pass, fail, running, waiting or skipped.
 * `stopped`: its engine is gone, so nothing in it runs.
 */
export function timelineOf(r, { stopped = false } = {}) {
  const roots = worktrees(r)
  const chapter = (title, events, said, over = {}) => {
    const timed = events.filter((e) => Number.isFinite(e.startedAt))
    const state = events.some((e) => e.state === 'running') ? 'running' : events.some((e) => e.state === 'fail') ? 'fail' : events.length && events.every((e) => e.state === 'waiting') ? 'waiting' : 'pass'
    return { title, state, ...(timed.length ? span(timed) : { startedAt: null, endedAt: null }), said, events, ...over }
  }
  // nobody works on it: a step that reads "running" was cut off
  const idle = stopped || !r.stage || ['ready', 'ship', 'done', 'cancelled', 'blocked', 'paused'].includes(r.stage)
  let out
  if (r.kind) {
    const events = (r.steps ?? []).map((s) => ({ label: s.label, role: LANES[s.key]?.role ?? { audit: 'auditor', resolve: 'implementer' }[s.key] ?? null, state: s.state === 'done' ? 'pass' : s.state === 'failed' ? 'fail' : s.state, ...span([s]), said: s.detail ? quote(s.detail, roots, 200) : '', tries: [], problems: [] }))
    out = events.length ? [chapter({ review: 'Review', resolve: 'Resolve the conflicts', audit: 'Audit' }[r.kind] ?? 'Steps', events, '')] : []
  } else {
    const n = r.criteria?.length ?? 0
    const plan = r.spec?.text && { title: 'Plan', state: r.approval ? 'pass' : 'waiting', startedAt: r.createdAt ?? null, endedAt: r.approval?.at ?? null, events: [],
      said: `The spec has ${some(n, 'acceptance criterion', 'acceptance criteria')}${r.tasks?.length ? `, split into ${some(r.tasks.length, 'task')}` : ''}. ${r.approval ? 'You approved it.' : r.questions?.length ? `It waits for your answer to ${some(r.questions.length, 'question')}.` : 'It waits for your yes.'}` }
    const build = buildOf(r, roots)
    const rounds = roundsOf(r, roots).filter((x) => x.chips.length || x.checks || x.fixes.length).map(({ fixes, checks, rest, found, ...x }) => {
      const events = [...fixes, checks, ...x.chips].filter(Boolean)
      if (rest.length) events.push({ label: 'Also to fix', role: null, state: 'fail', startedAt: null, endedAt: null, said: '', tries: [], problems: rest })
      const c = chapter(`Round ${x.round}: ${x.round > 1 && fixes.some((f) => f.label === 'Repair') ? 'repair and check again' : 'check the work'}`, events, '')
      const state = found ? 'fail' : c.state === 'fail' && found === 0 ? 'pass' : c.state // the round's own verdict wins over a lane that failed and was asked again
      return { ...c, ...x, state, said: found ? `${some(found, 'problem')} found, so the work went back for repair.` : found === 0 ? 'Nothing left to fix.' : c.state === 'running' ? 'Running now.' : idle ? 'It ended before this round had a verdict.' : 'This round has no verdict yet.' }
    })
    if (rounds.length && rounds.at(-1).found !== null && r.stage === 'blocked' && rounds.at(-1).state === 'fail') rounds.at(-1).said = rounds.at(-1).said.replace(', so the work went back for repair', '')
    out = [plan, build.length && chapter('Build', build, r.tasks?.length ? `${r.tasks.filter((t) => t.state === 'merged' || t.state === 'done').length} of ${some(r.tasks.length, 'task')} finished.` : ''), ...rounds].filter(Boolean)
  }
  if (idle) for (const c of out) for (const x of [c, ...c.events]) if (x.state === 'running') Object.assign(x, { state: 'fail', said: 'Cut off when the run stopped.' })
  return [...out, ...endOf(r, roots, stopped)].map((c) => ({ ...c, events: c.events.map((e) => ({ ...e, startedAt: Number.isFinite(e.startedAt) ? e.startedAt : null })) }))
}
