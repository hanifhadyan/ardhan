#!/usr/bin/env node
// ardhan: the command line every host uses (Hermes, Claude Code, Codex, a terminal). The chat's agent calls these
// commands; approvals are tied to what the user saw (the spec's sha256, the head commit to push).
//
//   ardhan run [--repo DIR] [--with RUN] [--continue RUN] [--skip-plan | --spec-file FILE] [--no-auto] "goal" | REF
//                                                       plan a change from a goal or a ticket (#12, issue URL, Trello card, Jira issue, Plane link).
//                                                       A plain request from the user is enough. No open question: the spec is approved and the run starts at once
//                                                       (the assumptions are printed with their sources). Else it prints the numbered questions and waits for
//                                                       run --answer. --no-auto: plan and wait for the user's yes (the only case that needs approve)
//                                                       --continue RUN: a follow-up phase on that run's branch and MR (no new branch, no new MR)
//                                                       --with RUN: link the two runs; each MR body names the other's MR
//   ardhan run --answer RUN [--] "the user's words"     the user's answer to the questions of a run that waits: plans it again, then as run.
//                                                       After --, every word is the answer (even one that starts with --)
//                                                       --background: return once the answer is accepted; the planning goes on in a process of its own
//                                                       --sha SHA (also on resume): only while the questions (the stop) are the ones the page showed
//   ardhan approve RUN --sha PREFIX                     only for a run --no-auto: approve exactly the spec the user read (12+ hex chars)
//   ardhan start RUN [--foreground]                     run it in its own worktree (background by default)
//   ardhan status [RUN] [--json]                        what is running / how a run stands
//   ardhan board --json                                 every run at a glance: needs you, running, recent (JSON)
//   ardhan usage [--days N]                             new, cached and output tokens, model calls and agents over all runs, by project, role and model
//   ardhan ui [--port N] [--until-stdin-ends]           the same as a local web page on 127.0.0.1 (default 7311)
//                                                       --until-stdin-ends: stop when stdin closes, for a program that starts it (the Orca plugin). Its first line on
//                                                       stdin is the secret a decision on the page must carry; without one the page decides nothing
//                                                       (none is taken from a run's own agent, and the hook refuses the flag to every agent)
//   ardhan queue [RUN]                                  start an approved run as soon as one of two slots and its repo are free (also goes on after a usage limit); no RUN: list the queue
//   ardhan queue on | off                               the Windows background task that moves the queue every minute (`queue tick` is one step)
//   ardhan resume RUN [--note TEXT]                     go on with a paused, blocked or stopped run; a ready run needs --note
//                                                       or commits added after it was verified (so does a done run with an open MR)
//   ardhan stop RUN [--pause]                           stop a run (its worktree is kept; a done run stays done). --pause: a working run stays open and resume goes on with it
//   ardhan follow [RUN] [--every SEC]                   one line per event until the run ends (for a chat monitor)
//   ardhan ship-preview RUN | ship RUN --head SHA [--reviewer LOGIN | --no-reviewer]   MR preview (full description, reviewer), then write it, add the reviewer and mark the MR ready after the user's yes (also for a done run whose MR is still open)
//   ardhan proof-preview RUN --file F --note TEXT       show a real-test proof file (path, sha256, head, note) before it is attached
//   ardhan proof RUN --file F --note TEXT               attach exactly that proof to the run's reviews, after the user's yes
//   ardhan proof-report RUN [--manifest FILE]           real-test evidence → <home>/proof/RUN/index.html (offline report with each case's screenshots and videos)
//                                                       and mr-section.md; without --manifest it prints the proof folder to save evidence in
//   ardhan review REF [--repo DIR] [--with DIR!N]... [--foreground]   review an open MR / PR (!20, 20, #20 or its URL); writes a draft, posts nothing
//   ardhan review-preview RUN | review-post RUN --sha SHA [--only H1,M3]   print the draft, then post it (or only those threads) to the forge after the user's yes
//   ardhan resolve [REF] [--repo DIR] [--foreground]   merge the target branch into an MR of yours and resolve the conflicts;
//                                                       no REF: every open MR you opened in this repo that has conflicts.
//                                                       Pushes the merge when the checks pass; else it waits for resolve-push
//   ardhan resolve-preview [RUN] | resolve-push RUN --head SHA   show a merge whose checks failed, then push it after the user's yes
//   ardhan models                                       which model does which role
//   ardhan clean [--repo DIR]                           delete finished runs' worktrees; a merged run's own branch is deleted on origin and locally, other branches stay; a run whose MR was merged or closed counts as done; temporary files idle for 24 hours are deleted
//   ardhan lessons [--repo DIR] [--remove ID | --clear] what earlier runs taught this repo (id, hits, kind, text)
//   ardhan self [revert ID]                             what runs taught Ardhan about itself, and the fixes it landed on its own
//                                                       code; revert ID undoes one (only with "selfImprove": true in config.json)
//   ardhan hook prompt|tool|stop                        host hook: JSON payload on stdin, `{"decision":"block",...}` on stdout
//   ardhan install hermes|claude-code|codex|all [--dry-run] [--uninstall] [--home DIR]   set a host up (hooks, skill, /ardhan)
//   ardhan skills export FILE [--home DIR]              pack ~/.hermes, ~/.agents and ~/.claude skills into one .tgz
//   ardhan skills import FILE [--replace] [--dry-run] [--home DIR]   unpack it on another machine (keeps existing skills)
//   ardhan audit [--repo DIR] [DOC...] [--foreground]   on demand: a whole-codebase audit by the Claude Code plugin "dash" (/dash:codebase-review)
//                                                       on a throwaway clone of the base branch; DOC: product documents, most important first.
//                                                       Saves the report under <home>/audits/; fixes, posts, commits and pushes nothing
// Global: --host hermes|claude-code|codex|terminal (default: detected), --json.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { openSync, closeSync, mkdirSync, readFileSync, writeFileSync, realpathSync, readdirSync, existsSync, statSync, accessSync, constants as fsConstants } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeHost, hostHome, loadConfig, detectHost } from '../src/host.js'
import { newRun, nameBaseOf, summary, parseCriteria, specSections, ardhanHome, divergedAdvice, pauseText, checkSpec, realTestCases, atomicWrite } from '../src/store.js'
import { freshAttempts, sha256, WAITS_ON_MAIN_CHAT } from '../src/engine.js'
import { canQueue, engineAlive, engineGone, isQueued, pauseRecord, queuePlan, queueTask } from '../src/queue.js'
import { toplevel, head } from '../src/repo.js'
import { alive, endTree, git, NO_GIT_SELECTORS } from '../src/proc.js'
import { takeLock, releaseLock, lockPath, lockRun } from '../src/lock.js'
import { forgeOf, repoForge, parseMrRef, projectOf, sameProject, postReview, listMyOpenMrs, localOnlyWarning, reviewerLine, descriptionLine, proofWarning } from '../src/forge.js'
import { draftMarkdown, headline, loadReview, reviewPreviewText } from '../src/review.js'
import { resolvePreviewText } from '../src/resolve.js'
import { proofDir, proofReport, matchReport, canonicalManifest } from '../src/proof-report.js'
import { securityTable } from '../src/security-checks.js'
import { projectConfig } from '../src/checks.js'
import { readTicket, looksLikeRef } from '../src/tracker.js'
import { ticketGoal } from '../src/ticket.js'
import { firstLine, noteOf } from '../src/approval.js'
import { tasksOf, taskLine } from '../src/team.js'
import { DEFAULT_EFFORT, DEFAULT_ROLES } from '../src/models.js'
import { clockDay, followLines, nowLine, isEnd, reviewDraftAtEnd, testerCounts, waitsOnMainChat } from '../src/follow.js'
import { statusView } from '../src/status.js'
import { orcaHiddenWarning } from '../src/orca.js'
import { board, CHANGED, decisionOf } from '../src/board.js'
import { tokenSummary, usageReport, usageText } from '../src/usage.js'
import { onPrompt, onTool, onStop, guardedCommand, takesValue } from '../src/hook.js'
import { loadLessons, removeLesson, clearLessons, updateLesson, SELF as SELF_LESSONS } from '../src/lessons.js'
import { privatePattern } from '../src/private.js'
import { SELF_REPO, nextIssue, selfGoal, landFix, revertFix, selfView } from '../src/self.js'
import { auditProblem, auditLines, AUDIT_COST, AUDIT_NEXT } from '../src/audit.js'
import { install } from '../src/install.js'
import { pruneTemp, useTempDir } from '../src/temp.js'
import { exportSkills, importSkills } from '../src/skills-bundle.js'

const SELF = fileURLToPath(import.meta.url)

export { takeLock } // test/cli.test.mjs races it from several processes
export function parseArgs(argv) {
  const out = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { out._.push(...argv.slice(i + 1)); break } // a bare `--` ends the flags: the rest is text, even a word like --rate=10
    if (a.startsWith('--')) {
      const eq = a.indexOf('=') // the first `=` only: `--only=H1=typo` is one value, `H1=typo`
      const [k, v] = eq < 0 ? [a.slice(2)] : [a.slice(2, eq), a.slice(eq + 1)]
      if (v !== undefined) out.flags[k] = v
      else out.flags[k] = takesValue(a) ? argv[++i] : true
    } else out._.push(a)
  }
  return out
}

/** The spec as a host shows it to the human, with its run id, sha and tasks. */
const specView = (f) => `Run ${f.id} — spec ready (sha ${f.spec.sha256.slice(0, 12)}). Show it to the user exactly and wait for their yes:\n\n${f.spec.text}${f.tasks ? `\n\nTasks:\n${f.tasks.map(taskLine).join('\n')}` : ''}`

/** The text a host shows for one run. */
export function statusText(r) {
  const s = summary(r)
  const lines = [`Run ${s.id} (${r.spec?.title ?? r.goal.split('\n')[0].slice(0, 80)}) — ${s.stage}${s.round ? `, round ${s.round}` : ''}`]
  if (r.blocked) lines.push(`stopped: ${r.blocked.reason} — ${String(r.blocked.detail ?? '').slice(0, 500)}`)
  if (r.blocked?.state) lines.push(r.blocked.state)
  if (r.paused?.reason === 'remote_diverged') lines.push(`paused: ${r.paused.detail} — ${divergedAdvice(r)}`)
  else if (r.paused) lines.push(`paused: ${pauseText(r, r.paused.resetAt ? ` until ${new Date(r.paused.resetAt).toISOString().slice(0, 16)}Z` : '')}`)
  if (r.mr?.url) lines.push(`MR: ${r.mr.url}`)
  if (r.kind === 'audit' && r.stage === 'done') lines.push(...auditLines(r.audit), `Next: ${AUDIT_NEXT}`)
  if (r.review) lines.push(`review: ${headline(r.review)}${r.review.posted ? ' (posted)' : ''}`)
  if (r.worktree) lines.push(`worktree: ${r.worktree.path} (branch ${r.worktree.branch})`)
  for (const t of r.tasks ?? []) {
    const model = t.state === 'running' ? r.agents.findLast((a) => a.id === t.agents?.at(-1))?.model : undefined
    const detail = t.state === 'running' ? [t.stage && `${t.stage}${t.round ? ` ${t.round}` : ''}`, model] : t.state === 'blocked' ? [t.blocked?.reason] : []
    lines.push([`${t.id} ${t.state ?? 'pending'}`, ...detail.filter(Boolean)].join(' · '))
  }
  for (const a of r.agents.slice(-5)) lines.push(`  ${a.role} on ${a.model}${a.effort ? ` (${a.effort})` : ''}: ${a.status}${a.error ? ` — ${String(a.error).slice(0, 160)}` : ''}`)
  const checks = Object.entries(r.checks).map(([n, c]) => `${n} ${c.status}`).join(', ')
  if (checks) lines.push(`checks: ${checks}`)
  const tk = tokenSummary(r.usage)
  lines.push(`tokens: ${tk.new} new (out ${tk.output}), ${tk.cached} cached`)
  const last = r.notes.at(-1)
  if (last) lines.push(`last: ${last.text.slice(0, 300)}`)
  if (r.retro) lines.push(`lessons: ${r.retro.added} new from this run${r.retro.bumped ? `, ${r.retro.bumped} seen again` : ''} (ardhan lessons)${r.retro.self ? `; about Ardhan itself: ${r.retro.self.added} new, ${r.retro.self.bumped} seen again (ardhan self)` : ''}`)
  return lines.join('\n')
}

const logFile = (name) => join(hostHome(), 'logs', `${name}.log`)

/** `ardhan <args>` as a process of its own that outlives this one; its output goes to `logFile(name)`. `ipc`: with a channel to it. */
function detached(args, name, { ipc = false } = {}) {
  mkdirSync(join(hostHome(), 'logs'), { recursive: true })
  const log = openSync(logFile(name), 'a')
  try {
    return spawn(process.execPath, [SELF, ...args], { detached: true, stdio: ['ignore', log, log, ...(ipc ? ['ipc'] : [])], env: process.env })
  } finally { closeSync(log) } // the child has its own handle
}

/** Start the run's executor as a detached process (or run it here with --foreground). The caller holds the lock. */
async function launch(h, r, foreground, lock) {
  if (foreground) return execute(h, r.id)
  const child = detached(['_exec', r.id, '--host', h.host], r.id)
  child.unref()
  writeFileSync(lock, String(child.pid)) // the executor owns the lock from here and deletes it when it ends
  h.store.update(r.id, (x) => { x.executor = { pid: child.pid, at: Date.now(), host: h.host } })
  return h.store.get(r.id)
}

/** An audit is started, resumed and executed for the user alone: an Ardhan agent's env carries ARDHAN_ROLE. */
function notForAgents() {
  if (process.env.ARDHAN_ROLE) throw new Error('ardhan audit is started by the user, never by an Ardhan agent (ARDHAN_ROLE is set)')
}

/** `_exec` of an audit: only for the process that was handed the run's lock, and only while the audit waits to run. */
async function claimAudit(h, id) {
  notForAgents()
  const owner = () => { try { return Number(readFileSync(lockPath(id), 'utf8')) } catch { return 0 } }
  for (let i = 0; i < 100 && owner() !== process.pid; i++) await new Promise((res) => setTimeout(res, 20)) // launch() writes our pid right after the spawn
  if (owner() !== process.pid) throw new Error('ardhan _exec is started by ardhan itself: no executor lock was handed to this process')
  const { stage } = h.store.get(id)
  if (stage !== 'plan' && stage !== 'paused') throw new Error(`run ${id} is ${stage}: nothing to execute`)
}

async function readStdin() {
  let s = ''
  for await (const c of process.stdin) s += c
  return s
}

/** `ardhan hook <prompt|tool|stop>`: never blocks a turn on an Ardhan bug; `tool` fails closed only for approve/ship. */
async function hookCommand(event, flags, out, io) {
  const handler = { prompt: onPrompt, tool: onTool, stop: onStop }[event]
  if (!handler) throw new Error('hook needs one of: prompt, tool, stop')
  let payload = {}
  try { payload = JSON.parse(await (io.stdin ?? readStdin)()) } catch { /* no usable payload: handlers do nothing */ }
  try {
    let config = {}
    try { config = loadConfig() } catch { /* a bad config.json must not stop a hook */ }
    const result = await handler(payload, { host: detectHost(flags.host, config), home: hostHome() })
    if (result) out(JSON.stringify(result))
  } catch (e) {
    const sub = event === 'tool' && guardedCommand(payload)
    if (sub) throw new Error(`hook failed (${e.message}); ardhan ${sub} is refused until it works`)
  }
  return 0
}

/**
 * The local clone an MR review runs in → { dir, how, cloned? }; throws with both names when the URL is for another project.
 * A bare `!20` / `#20` uses `--repo` or the current folder. A full MR / PR URL uses the first clone whose origin is that host
 * and project: `--repo`, the current folder, its sibling folders, the repos of earlier runs. With none, a read-only clone goes
 * into `<ardhanHome()>/review-clones/<host>/<project path>` (reused and fetched next time; the caller says so).
 * `h`: { run, store }. `repo`: the --repo value; `cwd`: the current folder. `clone: false`: throw instead of using a read-only clone.
 */
export async function findReviewRepo(h, parsed, { repo: repoFlag, cwd = process.cwd(), clone = true } = {}) {
  const top = (d) => toplevel(h.run, resolve(d))
  const originOf = async (dir) => (await git(h.run, dir, ['remote', 'get-url', 'origin'])).stdout.trim()
  if (!parsed.project) {
    const dir = await top(repoFlag ?? cwd)
    if (!dir) throw new Error(`${repoFlag ?? cwd} is not inside a git repository`)
    return { dir, how: repoFlag ? '--repo' : 'the current folder' }
  }
  const want = { host: parsed.host, project: parsed.project }
  const name = `${want.host}/${want.project}`
  if (repoFlag) {
    const dir = await top(repoFlag)
    if (!dir) throw new Error(`${repoFlag} is not inside a git repository`)
    if (!sameProject(await originOf(dir), want)) {
      const o = projectOf(await originOf(dir))
      throw new Error(`the MR is in ${name}, but --repo ${dir} has origin ${o ? `${o.host}/${o.project}` : '(none on a code host)'}`)
    }
    return { dir, how: '--repo' }
  }
  const here = await top(cwd)
  const parent = dirname(here ?? resolve(cwd))
  let siblings = []
  try { siblings = readdirSync(parent, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(parent, e.name, '.git'))).map((e) => join(parent, e.name)).sort() } catch { /* an unreadable parent has no siblings */ }
  const candidates = [[here, 'the current folder'], ...siblings.map((d) => [d, 'a sibling folder']), ...h.store.list(Infinity).map((r) => [r.repo, 'an earlier run'])]
  const seen = new Set()
  for (const [dir, how] of candidates) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    if (sameProject(await originOf(dir), want)) return { dir, how }
  }
  if (!clone) throw new Error(`no clone of ${name} was found here, beside this folder or in earlier runs: run it in your clone, or give --repo DIR`)
  const dir = join(ardhanHome(), 'review-clones', want.host, ...want.project.split('/'))
  if (existsSync(join(dir, '.git'))) {
    await git(h.run, dir, ['fetch', '--quiet', 'origin'], { timeoutMs: 600_000, env: { GIT_TERMINAL_PROMPT: '0' } })
    return { dir, how: 'reused clone', cloned: true }
  }
  mkdirSync(dirname(dir), { recursive: true })
  const r = await git(h.run, dirname(dir), ['clone', '--quiet', `https://${name}.git`, dir], { timeoutMs: 600_000, env: { GIT_TERMINAL_PROMPT: '0' } })
  if (r.code !== 0) throw new Error(`no local clone of ${name} was found, and cloning it failed: ${r.stderr.trim().slice(-300)}. Give a clone with --repo DIR`)
  await git(h.run, dir, ['config', 'remote.origin.pushurl', 'ardhan-agents-cannot-push://blocked']) // read-only: nothing is pushed from here
  return { dir, how: 'cloned', cloned: true }
}

/** Did the run end well: a change at READY, an audit with its report. */
const succeeded = (r) => r.stage === 'ready' || (r.kind === 'audit' && r.stage === 'done')

/** Delete idle temporary files (temp.js) → how many went. Never throws. */
const prune = (h) => pruneTemp(h.store, h.tempDir, { chosen: h.config.tempDir })
  .catch((e) => { process.stderr.write(`ardhan: old temporary files were not deleted: ${e.message}\n`); return 0 })

async function execute(h, id) {
  prune(h) // beside the run
  h.store.update(id, (x) => { x.executor = { pid: process.pid, at: Date.now(), host: h.host } })
  const stop = () => h.engine.cancel(id)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  h.store.listeners.add((e) => { if (e.type === 'note' && e.runId === id) console.log(`[${new Date().toISOString().slice(11, 19)}] ${e.text}`) })
  const kind = h.store.get(id).kind
  await (kind === 'review' ? h.engine.review(id, null) : kind === 'resolve' ? h.engine.resolve(id, null) : kind === 'audit' ? h.engine.audit(id) : h.engine.execute(id, null))
  h.store.update(id, (x) => { x.executor = { ...x.executor, endedAt: Date.now() } }) // the run is over: it may resume now
  releaseLock(lockPath(id)) // also during the retro below
  await h.engine.retros.get(id) // the retro runs behind the outcome; this process stays until it is saved or skipped
  const done = h.store.get(id) // after the retro, so a foreground status shows its lessons
  if (!done.self && kind !== 'audit') startSelfFix(h) // an audit is only what the user asked for
  return done
}

const SELF_OFF = 'Self-improvement is off. "selfImprove": true in ~/.ardhan/config.json turns it on: Ardhan then changes its own code and pushes it to its origin without asking.'

/** After a run's retro, when the user opted in: when an Ardhan issue is due (self.js nextIssue), fix it in a detached `ardhan self-fix`. Never throws. */
function startSelfFix(h) {
  try {
    if (h.config.selfImprove !== true) return
    const issue = nextIssue(loadLessons(SELF_LESSONS))
    if (!issue) return
    detached(['self-fix', issue.id, '--host', h.host], 'self-fix').unref()
  } catch { /* a self-fix never breaks a run */ }
}

export async function main(argv, out = (s) => process.stdout.write(`${s}\n`), io = {}) {
  const a = parseArgs(argv)
  const [cmd, ...rest] = a._
  if (!cmd || a.flags.help || cmd === 'help') { out(readFileSync(SELF, 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n')); return 0 }
  if (cmd === 'hook') return hookCommand(rest[0], a.flags, out, io) // light path: a hook runs on every tool call
  if (cmd === 'install') { // no host, no ~/.ardhan: it only touches the home it is given
    const r = install(rest[0], { home: a.flags.home && resolve(a.flags.home), dry: a.flags['dry-run'], uninstall: a.flags.uninstall })
    r.lines.forEach((l) => out(l))
    return r.ok ? 0 : 1
  }
  if (cmd === 'skills') { // like install: only the given home and the bundle file
    const [verb, file] = rest
    if (!['export', 'import'].includes(verb) || !file) throw new Error('usage: ardhan skills export|import FILE')
    const home = a.flags.home && resolve(a.flags.home)
    useTempDir(loadConfig(home && join(home, '.ardhan')).tempDir) // before the staging folder is made
    const r = verb === 'export' ? exportSkills(file, { home }) : importSkills(file, { home, replace: a.flags.replace, dry: a.flags['dry-run'] })
    r.lines.forEach((l) => out(l))
    return r.ok ? 0 : 1
  }
  const h = makeHost({ host: a.flags.host })
  // a continued run holds its earlier run's lock while it takes over that run's branch (engine.worktree)
  h.engine.d.lockRun = lockRun
  await h.ready
  const json = (v) => out(JSON.stringify(v))
  const shown = (id, key = 'shownAt') => h.store.update(id, (x) => { x[key] = Date.now() }) // what the human is about to read: their yes must come after
  /** A run by id, or the newest one not done or cancelled. `implement`: the newest change of ours, never a review or a resolve of an MR (they wait in `ready` too). */
  const runOf = (id, { implement = false } = {}) => {
    const r = id ? h.store.get(id) : h.store.list(50).find((x) => !['done', 'cancelled'].includes(x.stage) && !(implement && x.kind))
    if (!r) throw new Error(id ? `no run ${id}` : 'no active run')
    return r
  }
  /** `ardhan review-preview|review-post [RUN]`: a review run; without an id the newest one that has a draft. */
  const reviewRunOf = (id) => {
    const r = id ? h.store.get(id) : h.store.list(50).find((x) => x.kind === 'review' && x.review)
    if (!r) throw new Error(id ? `no run ${id}` : 'no review yet')
    if (r.kind === 'audit') h.engine.notAReview(r, 'post')
    if (r.kind !== 'review') throw new Error(`run ${r.id} is not a review`)
    return r
  }
  /** `--with RUN`: the run it links to (checked before a run is made), and the link on both sides once it is. */
  const withRun = a.flags.with && cmd !== 'review' ? runOf(a.flags.with) : null // for `review`, --with is DIR!N (a paired MR)
  const link = (id) => {
    if (!withRun) return
    h.store.update(id, (x) => { x.linked = [withRun.id] })
    h.store.update(withRun.id, (x) => { x.linked = [...new Set([...(x.linked ?? []), id])] })
  }
  /** One non-blocking line, in plain text or (with --json) on stderr. */
  const warn = (w) => { if (w) { if (a.flags.json) process.stderr.write(`${w}\n`); else out(w) } }
  /** One non-blocking line when this repo's run will stay local-only (no known code host and no `forge` setting). A --json caller gets it on stderr. */
  const warnLocalOnly = async (repo) => {
    const cfg = projectConfig(repo)
    const url = (await git(h.run, repo, ['remote', 'get-url', 'origin'])).stdout.trim()
    warn(localOnlyWarning(url, cfg.forge, resolve(ardhanHome(), 'projects', `${basename(repo)}.json`))) // resolved: ARDHAN_HOME may be relative
    warn(await orcaHiddenWarning({ config: h.config, run: h.run, repo })) // null (no Orca call) unless "orca": true
  }
  /** `ardhan start|resume RUN`: the spec must be approved; one executor at a time (the run's lock). Returns the exit code. */
  const startOrResume = async (cmd, id, say = out) => {
    let r = runOf(id, { implement: true })
    if (r.kind === 'audit') notForAgents()
    // a paused audit goes on from the start; every other resume of one, and a note, is refused
    const audit = r.kind === 'audit' && cmd === 'resume' && r.stage === 'paused' && !a.flags.note
    if (!audit) h.engine.notAReview(r, a.flags.note ? 'add a note to' : cmd)
    if (!audit && (!r.approval || r.approval.sha256 !== r.spec?.sha256)) throw new Error('the spec is not approved (or changed since): approve it first')
    if (engineAlive(r) && r.executor.pid !== process.pid) throw new Error(`run ${r.id} is already running (pid ${r.executor.pid})`) // a run from before the lock existed
    const lock = takeLock(r.id) // before anything changes: a second start/resume must not touch a running run
    let undo // what a resume took off the record (the wait on the main chat, the preview...): put back when the background launch fails
    try {
      if (cmd === 'resume' && a.flags.sha !== undefined) { // a click on the page: the run must still be at the stop it showed
        r = h.store.get(r.id)
        const now = decisionOf(r, engineGone(r))
        if (now?.action !== 'resume' || now.sha !== a.flags.sha) throw new Error(CHANGED)
      }
      if (cmd === 'start' && r.history.length) throw new Error(`run ${r.id} already started: use ardhan resume ${r.id}`)
      if (cmd === 'start' && h.store.get(r.id).stage === 'cancelled') throw new Error(`run ${r.id} was stopped: it does not start (ardhan resume ${r.id} goes on with it)`) // a stop beats a start that raced it
      if (cmd === 'resume' && engineGone(r)) { // the record still says it works: a crash or a restart ended the engine
        h.store.update(r.id, (x) => pauseRecord(x, 'interrupted'))
        r = h.store.get(r.id)
      }
      if (cmd === 'resume') {
        // A waiting run (ready, ship, or held for the main chat's real test) resumes with a note, or when its branch got commits after it was
        // verified: it checks and reviews them. A done run resumes only when its MR is still open and its branch moved.
        const waiting = r.stage === 'ready' || r.stage === 'ship' || waitsOnMainChat(r)
        const reopened = r.stage === 'done' && (await h.engine.mrState(r)) === 'opened'
        // a done run's branch is read without making its worktree: a refused resume leaves no folder behind
        const tip = reopened && r.worktree ? (await h.engine.branchTip(r, r.worktree)).sha : null
        const verifiedHead = r.ready?.head ?? r.mainChat?.head
        const moved = reopened ? tip && r.ready?.head && tip !== r.ready.head : waiting && verifiedHead && r.worktree?.path && (await head(h.run, r.worktree.path)) !== verifiedHead
        if (!moved && !(waiting && a.flags.note) && !['paused', 'blocked', 'cancelled'].includes(r.stage)) throw new Error(`run ${r.id} is ${r.stage}${waitsOnMainChat(r) ? ' (waiting on the main chat)' : ''}: only a paused, blocked or stopped run resumes (or a ready run with commits added after it was verified). New scope on its MR: ardhan run --continue ${r.id} "goal"`)
        if (waiting && a.flags.note) out(`A note only repairs against the approved spec. New scope needs: ardhan run --continue ${r.id} "goal"`)
        if (reopened) await h.engine.worktree(r.id) // a removed worktree is made again
        const note = a.flags.note && { fp: `note:${Date.now()}`, text: `The user says: ${a.flags.note}` }
        if (a.flags.note) h.store.update(r.id, (x) => { x.corrections = [...(x.corrections ?? []), { kind: 'note', text: String(a.flags.note).slice(0, 500), stage: x.stage, at: Date.now() }] })
        if (r.stage === 'blocked' || r.stage === 'cancelled') h.engine.retryTasks(r.id, note) // team run: its unmerged tasks get fresh attempts too
        const was = h.store.get(r.id)
        undo = Object.fromEntries(['mainChat', 'shipPreview', 'shipPreparedAt', 'outcome', 'blocked', 'pendingItems', 'corrections', 'execStartedAt'].map((k) => [k, was[k]]))
        h.store.update(r.id, (x) => {
          x.execStartedAt = Date.now() // a fresh time budget
          if (x.stage !== 'paused') freshAttempts(x) // fresh attempts after the user looked
          delete x.shipPreview // the head it showed is not the head that comes out of this round
          delete x.shipPreparedAt
          delete x.mainChat // the wait is over: this round's end decides again
          if (note) x.pendingItems = [...(x.pendingItems ?? []), note]
          delete x.blocked
          x.outcome = null
        })
      }
      if (cmd === 'start') await warnLocalOnly(r.repo)
      let started
      try { started = await launch(h, h.store.get(r.id), a.flags.foreground, lock) } catch (e) {
        // no executor took over (the log could not be opened...): the run is as it was, so a retry or proof-report finds it waiting
        if (undo && !a.flags.foreground) h.store.update(r.id, (x) => { for (const [k, v] of Object.entries(undo)) { if (v === undefined) delete x[k]; else x[k] = v } })
        throw e
      }
      if (a.flags.foreground) { say(statusText(started)); return succeeded(started) ? 0 : 4 }
      say(`Run ${r.id} ${cmd === 'start' ? 'started' : 'resumed'} in the background (pid ${started.executor.pid}). Follow it: ardhan status ${r.id}, log ${join(hostHome(), 'logs', `${r.id}.log`)}`)
      return 0
    } finally { releaseLock(lock) } // no-op once a background executor owns it
  }
  /** One step of the queue. Each run is started by the command a user would type, with its host and all its checks; one that fails keeps its place. */
  const queueTick = async () => {
    let lock
    try { lock = takeLock('queue') } catch { return } // another tick is at work
    try {
      const plan = queuePlan(h.store.list(Infinity), { provider: h.roles().implementer?.provider })
      for (const r of plan.drop) h.store.update(r.id, (x) => { delete x.queue })
      for (const r of plan.interrupted) {
        h.store.update(r.id, (x) => {
          pauseRecord(x, 'interrupted')
          x.queue.restarts = (x.queue.restarts ?? 0) + 1
        })
      }
      for (const { id } of plan.start) {
        const r = h.store.get(id)
        if (!r.queue || !isQueued(r)) continue // stopped or started by hand meanwhile
        const res = await h.run([process.execPath, SELF, r.stage === 'approve' ? 'start' : 'resume', id, '--host', r.host ?? h.host], { timeoutMs: 300_000 })
        h.store.update(id, (x) => { if (x.queue) { if (res.code === 0) delete x.queue.error; else x.queue.error = (res.stderr || res.stdout).trim().split('\n')[0].slice(0, 200) } })
      }
    } finally { releaseLock(lock) }
  }
  /**
   * A planned run (stage approve) either goes on by itself or asks. No open question and `auto`: the spec is approved with the
   * command as the quote, and the run starts. Open questions: print only them, numbered; `questionsShownAt` is set and `shownAt`
   * is not, so the hook still blocks `approve`. No open question and not `auto`: print the spec and wait for the user's yes.
   */
  const settle = async (id, { auto, quote, repo }) => {
    const f = h.store.get(id)
    if (f.stage !== 'approve') throw new Error(`run ${id} is ${f.stage}, not at approve (it was stopped or changed while it was planned)`)
    const pack = { run: f.id, sha256: f.spec.sha256, spec: f.spec.text, assumptions: f.assumptions ?? [], questions: f.questions ?? [] }
    if (pack.questions.length) {
      h.store.update(id, (x) => { x.questionsShownAt = Date.now(); delete x.shownAt })
      if (a.flags.json) json({ run: pack.run, questions: pack.questions }) // the spec is not shown yet: its sha cannot be approved from here
      else {
        out(pack.questions.map((q, i) => `${i + 1}. ${q}`).join('\n'))
        process.stderr.write(`Run ${id} waits for the answers: ardhan run --answer ${id} -- "<the user's words>"\n`)
      }
      return 0
    }
    if (!auto) {
      shown(id)
      h.store.update(id, (x) => { delete x.questionsShownAt })
      if (a.flags.json) json(pack)
      else out(`Next: say yes to start, or tell me what to change.\n\n${specView(f)}`)
      await warnLocalOnly(repo)
      return 0
    }
    h.engine.approveSpec(id, { sha256: f.spec.sha256, quote, at: Date.now(), host: h.host }) // refuses a run that was stopped meanwhile
    const started = []
    const code = await startOrResume('start', id, (s) => started.push(s)) // the launch comes first: nothing says "started" before it worked
    const say = a.flags.json ? (s) => process.stderr.write(`${s}\n`) : out // --json: stdout is the JSON alone
    if (a.flags.json) json({ ...pack, started: true })
    else {
      const sources = pack.assumptions.map((x) => `- ${x.text} — source: ${x.source}`).join('\n')
      say(`Run ${id} — no open question: started without a yes. Stop it with /ardhan stop ${id}.\n\nSpec (sha ${f.spec.sha256.slice(0, 12)}):\n\n${f.spec.text}${f.tasks ? `\n\nTasks:\n${f.tasks.map(taskLine).join('\n')}` : ''}${sources ? `\n\nAssumptions (with their sources):\n${sources}` : ''}`)
    }
    started.forEach((l) => say(l))
    return code
  }
  /** The answer's own check: the run waits at approve on questions that were shown. Throws; one place for the early look and the claim. */
  const waitingForAnswer = (r) => {
    h.engine.notAReview(r, 'answer')
    if (r.approval) throw new Error(`run ${r.id} is already approved: there is nothing to answer`)
    if (r.stage !== 'approve') throw new Error(`run ${r.id} is ${r.stage}, not waiting at approve: there is nothing to answer`)
    if (!r.questionsShownAt || !r.questions?.length) throw new Error(`run ${r.id} did not ask any question: nothing to answer`)
  }
  /**
   * `--background`: the same command in a process of its own. Returns once it says it claimed the questions; when it ends first,
   * throws what it wrote to the run's log.
   */
  const answerInBackground = async (id) => {
    const end = argv.indexOf('--') // after it, `--background` is the user's text
    const same = argv.filter((w, i) => (end >= 0 && i >= end) || !/^--background(=|$)/.test(w))
    const from = existsSync(logFile(id)) ? statSync(logFile(id)).size : 0
    const child = detached(same, id, { ipc: true })
    const code = await new Promise((resolve, reject) => {
      child.on('message', (m) => { if (m === 'claimed') resolve(null) })
      child.on('error', reject)
      child.on('close', (c) => resolve(c ?? 1)) // after its messages
    })
    if (code === null) {
      if (child.connected) child.disconnect()
      child.unref()
      out(`Answer accepted for ${id}: Ardhan plans it again, also when this page or terminal is gone. Follow it: ardhan status ${id}`)
      return 0
    }
    const said = readFileSync(logFile(id)).subarray(from).toString('utf8').trim()
    const at = said.lastIndexOf('ardhan: ')
    throw new Error((at >= 0 ? said.slice(at + 'ardhan: '.length) : said.slice(-600)) || `the planning of run ${id} ended with code ${code} before it started: see ${logFile(id)}`)
  }
  /**
   * `ardhan run --answer RUN "words"`: the user's answer to the questions a run waits on; plans the same run again, then settles it.
   * The answer first claims the questions it answers (under the run's lock: stage approve → plan, `questionsShownAt` taken), so a
   * second answer to the same questions is refused and cannot plan from the old goal; a stop during the planning stays a stop.
   * The re-plan gets the run's earlier spec as context (engine.plan), so what only a spec file said survives.
   */
  const answerRun = async () => {
    const id = a.flags.answer
    if (!id) throw new Error('--answer needs the run id: ardhan run --answer RUN -- "the user\'s words"')
    const words = rest.join(' ')
    const r = runOf(id)
    waitingForAnswer(r)
    if (!words.trim()) throw new Error(`--answer needs the user's words: ardhan run --answer ${r.id} -- "the user's words"`)
    if (a.flags.background) return answerInBackground(r.id)
    let t // a ticket run reads its ticket again, before anything changes: the planner sees the ticket as it is now
    if (r.ticket) {
      const config = projectConfig(r.repo)
      const remote = (await git(h.run, r.repo, ['remote', 'get-url', 'origin'])).stdout.trim()
      t = await readTicket(r.ticket.url, { run: h.run, remote, tracker: config.tracker, cwd: r.repo })
      if (t.error) { out(t.error); return 1 }
    }
    const token = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    let was, shownAt, ref
    h.store.update(r.id, (x) => { // the claim: it throws (nothing written) when another answer, an approval or a stop got here first
      // a click on the page (--sha): these must be the questions it showed, not ones another answer left since
      if (a.flags.sha !== undefined && decisionOf(x)?.sha !== a.flags.sha) throw new Error(CHANGED)
      waitingForAnswer(x)
      was = x.goal; shownAt = x.questionsShownAt; ref = x.ticket?.ref
      const numbered = x.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')
      x.goal = `${was}\n\nDECIDED BY THE USER (their answers to the open questions; they are decisions, not assumptions):\nQuestions:\n${numbered}\nTheir words:\n${words}`
      x.stage = 'plan'; x.stageAt = Date.now(); x.answering = token
      delete x.questionsShownAt
    })
    process.send?.('claimed', () => {}) // a --background parent waits for this; when it is gone, there is nobody to tell
    try { await h.engine.plan(r.id, null, undefined, t) } catch (e) {
      // the same questions wait and the same spec stays; a run that was stopped (or is no longer ours) is left as it is
      h.store.update(r.id, (x) => { if (x.stage === 'plan' && x.answering === token) { x.goal = was; x.stage = 'approve'; x.questionsShownAt = shownAt; delete x.answering } })
      throw e
    }
    h.store.update(r.id, (x) => { delete x.answering })
    return settle(r.id, { auto: !a.flags['no-auto'], quote: `/ardhan run ${ref ?? was.split('\n\nDECIDED BY THE USER')[0]}`, repo: r.repo })
  }
  switch (cmd) {
    case 'run': case 'plan': case 'ticket': { // `plan` is `run --no-auto`, `ticket REF` is `run REF`: hidden, kept for old callers
      if (cmd === 'run' && Object.hasOwn(a.flags, 'answer')) return answerRun()
      const text = rest.join(' ').trim()
      if (!text) throw new Error('run needs a goal or a ticket reference: ardhan run "goal" | ardhan run #12')
      const repo = await toplevel(h.run, resolve(a.flags.repo ?? process.cwd()))
      if (!repo) throw new Error(`${a.flags.repo ?? process.cwd()} is not inside a git repository`)
      // --continue RUN: a follow-up phase on that run's branch and MR (checked before a run is made)
      let earlier = null
      if (Object.hasOwn(a.flags, 'continue')) {
        if (!a.flags.continue) throw new Error('--continue needs the run id of the earlier phase: ardhan run --continue RUN "goal"')
        earlier = runOf(a.flags.continue)
        h.engine.notAReview(earlier, 'continue')
        if (!earlier.worktree?.branch || !earlier.mr?.url) throw new Error(`run ${earlier.id} has no branch and MR to continue (a local-only run cannot be continued): plan a new change instead`)
        if (earlier.repo !== repo) throw new Error(`run ${earlier.id} is in ${earlier.repo}, not ${repo}: give --repo ${earlier.repo}`)
      }
      // A lone word that is shaped like a ticket reference (a number, #12, a link, a ticket key) is a ticket, read with the user's own
      // logins: if it cannot be read, the tracker's error comes back and nothing is planned. Anything else is the goal.
      const config = projectConfig(repo)
      const remote = (await git(h.run, repo, ['remote', 'get-url', 'origin'])).stdout.trim()
      const isRef = cmd === 'ticket' || looksLikeRef(text)
      let t = null
      if (isRef) {
        if (config.error) throw new Error(`project settings: ${config.error}`)
        t = await readTicket(text, { run: h.run, remote, tracker: config.tracker, cwd: repo })
        if (t.error) { out(t.error); return 1 }
      }
      let given = null // the user's own spec file: checked before a run is made, so a refused file leaves no run behind
      if (a.flags['spec-file']) {
        const file = readFileSync(resolve(a.flags['spec-file']), 'utf8')
        if (!file.includes('## Acceptance criteria')) throw new Error('the spec file needs a "## Acceptance criteria" section')
        const sec = specSections(file) // an assumption with no source becomes a question, before the sha
        const tasks = tasksOf(sec.text) // throws, listing every problem
        checkSpec(sec.text) // the same checks as a planner's spec: a bad Base or Branch, a bad Regression test or Real test section is refused before approval
        given = { sec, tasks }
      }
      const r = h.store.save(newRun(h.store, { sessionId: a.flags.session ?? `${h.host}:cli`, repo, goal: t ? ticketGoal(t) : text, ...(t && { ticket: t }), ...(earlier && { name: nameBaseOf(h.store, earlier) }) }))
      const mrForge = remote && forgeOf(remote) // the forge the MR goes to; a ticket of another forge cannot be closed by it
      // a spec of this session shown in the last 30 minutes and never approved: this plan replaces it, a correction to learn from
      const rejected = !t && h.store.list(20).find((x) => x.id !== r.id && x.repo === repo && x.sessionId === r.sessionId && x.stage === 'approve' && !x.approval && x.shownAt > Date.now() - 30 * 60_000)
      h.store.update(r.id, (x) => {
        x.host = h.host
        if (earlier) x.continues = earlier.id
        if (rejected) x.corrections = [{ kind: 'replan', from: rejected.spec?.title ?? rejected.goal, text, at: Date.now() }]
        if (t) x.ticket = { kind: t.kind, ref: t.ref, url: t.url, number: t.number, title: t.title.slice(0, 200), labels: t.labels, milestone: t.milestone ?? null, ...(remote && mrForge !== t.kind && { closes: false }) }
      })
      link(r.id)
      if (given) {
        const { sec, tasks } = given
        const title = (/^#\s+(.+)$/m.exec(sec.text)?.[1] ?? r.goal).trim().slice(0, 100)
        h.store.update(r.id, (x) => { x.stage = 'approve'; x.spec = { title, text: sec.text, sha256: sha256(sec.text) }; x.criteria = parseCriteria(sec.text); x.assumptions = sec.assumptions; x.questions = sec.questions; if (tasks.length) x.tasks = tasks })
      } else if (a.flags['skip-plan']) {
        const body = `# ${r.goal.split('\n')[0].slice(0, 80)}\n## Goal\n${r.goal}\n## Acceptance criteria\n- [ ] AC1: the goal above works and is covered by a test\n## Scope\n- In: what the goal needs\n`
        h.store.update(r.id, (x) => { x.stage = 'approve'; x.spec = { title: r.goal.slice(0, 80), text: body, sha256: sha256(body) }; x.criteria = parseCriteria(body); x.assumptions = []; x.questions = [] })
      } else {
        await h.engine.plan(r.id, null, undefined, t ?? undefined)
      }
      // `plan` and `--skip-plan` (a made-up spec: no planner looked for answers) are the manual path: the spec waits for the user's yes
      return settle(r.id, { auto: cmd !== 'plan' && !a.flags['no-auto'] && !a.flags['skip-plan'], quote: `/ardhan run ${text}`, repo })
    }
    case 'approve': {
      const r = runOf(rest[0], { implement: true })
      const sha = String(a.flags.sha ?? '')
      if (!r.spec) throw new Error('nothing to approve: no spec yet')
      if (sha.length < 12 || !r.spec.sha256.startsWith(sha.toLowerCase())) throw new Error(`--sha must be the first 12+ characters of the spec the user saw (${r.spec.sha256.slice(0, 12)}); the spec may have changed`)
      if (r.questions?.length) throw new Error(`run ${r.id} has ${r.questions.length} open question(s): they are answered with ardhan run --answer ${r.id} -- "the user's words", and only then is the spec shown and approved`)
      // In a hooked session the hook took the yes and its note from the user's own message (approvalFrom): an agent's --quote is not
      // the user's word. Without a hook (a terminal) the --quote is the user's: its first line is the quote, the rest the note.
      const quote = r.approvalFrom ? r.approvalFrom.quote : String(a.flags.quote ?? '(approved in chat)')
      const note = r.approvalFrom ? r.approvalFrom.note : noteOf(quote) // what the user wrote beyond the yes: the implementer reads it
      h.engine.approveSpec(r.id, { sha256: r.spec.sha256, quote: firstLine(quote) || '(approved in chat)', ...(note && { note }), at: Date.now(), host: h.host })
      h.store.update(r.id, (x) => { delete x.approvalFrom })
      out(`Approved ${r.id} at sha ${r.spec.sha256.slice(0, 12)}. Start it with: ardhan start ${r.id} (or ardhan queue ${r.id})`)
      return 0
    }
    case 'start': case 'resume': return startOrResume(cmd, rest[0])
    case 'queue': {
      const task = io.queueTask ?? queueTask(h.run, SELF)
      const what = rest[0]
      if (what === 'on' || what === 'off') {
        await task[what]()
        out(what === 'on' ? 'The queue moves by itself now: a background task looks every minute while you are signed in. ardhan queue off removes it.' : 'The background task is removed. Queued runs keep their place and wait.')
        return 0
      }
      if (what === 'tick') { await queueTick(); return 0 }
      if (what) {
        const r = runOf(what, { implement: true })
        if (!r.queue && !canQueue(r)) throw new Error(`run ${r.id} is ${r.stage}${r.approval ? '' : ' and not approved'}: the queue takes an approved run that has not started, or one paused by a usage limit`)
        h.store.update(r.id, (x) => { x.queue ??= { at: Date.now() } })
        await queueTick()
      }
      const lines = h.store.list(Infinity).filter((r) => r.queue).sort((x, y) => x.queue.at - y.queue.at)
        .map((r) => `${r.id} · ${basename(r.repo)} · ${isQueued(r) ? 'waits' : r.stage}${isQueued(r) && r.paused?.resetAt ? ` for the limit reset, ${clockDay(r.paused.resetAt)}` : ''}${r.queue.error ? ` · could not start: ${r.queue.error}` : ''}`)
      out(lines.join('\n') || 'The queue is empty.')
      if (!(await task.isOn())) out('The background task is off, so nothing starts by itself: ardhan queue on')
      return 0
    }
    case '_exec': {
      const lock = join(hostHome(), 'locks', `${rest[0]}.lock`) // taken by the process that started this one
      try {
        if (h.store.get(rest[0])?.kind === 'audit') await claimAudit(h, rest[0])
        const done = await execute(h, rest[0])
        return succeeded(done) ? 0 : 4
      } finally { releaseLock(lock) }
    }
    case 'status': {
      if (!rest[0] && !h.store.list(1).length) { out('No runs yet.'); return 0 }
      const r = rest[0] ? runOf(rest[0]) : h.store.list(1)[0]
      if (a.flags.json) json(summary(r))
      else out(statusView(r, { now: Date.now(), history: h.store.list(200) }).join('\n'))
      return 0
    }
    case 'board': { // the one data source of `ardhan ui` and the Hermes dashboard tab
      await h.engine.settleWaitingRuns() // a waiting run whose MR was merged or closed, or that a follow-up took over, is done
      // The Hermes dashboard forwards this whole JSON. runs[] holds the panel data (planner questions, the MR description, local
      // paths) and plans[] the plan pills: only the loopback page shows them, so the CLI's output names its fields.
      const { at, needsYou, running, recent } = board(h.store)
      json({ at, needsYou, running, recent })
      return 0
    }
    case 'usage': { // read-only report over the run records
      const days = a.flags.days === undefined ? undefined : Number(a.flags.days)
      if (days !== undefined && !(days > 0)) throw new Error(`bad --days ${a.flags.days}`)
      const rep = usageReport(h.store.list(Infinity), { days })
      if (a.flags.json) json(rep)
      else out(usageText(rep, { days }))
      return 0
    }
    case 'ui': {
      const port = a.flags.port === undefined ? 7311 : Number(a.flags.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port ${a.flags.port}`)
      const { startUi } = await import('../src/ui-server.js') // on 127.0.0.1 only
      // a click on the page runs the same commands as a yes in the chat, with all their checks. `--host` goes first: all after `--` is text
      const cli = (...args) => h.run([process.execPath, SELF, '--host', h.host, ...args], { timeoutMs: 1_800_000 })
      const quote = ['--quote', 'Clicked in the Ardhan page in Orca']
      const command = {
        pause: ({ run }) => cli('stop', run, '--pause'),
        cancel: ({ run }) => cli('stop', run),
        resume: ({ run, sha, text }) => cli('resume', run, '--sha', sha, ...(text ? [`--note=${text}`] : [])), // `=`: a note may start with `--`
        answer: ({ run, sha, text }) => cli('run', '--answer', run, '--sha', sha, '--background', '--', text),
        post: ({ run, sha }) => cli('review-post', run, '--sha', sha, ...quote),
        ship: ({ run, sha }) => cli('ship', run, '--head', h.store.get(run).shipPreview.head, '--preview', sha, ...quote),
        approve: async ({ run, sha }) => {
          const queue = await (io.queueTask ?? queueTask(h.run, SELF)).isOn()
          h.store.update(run, (x) => { delete x.approvalFrom }) // an unused chat yes must not be recorded as the words of this click
          const r = await cli('approve', run, '--sha', sha, ...quote)
          return r.code === 0 ? cli(queue ? 'queue' : 'start', run) : r
        },
      }
      const act = async (decision) => {
        const r = await command[decision.action](decision)
        return { ok: r.code === 0, text: ((r.code !== 0 && r.stderr.trim()) || r.stdout.trim()).slice(-600) }
      }
      // the worker writes its secret as the first line of stdin: read beside the start, never before it. A run's own agent
      // (ARDHAN_ROLE) never decides for the user, so a board it starts gets no secret; hook.js refuses the command too
      let told
      const secret = a.flags['until-stdin-ends'] && !process.env.ARDHAN_ROLE ? new Promise((resolve) => { told = resolve }) : undefined
      try {
        const server = await startUi({ store: h.store, port, act, secret, usage: h.usage, settle: () => h.engine.settleWaitingRuns() })
        out(`Ardhan board: http://localhost:${server.address().port}/ (Ctrl-C to stop)`)
        // only once it listens: a port that is taken must still exit. An end that came earlier is still delivered.
        if (a.flags['until-stdin-ends']) {
          const end = () => process.exit(0)
          let first = ''
          process.stdin.on('end', end).on('error', end).on('data', (d) => {
            if (first === null) return
            first += d
            const at = first.indexOf('\n')
            if (at < 0 && first.length <= 200) return
            told?.(at < 0 ? undefined : first.slice(0, at).trim())
            first = null
          })
        }
      } catch (e) {
        if (e.code !== 'EADDRINUSE') throw e
        out(`Port ${port} is taken. Use: ardhan ui --port <other>`)
        return 1
      }
      return 0 // the listening server keeps the process alive
    }
    case 'list': {
      const runs = h.store.list(Number(a.flags.limit ?? 20))
      if (a.flags.json) json(runs.map(summary))
      else out(runs.map((r) => `${r.id}  ${r.stage.padEnd(10)} ${r.spec?.title ?? r.goal.split('\n')[0].slice(0, 70)}`).join('\n') || 'No runs yet.')
      return 0
    }
    case 'follow': {
      // One line per event until the run ends; a "still on step N" line after `--every` seconds of quiet (default 300).
      const id = runOf(rest[0]).id
      const every = Number(a.flags.every ?? 300) * 1000
      const poll = Number(a.flags.poll ?? 3) * 1000
      let prev
      let lastOut = Date.now()
      for (;;) {
        const r = h.store.get(id)
        const lines = followLines(prev, r)
        if (lines.length) { lines.forEach((l) => out(l)); lastOut = Date.now() } else if (Date.now() - lastOut >= every) { out(nowLine(r)); lastOut = Date.now() }
        if (isEnd(r)) {
          const draft = reviewDraftAtEnd(r, h.store) // a finished review: the draft itself follows the end line
          if (draft) out(draft)
          return succeeded(r) || (r.kind === 'resolve' && r.stage === 'done') ? 0 : 4
        }
        prev = r
        await new Promise((res) => setTimeout(res, poll))
      }
    }
    case 'stop': {
      const r = runOf(rest[0])
      const running = () => engineAlive(h.store.get(r.id))
      const pause = Boolean(a.flags.pause)
      if (pause && (r.kind || !running())) throw new Error(`run ${r.id} is not working now: there is nothing to pause`)
      h.store.update(r.id, (x) => {
        delete x.queue // the queue must not take the stop for a crash
        if (!pause) x.corrections = [...(x.corrections ?? []), { kind: 'stop', stage: x.stage, at: Date.now() }] // the retro of the stopped run learns from it
      })
      if (running()) {
        // Windows gives a process no signal it could act on: the engine is ended from outside, with the agents it started, and its end is recorded here
        const fromOutside = process.platform === 'win32'
        if (fromOutside) await endTree(r.executor.pid)
        else process.kill(r.executor.pid, 'SIGTERM')
        if (pause) {
          for (let i = 0; i < 1200 && running(); i++) await new Promise((res) => setTimeout(res, 50)) // it saves its work first
          if (running()) throw new Error(`run ${r.id} is still stopping: look again in a minute (ardhan status ${r.id})`)
          let paused = false
          h.store.update(r.id, (x) => { if (!x.executor.endedAt || x.stage === 'cancelled') { pauseRecord(x, 'user'); paused = true } })
          out(paused ? `Paused ${r.id}. Go on with it: ardhan resume ${r.id}` : `Run ${r.id} ended before the pause: it is ${h.store.get(r.id).stage}.`)
          return 0
        }
        if (fromOutside && !r.kind && !h.store.get(r.id).executor.endedAt) {
          h.store.update(r.id, (x) => pauseRecord(x, 'user')) // ends the open steps and agents
          await h.engine.stop(r.id, 'cancelled', 'stopped by you')
          h.store.update(r.id, (x) => { delete x.paused })
        }
        out(r.kind === 'audit' ? `Stopping audit ${r.id}.` : `Stopping run ${r.id}. Its worktree is kept: ${r.worktree?.path ?? '(none yet)'}`)
        if (r.kind !== 'audit' && !(fromOutside && r.kind)) return 0
        // an executor killed before it listens for the signal marks nothing: wait for it, and mark a silent death here
        for (let i = 0; i < 300 && running(); i++) await new Promise((res) => setTimeout(res, 50))
        if (running() || h.store.get(r.id).executor.endedAt) return 0
      }
      const lock = r.kind === 'audit' ? takeLock(r.id) : null // a resume that starts now must not lose its clone
      try {
        const left = h.engine.auditCleanup(r.id).error // what a dead executor left
        // a ready or ship run too: ardhan clean then removes its worktree; a stopped run is not shipped or posted on an earlier yes
        h.store.update(r.id, (x) => { if (x.stage !== 'done') { x.stage = 'cancelled'; for (const k of ['shipPreparedAt', 'shipShownAt', 'reviewPreparedAt', 'reviewShownAt']) delete x[k] } })
        out(`Run ${r.id} is not running; marked stopped.${left ? ` ${left}` : ''}`)
      } finally { if (lock) releaseLock(lock) }
      return 0
    }
    case 'ship-preview': {
      const id = runOf(rest[0], { implement: true }).id
      const p = await h.engine.shipPreview(id, { reviewer: a.flags.reviewer, noReviewer: a.flags['no-reviewer'] })
      shown(id, 'shipShownAt') // the guard checks a ship against this, not the spec's shownAt
      if (a.flags.json) json(p)
      else {
        const files = Math.max(0, p.stat.split('\n').filter(Boolean).length - 1) // `git diff --stat` ends with a summary line
        const commits = p.commits.split('\n').filter(Boolean).length
        // no reviewer: a yes now could only fail, so none is asked for until the user has named a login
        const next = p.reviewer || p.noReviewer
          ? `Next: say yes to mark the MR ready (${commits} commits, ${files} files); then the host runs ardhan ship ${id} --head ${p.head.slice(0, 12)} --preview ${p.id.slice(0, 12)}.\n\nShow this to the user and ask "Mark the MR ready?" (head ${p.head.slice(0, 12)}, preview ${p.id.slice(0, 12)}):`
          : `Next: no reviewer yet, so do not ask for a yes. Ask the user which login should review, or whether the MR needs none (a solo repo), then run ardhan ship-preview ${id} with --reviewer <login> or --no-reviewer, show that preview and ask "Mark the MR ready?" after it. mr.reviewer in the project settings sets one for good (a login, or none).\n\nShow this to the user (head ${p.head.slice(0, 12)}):`
        out(`${next}\n\nMR: ${p.mrUrl ?? '(none yet, it is created on ship)'}\nBranch: ${p.branch} → ${p.remote ?? '(no remote)'}\nTitle: ${p.title}\n${reviewerLine(p)}\n${descriptionLine(p)}\n${proofWarning(p, join(proofDir(id), 'mr-section.md'))}\n\nCommits:\n${p.commits}\n\nFiles:\n${p.stat}\n\nMR description:\n${p.body}`)
      }
      return 0
    }
    case 'ship': {
      const r = runOf(rest[0], { implement: true })
      h.engine.notAReview(r, 'ship')
      if (waitsOnMainChat(r)) throw new Error(WAITS_ON_MAIN_CHAT(r)) // before the preview guard: it names the step that moves the run on
      const head = String(a.flags.head ?? '')
      const preview = String(a.flags.preview ?? '')
      if (!r.shipPreview) throw new Error('run ardhan ship-preview first and show it to the user')
      if (head.length < 12 || !r.shipPreview.head.startsWith(head)) throw new Error(`--head must be the first 12+ characters of the commit the user approved (${r.shipPreview.head.slice(0, 12)})`)
      // the yes is for the preview the user read: a newer one (another session: other proof or reviewer) at the same head is a different one
      if (preview.length < 12 || !r.shipPreview.id?.startsWith(preview)) throw new Error(`--preview must be the first 12+ characters of the id of the preview the user approved (now ${r.shipPreview.id?.slice(0, 12) ?? 'none'}); if it differs, a newer preview replaced theirs: run ardhan ship-preview, show it and ask again`)
      const done = await h.engine.ship(r.id, { head: r.shipPreview.head, preview: r.shipPreview.id, quote: a.flags.quote ?? '(approved in chat)' }, { reviewer: a.flags.reviewer, noReviewer: a.flags['no-reviewer'] })
      out(`MR ready: ${done.ship.prUrl ?? done.worktree.branch}\nReviewer: ${done.ship.reviewer ?? 'none (--no-reviewer)'}`)
      return 0
    }
    case 'proof-preview': case 'proof': {
      // The proof is a file the user made from a real test; only its path and sha256 are kept. The hook allows `proof` only after
      // the user's yes to what `proof-preview` showed, so `proof` re-reads the file and refuses anything that differs from the preview.
      if (!rest[0]) throw new Error(`${cmd} needs the run id: ardhan ${cmd} RUN --file F --note TEXT`) // the guard checks that run, so it is never guessed
      const r = runOf(rest[0], { implement: true })
      h.engine.notAReview(r, 'attach a proof to')
      const note = String(a.flags.note ?? '').trim()
      if (!a.flags.file || !note) throw new Error(`${cmd} needs --file FILE and --note TEXT (what the proof shows)`)
      const path = resolve(a.flags.file)
      let bytes
      try { bytes = readFileSync(path) } catch (e) { throw new Error(`cannot read the proof file ${path}: ${e.code ?? e.message}`) }
      const wt = r.worktree
      let tip = ''
      if (wt?.path && !wt.removed && existsSync(wt.path)) tip = await head(h.run, wt.path)
      else { // a cleaned worktree: its branch tip, and a failed lookup is no head at all
        const t = await git(h.run, r.repo, ['rev-parse', '--verify', '-q', `refs/heads/${wt?.branch}`])
        tip = t.code === 0 ? t.stdout.trim() : ''
      }
      if (!tip) throw new Error(`run ${r.id} has no commit to tie the proof to`)
      const seen = { path, sha256: createHash('sha256').update(bytes).digest('hex'), head: tip, note }
      if (cmd === 'proof-preview') {
        h.store.update(r.id, (x) => { x.proofShownAt = Date.now(); x.proofShown = seen })
        out(`Next: show this to the user and ask "Attach this proof to the reviews?", then run: ardhan proof ${r.id} --file ${JSON.stringify(path)} --note ${JSON.stringify(note)}\n\nProof file: ${path}\nsha256: ${seen.sha256}\nHead: ${tip}\nNote: ${note}`)
        return 0
      }
      if (!r.proofShown || !r.proofShownAt) throw new Error('run ardhan proof-preview first and show it to the user')
      for (const k of ['path', 'sha256', 'head', 'note']) if (r.proofShown[k] !== seen[k]) throw new Error(`the proof ${k} changed since the preview (${r.proofShown[k]} → ${seen[k]}); run ardhan proof-preview again and show it to the user`)
      h.store.update(r.id, (x) => { x.proofs = [...(x.proofs ?? []), { ...seen, at: Date.now() }]; delete x.proofShown; delete x.proofShownAt }) // one yes attaches one proof
      out(`Proof attached to ${r.id}: ${path} (sha256 ${seen.sha256.slice(0, 12)}, head ${tip.slice(0, 12)}). The next review reads it: ardhan resume ${r.id} --note "..." starts one.`)
      return 0
    }
    case 'proof-report': {
      // A viewer for the agent's real-test evidence: it reads a manifest and writes files in the proof folder, nothing else (no network, no upload).
      // A run with a tester is also where its real-test cases are recorded: see `gated` below.
      let r = runOf(rest[0], { implement: true })
      h.engine.notAReview(r, 'make a proof report for')
      const dir = proofDir(r.id)
      mkdirSync(dir, { recursive: true })
      if (!a.flags.manifest) { out(`Proof folder: ${dir}\nSave the screenshots, JSON and recordings there, write the manifest, then run: ardhan proof-report ${r.id} --manifest FILE`); return 0 }
      let manifest
      try { manifest = JSON.parse(readFileSync(resolve(a.flags.manifest), 'utf8')) } catch (e) { throw new Error(`cannot read the manifest ${resolve(a.flags.manifest)}: ${e.code ?? e.message}`) }
      // A run with a tester: its executor (or a resume) decides the proof of its head, so the run's lock is taken first, the order the executor
      // keeps (it holds the run and waits for the proof folder), and the run is read again once it is ours. Busy: nothing is written.
      let runLock
      if (r.tester) {
        if (alive(r.executor?.pid) && !r.executor.endedAt) throw new Error(`run ${r.id} is running (pid ${r.executor.pid}): its executor writes the proof. Record the cases after it ends`)
        try { runLock = takeLock(r.id) } catch (e) {
          if (e.code) throw e // a real fs error (permissions...), not a live holder
          throw new Error(`${e.message}. Its executor or a resume writes the proof: record the cases after it ends`)
        }
      }
      try {
        if (runLock) r = h.store.get(r.id)
        const header = { id: r.id, mrUrl: r.mr?.url, head: r.ready?.head ?? r.mainChat?.head ?? r.verified?.head, date: new Date().toISOString().slice(0, 10) }
        header.security = securityTable(r.security, header.head)
        // One writer per proof folder: a second proof-report on it would race the first one's atomic writes and videos.
        let lock
        try { lock = takeLock(`${r.id}.proof`) } catch (e) {
          if (e.code) throw e // a real fs error (permissions...), not a live holder
          let pid
          try { pid = parseInt(readFileSync(lockPath(`${r.id}.proof`), 'utf8'), 10) } catch { /* released just now */ }
          throw new Error(`the proof folder ${dir} is being written by another process${pid ? ` (pid ${pid})` : ''}; wait for it to finish, then run proof-report again`)
        }
        try {
          // `gated`: a tester-backed run that waits on the main chat or is READY. Its report decides READY, so it must give a result for every
          // real-test case once (nothing missing, repeated or not asked: matchReport), and it becomes the run's manifest <proof>/manifest.json,
          // which the tester reads back when the run resumes. A run in another stage keeps the plain report.
          const gated = Boolean(r.tester) && (waitsOnMainChat(r) || ['ready', 'ship'].includes(r.stage))
          const cases = gated ? realTestCases(r.spec?.text) : []
          const matched = gated ? matchReport(manifest, cases) : null
          if (matched?.problems.length) throw new Error(`the report does not match the ${cases.length} real-test case(s) of run ${r.id}: ${matched.problems.slice(0, 6).join('; ')}. Report every case once, as in ${join(dir, 'manifest.json')}`)
          const done = await proofReport({ manifest, dir, header, run: h.run })
          // READY's counts follow the report just rendered for this head
          if (header.head) {
            const n = { pass: 0, fail: 0, 'not-run': 0 }
            for (const c of matched ? matched.rows.values() : manifest.flows.flatMap((f) => f.cases ?? [])) if (c?.status in n) n[c.status] += 1
            if (matched) atomicWrite(join(dir, 'manifest.json'), `${JSON.stringify(canonicalManifest(matched.rows, cases), null, 2)}\n`)
            h.store.update(r.id, (x) => {
              x.proofCounts = { head: header.head, ...n }
              // the tester's per-case state follows what the main chat recorded: a later round keeps a pass and repairs a fail instead of running it again
              if (matched) for (const c of cases) if (x.tester?.cases?.[c.key]) x.tester.cases[c.key].status = matched.rows.get(c.key).status
            })
          }
          out([`Report: ${done.index}`, `MR section: ${done.mrSection}`, ...done.notes].join('\n'))
          // A tester-backed run: with 0 not-run and 0 fail it goes to READY (its preview and message with it); with cases open it waits, READY
          // withdrawn when it had it. The engine checks the run, its head and the branch again (settleProof).
          let after = h.store.get(r.id)
          let settled = {}
          if (gated) { settled = await h.engine.settleProof(r.id, header.head); after = settled.run }
          // the MR's proof text changed, so the stored preview is stale: it goes first, then a new one is prepared (the stage stays).
          // A failure leaves the report and READY as they are and no preview at all: ship needs a valid new one (ardhan ship-preview).
          if (['ready', 'ship'].includes(after.stage) && settled.why !== 'ready') {
            const asked = after.shipPreview?.reviewerFrom === 'asked' ? { reviewer: after.shipPreview.reviewer, noReviewer: after.shipPreview.noReviewer } : {} // the user's own choice stays
            h.store.update(r.id, (x) => { delete x.shipPreview; delete x.shipPreparedAt; delete x.shipShownAt })
            try { await h.engine.shipPreview(r.id, { prepare: true, ...asked }) } catch (e) { warn(`ship preview not prepared again, the old one is withdrawn: ${e.message}`) }
          }
          const at = String(header.head ?? '').slice(0, 10)
          const again = `ardhan proof-report ${r.id} --manifest ${resolve(a.flags.manifest)}`
          if (settled.why === 'ready') {
            out(followLines(r, after).filter((l) => l.includes('✅ READY')).join('\n'))
            if (settled.previewError) out(`ship preview not prepared: ${settled.previewError}. Make it: ardhan ship-preview ${r.id}`)
          } else if (settled.why === 'reopened') {
            out(`This report reopens cases: READY is withdrawn, with its ship preview. The run waits on the main chat at ${at}.`)
          }
          if (waitsOnMainChat(after)) {
            const c = testerCounts(after)
            const open = after.mainChat.cases ?? []
            if (c['not-run']) out(`${c['not-run']} real-test case(s) still not run${open.length ? ` (${open.slice(0, 5).join(', ')}${open.length > 5 ? ', …' : ''})` : ''}: run them, then ${again} again`)
            if (c.fail) out(`${c.fail} case(s) failed at ${at}: ${c['not-run'] ? 'after that, fix' : 'fix'} them, then ardhan resume ${r.id} --note "…"`)
            if (!c['not-run'] && !c.fail) {
              if (settled.why === 'moved') out(`All cases are recorded for ${at}, but the branch has commits after it, so the run stays waiting: ardhan resume ${r.id} --note \"verify the new commits\" checks them`)
              else if (settled.why === 'executor') out(`All cases are recorded, but the run's executor (pid ${after.executor?.pid}) still holds it. Run ${again} again once it ends`)
              else out(`All cases are recorded, but the run changed while the report was written (ardhan status ${r.id}). Run ${again} again`)
            }
          }
        } finally { releaseLock(lock) }
      } finally { if (runLock) releaseLock(runLock) }
      return 0
    }
    case 'audit': { // on demand only: the hook asks for a message of the user, and an Ardhan agent never starts one
      notForAgents()
      // everything that would fail the audit is told before a run exists
      const dir = resolve(a.flags.repo ?? '.')
      const own = { env: NO_GIT_SELECTORS } // --repo names the repository, not an inherited GIT_DIR
      const repo = await toplevel(h.run, dir, own)
      if (!repo) throw new Error(`not a git repository: ${dir}`)
      const docs = rest.map((p) => resolve(p))
      for (const doc of docs) {
        try {
          if (!statSync(doc).isFile()) throw new Error('not a file')
          accessSync(doc, fsConstants.R_OK)
        } catch (e) { throw new Error(`not a readable file: ${doc} (${e.code ?? e.message})`) }
      }
      if ((await git(h.run, repo, ['remote', 'get-url', 'origin'], own)).code !== 0) throw new Error(`${repo} has no origin remote: an audit reads the base branch from it`)
      // listed from outside the repo: a plugin enabled for this checkout alone is not there in the audit's clone
      const problem = await auditProblem(h.run, h.config.exe?.claude ?? 'claude', ardhanHome())
      if (problem) throw new Error(problem)
      out(AUDIT_COST)
      const r = h.store.save(newRun(h.store, { sessionId: a.flags.session ?? `${h.host}:cli`, repo, goal: `Codebase audit: ${basename(repo)}`, name: `audit-${basename(repo)}` }))
      h.store.update(r.id, (x) => { x.host = h.host; x.kind = 'audit'; x.audit = { docs } })
      const lock = takeLock(r.id)
      try {
        const started = await launch(h, h.store.get(r.id), a.flags.foreground, lock)
        if (a.flags.foreground) { out(statusText(started)); return succeeded(started) ? 0 : 4 }
        out(`Audit ${r.id} started in the background (pid ${started.executor.pid}). Follow it: ardhan follow ${r.id}, log ${join(hostHome(), 'logs', `${r.id}.log`)}`)
        return 0
      } finally { releaseLock(lock) }
    }
    case 'review': {
      const ref = rest.join(' ').trim()
      if (!ref) throw new Error('review needs an MR: !20, 20, #20, a GitLab MR URL or a GitHub PR URL')
      const parsed = parseMrRef(ref)
      if (parsed.error) throw new Error(parsed.error)
      const withs = [] // --with DIR!N, repeated: paired MRs of other repositories (parseArgs keeps only the last --with)
      argv.forEach((w, i) => { if (w === '--with' || w.startsWith('--with=')) withs.push(w === '--with' ? argv[i + 1] : w.slice(7)) })
      const pairs = []
      for (const w of withs) {
        const m = /^(.+)!(\d{1,9})$/.exec(String(w ?? ''))
        const dir = m && await toplevel(h.run, resolve(m[1]))
        if (!dir) throw new Error(`--with needs DIR!N (a git folder and an MR number), got ${JSON.stringify(w)}`)
        pairs.push({ dir, iid: Number(m[2]) })
      }
      const found = await findReviewRepo(h, parsed, { repo: a.flags.repo })
      if (found.cloned) out(`No local clone of ${parsed.host}/${parsed.project} was found: ${found.how === 'cloned' ? 'cloned it read-only' : 'reusing its read-only clone'} in ${found.dir}`)
      const r = h.store.save(newRun(h.store, { sessionId: a.flags.session ?? `${h.host}:cli`, repo: found.dir, goal: `Review ${ref}`.slice(0, 200), name: `${basename(found.dir)}-review-${parsed.iid}` }))
      h.store.update(r.id, (x) => { x.host = h.host; x.kind = 'review'; x.stage = 'review'; x.reviewOf = { iid: parsed.iid, ref, ...(parsed.forge && { forge: parsed.forge }), ...(pairs.length && { with: pairs }) } })
      const lock = takeLock(r.id)
      try {
        const started = await launch(h, h.store.get(r.id), a.flags.foreground, lock)
        if (a.flags.foreground) { out(`${statusText(started)}\nNext: ardhan review-preview ${r.id}`); return started.stage === 'ready' ? 0 : 4 }
        out(`Review ${r.id} started in the background (pid ${started.executor.pid}). Follow it: ardhan follow ${r.id}, log ${join(hostHome(), 'logs', `${r.id}.log`)}`)
        return 0
      } finally { releaseLock(lock) }
    }
    case 'review-preview': {
      const r = reviewRunOf(rest[0])
      const saved = r.review && loadReview(r.id)
      if (!saved) throw new Error(`run ${r.id} has no review draft yet (it is ${r.stage}): ardhan follow ${r.id}`)
      h.store.update(r.id, (x) => { x.reviewShownAt = Date.now(); x.reviewShownSha256 = saved.sha256 }) // the post guard checks the user's yes against this, and /ardhan review yes posts exactly this draft
      if (a.flags.json) json({ run: r.id, sha256: saved.sha256, markdown: saved.markdown })
      else out(reviewPreviewText(r, saved))
      return 0
    }
    case 'review-post': {
      if (!rest[0]) throw new Error('review-post needs the run id: ardhan review-post RUN --sha SHA') // the guard checks that run's draft, so the run is never guessed
      reviewRunOf(rest[0])
      // The run's lock from the checks to the last write: a second one on this run would read the same draft and posted notes,
      // and post the same or another subset beside this one.
      const lock = takeLock(rest[0])
      try {
        const r = reviewRunOf(rest[0]) // read again under the lock
        const saved = r.review && loadReview(r.id)
        if (!saved) throw new Error(`run ${r.id} has no review draft yet (it is ${r.stage})`)
        if (r.stage === 'done') throw new Error(`the review of ${r.id} was posted already`)
        if (r.stage !== 'ready') throw new Error(`run ${r.id} is ${r.stage}, not a finished review`)
        if (!r.reviewShownAt && !r.reviewPreparedAt) throw new Error('run ardhan review-preview first and show the draft to the user') // READY prepares the draft: the hook then takes one yes that names the run
        const sha = String(a.flags.sha ?? '').toLowerCase()
        if (sha.length < 12 || !saved.sha256.startsWith(sha)) throw new Error(`--sha must be the first 12+ characters of the draft the user saw (${saved.sha256.slice(0, 12)}); the draft may have changed`)
        if (draftMarkdown(saved.rendered) !== saved.markdown) throw new Error('the draft text and its data differ (the file was edited): run the review again')
        // --only H1,M3: post just those threads (checked before any forge call); a retry skips what is posted already
        const only = 'only' in a.flags ? [...new Set(String(a.flags.only ?? '').split(',').map((s) => s.trim()).filter(Boolean))] : undefined
        const valid = saved.rendered.threads.map((t) => t.id)
        if (only) {
          const unknown = only.filter((id) => !valid.includes(id))
          if (!only.length || unknown.length) throw new Error(`${only.length ? `--only names no such thread: ${unknown.join(', ')}` : '--only is empty'}; valid ids: ${valid.join(', ') || 'none'}. Nothing was posted`)
        }
        const chosen = only ? saved.rendered.threads.filter((t) => only.includes(t.id)) : saved.rendered.threads
        // A retry after a partial post is bound to the first choice: another subset would close the run and call a thread that is on the MR "left out".
        const ids = chosen.map((t) => t.id)
        const earlier = r.postSelection ?? valid // a partial post from before --only was all of them
        if (Object.keys(r.posted ?? {}).length && (earlier.length !== ids.length || ids.some((id) => !earlier.includes(id)))) throw new Error(`part of this review is on the MR already: run the same command again with ${earlier.length === valid.length ? 'no --only' : `--only ${earlier.join(',')}`}. Nothing was posted`)
        h.store.update(r.id, (x) => { x.postSelection = ids })
        const res = await postReview(h.run, r.mr.forge, { cwd: r.repo, iid: r.mr.iid, mr: saved.mr, rendered: { ...saved.rendered, threads: chosen }, done: r.posted ?? {},
          onPosted: (k, v) => h.store.update(r.id, (x) => { (x.posted ??= {})[k] = v }) }) // each note is recorded as it goes up: a retry posts only the rest
        if (!res.ok) throw new Error(`posting stopped: ${res.error}. Already posted: ${Object.keys(res.posted).join(', ') || 'nothing'}. Run the same command again to post the rest.`)
        h.store.update(r.id, (x) => { x.review.posted = { at: Date.now(), sha256: saved.sha256, quote: a.flags.quote ?? '(approved in chat)', ...(only && { only }) } })
        const done = h.engine.stage(r.id, 'done', { outcome: 'DONE' })
        const threads = Object.keys(res.posted).filter((k) => k !== 'review')
        h.engine.log(done, `review posted${only ? ` (${only.join(', ')} only)` : ''}: ${r.mr.url}`)
        const what = r.mr.forge === 'gitlab' ? `${threads.length} thread(s), ${threads.filter((k) => res.posted[k].inline).length} inline` : `one review with ${res.posted.review?.inline.length ?? 0} inline comment(s) out of ${chosen.length} thread(s)`
        const subset = only ? ` Only some findings: posted ${only.length} of ${valid.length} threads (${only.join(', ')}); left out: ${valid.filter((id) => !only.includes(id)).join(', ') || 'none'}.` : ''
        out(saved.rendered.threads.length ? `Review posted on ${r.mr.url}: ${what}.${subset} The verdict and summary stay in the local draft.` : `Nothing to post on ${r.mr.url}: the review has no findings, so no thread. The verdict stays in the local draft.`)
        return 0
      } finally { releaseLock(lock) }
    }
    case 'resolve': {
      // one run per MR: the REF given, else every open MR the user opened in this repo that conflicts with its target branch
      const ref = rest.join(' ').trim()
      const targets = []
      if (ref) {
        const parsed = parseMrRef(ref)
        if (parsed.error) throw new Error(parsed.error)
        const found = await findReviewRepo(h, parsed, { repo: a.flags.repo, clone: false }) // the merge is pushed from the user's own clone
        targets.push({ repo: found.dir, iid: parsed.iid, forge: parsed.forge, ref })
      } else {
        const repo = await toplevel(h.run, resolve(a.flags.repo ?? process.cwd()))
        if (!repo) throw new Error(`${a.flags.repo ?? process.cwd()} is not inside a git repository`)
        const forge = repoForge((await git(h.run, repo, ['remote', 'get-url', 'origin'])).stdout.trim(), projectConfig(repo).forge)
        if (!forge) throw new Error('origin is not on a known code host (GitLab, GitHub); a self-hosted GitLab needs "forge": "gitlab" in the project settings')
        const list = await listMyOpenMrs(h.run, forge, { cwd: repo })
        if (!list.ok) throw new Error(`could not list your open MRs: ${list.error}`)
        if (!list.mrs.length) { out(`You have no open MRs in ${repo}.`); return 0 }
        out(`Your open MRs in ${repo}:`)
        for (const mr of list.mrs) {
          const line = `  !${mr.iid} ${mr.title.slice(0, 70)}`
          if (mr.fork) { out(`${line} — from a fork, skipped`); continue }
          let c
          try { c = await h.engine.conflictsOf(repo, forge, mr) } catch (e) { out(`${line} — not checked: ${e.message}`); continue }
          out(`${line} — ${c.files.length ? `conflicts in ${c.files.join(', ')}` : 'no conflicts'}`)
          if (c.files.length) targets.push({ repo, iid: mr.iid, forge, ref: `!${mr.iid}` })
        }
        if (!targets.length) { out('Nothing to resolve.'); return 0 }
      }
      let code = 0
      for (const t of targets) {
        const r = h.store.save(newRun(h.store, { sessionId: a.flags.session ?? `${h.host}:cli`, repo: t.repo, goal: `Resolve the conflicts of ${t.ref}`.slice(0, 200), name: `${basename(t.repo)}-resolve-${t.iid}` }))
        h.store.update(r.id, (x) => { x.host = h.host; x.kind = 'resolve'; x.stage = 'implement'; x.resolveOf = { iid: t.iid, ref: t.ref, ...(t.forge && { forge: t.forge }) } })
        const lock = takeLock(r.id)
        try {
          const started = await launch(h, h.store.get(r.id), a.flags.foreground, lock)
          if (a.flags.foreground) { out(statusText(started)); if (started.stage !== 'done') code = 4 } else out(`Resolve ${r.id} (${t.ref}) started in the background (pid ${started.executor.pid}). Follow it: ardhan follow ${r.id}, log ${join(hostHome(), 'logs', `${r.id}.log`)}`)
        } finally { releaseLock(lock) }
      }
      return code
    }
    case 'resolve-preview': {
      const r = rest[0] ? h.store.get(rest[0]) : h.store.list(50).find((x) => x.kind === 'resolve' && x.stage === 'ready')
      if (!r) throw new Error(rest[0] ? `no run ${rest[0]}` : 'no resolved merge waits for a push')
      if (r.kind !== 'resolve') throw new Error(`run ${r.id} is not a resolve run`)
      if (r.stage !== 'ready') throw new Error(`run ${r.id} is ${r.stage}: only a merge whose checks failed waits for a push`)
      h.store.update(r.id, (x) => { x.resolveShownAt = Date.now() }) // the push guard checks the user's yes against this
      out(resolvePreviewText(h.store.get(r.id)))
      return 0
    }
    case 'resolve-push': {
      if (!rest[0]) throw new Error('resolve-push needs the run id: ardhan resolve-push RUN --head SHA') // the guard checks that run, so it is never guessed
      const r = h.store.get(rest[0])
      if (!r) throw new Error(`no run ${rest[0]}`)
      if (r.kind !== 'resolve') throw new Error(`run ${r.id} is not a resolve run`)
      if (r.stage !== 'ready') throw new Error(`run ${r.id} is ${r.stage}, not a merge that waits for a push`)
      if (!r.resolveShownAt) throw new Error('run ardhan resolve-preview first and show it to the user')
      const head = String(a.flags.head ?? '').toLowerCase()
      if (head.length < 12 || !r.ready?.head?.startsWith(head)) throw new Error(`--head must be the first 12+ characters of the merge the user saw (${String(r.ready?.head).slice(0, 12)})`)
      const done = await h.engine.resolvePush(r.id, { head, quote: a.flags.quote ?? '(approved in chat)' })
      out(`Pushed the merge to ${done.resolve.sourceBranch}: ${done.mr?.url ?? ''}`.trim())
      return 0
    }
    case 'models': {
      const roles = h.roles()
      const lines = Object.entries(roles).map(([role, x]) => `${role.padEnd(20)} ${x.error ? `✗ ${x.error}` : `${x.provider}/${x.model} · effort ${DEFAULT_EFFORT[role] ?? 'default'}`}  [${h.config.roles?.[role] ?? DEFAULT_ROLES[role]}]`)
      const st = h.engine.style({ repo: process.cwd() })
      out(`${lines.join('\n')}\nhost: ${h.host} · catalog: ${h.catalogSource}\nstyle: rtk ${st.rtk ? st.rtkVersion : 'off (not found)'} · caveman ${st.caveman || 'off'} · ponytail ${st.ponytail ? 'on' : 'off'}`)
      return 0
    }
    case 'clean': {
      const repo = a.flags.repo ? await toplevel(h.run, resolve(a.flags.repo)) : null
      out((await h.engine.cleanFinished({ repo })).join('\n') || 'No finished worktrees to clean.')
      const old = await prune(h)
      if (old) out(`Removed ${old} temporary ${old === 1 ? 'entry' : 'entries'} idle for over 24 hours.`)
      return 0
    }
    case 'self': {
      if (rest[0] === 'revert') { out(await revertFix(h, String(rest[1] ?? ''))); return 0 }
      if (rest[0]) throw new Error('usage: ardhan self [revert ID]')
      const list = loadLessons(SELF_LESSONS)
      if (a.flags.json) json(list)
      else {
        let why = h.config.selfImprove === true ? '' : SELF_OFF
        if (!why) try { privatePattern() } catch (e) { why = `No self-fix starts: ${e.message}.` }
        out(`${selfView(list)}${why && `\n${why}`}`)
      }
      return 0
    }
    case 'self-fix': { // started by startSelfFix only; the host hook refuses it from a chat agent
      if (h.config.selfImprove !== true) { out(SELF_OFF); return 0 }
      const issue = nextIssue(loadLessons(SELF_LESSONS))
      if (!issue || issue.id !== rest[0]) { out(`Issue ${rest[0]} is not the one due now (ardhan self).`); return 0 }
      let pattern
      try { pattern = privatePattern(h.store.list(Infinity)) } catch (e) { out(`No self-fix: ${e.message}.`); return 0 }
      let lock
      try { lock = takeLock('self-fix') } catch { out('A self-fix is already running.'); return 0 }
      let runId = null
      try {
        const r = h.store.save(newRun(h.store, { sessionId: `${h.host}:self`, repo: SELF_REPO, goal: selfGoal(issue, pattern) }))
        runId = r.id
        const base = await h.engine.baseBranch(r) // the default branch, never what the local checkout happens to be on
        h.store.update(r.id, (x) => { x.host = h.host; x.self = { issue: issue.id }; x.base = base })
        updateLesson(SELF_LESSONS, issue.id, (l) => { l.fix = { ...l.fix, runId: r.id, startedAt: Date.now() } })
        await h.engine.plan(r.id, null, undefined)
        const f = h.store.get(r.id)
        h.engine.approveSpec(f.id, { sha256: f.spec.sha256, quote: `self-improve: Ardhan issue ${issue.id} (automatic, selfImprove)`, at: Date.now(), host: h.host })
        await execute(h, f.id)
        const res = await landFix(h, f.id)
        out(res.landed ? `Self-fix ${f.id} landed at ${res.head.slice(0, 10)}.` : `Self-fix ${f.id} not landed: ${res.reason}`)
        return res.landed ? 0 : 4
      } catch (e) {
        updateLesson(SELF_LESSONS, issue.id, (l) => { l.fix = { ...l.fix, runId, failed: String(e.message).slice(0, 200), at: Date.now(), attempts: (l.fix?.attempts ?? 0) + 1 } })
        throw e
      } finally { releaseLock(lock) }
    }
    case 'lessons': {
      const repo = await toplevel(h.run, resolve(a.flags.repo ?? process.cwd()))
      if (!repo) throw new Error(`${a.flags.repo ?? process.cwd()} is not inside a git repository`)
      if (a.flags.clear) out(`Cleared ${clearLessons(repo)} lesson(s) for ${repo}.`)
      else if (a.flags.remove !== undefined) {
        if (!removeLesson(repo, String(a.flags.remove))) throw new Error(`no lesson ${a.flags.remove} for ${repo} (ardhan lessons --repo ${repo})`)
        out(`Removed lesson ${a.flags.remove}.`)
      } else {
        const list = loadLessons(repo)
        if (a.flags.json) json(list)
        else out(list.map((l) => `${l.id}  ${String(l.hits).padStart(2)}  ${l.kind.padEnd(7)}  ${l.text}`).join('\n') || `No lessons yet for ${repo}.`)
      }
      return 0
    }
    default:
      throw new Error(`unknown command ${cmd} (ardhan help)`)
  }
}

// realpath: `~/.local/bin/ardhan` is a symlink to this file, and argv[1] keeps the link's path
const isMain = () => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === SELF } catch { return false } }
if (isMain()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (e) => { process.stderr.write(`ardhan: ${e.message}\n`); process.exitCode = 2 })
}
