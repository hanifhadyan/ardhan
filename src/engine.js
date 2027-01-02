// The full run: plan → (approve) → worktree → implement → checks → review → repair ladder → READY → (approve) → ship.
// Every step is persisted in the run record (store.js) so the live view can show it and a run survives a restart.
import { createHash } from 'node:crypto'
import { basename, dirname, extname, join, isAbsolute, relative, resolve, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { createServer, connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { constants as fsConstants, openSync, fstatSync, readSync, closeSync, mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync, lstatSync, readlinkSync, realpathSync, renameSync, rmSync, copyFileSync, readdirSync, statSync } from 'node:fs'
import { alive, git, gitIdentity, NO_GIT_SELECTORS } from './proc.js'
import { AGENT_DIRS, DEFAULT_RISKY, detectChecks, homeProjectFile, appMapFile, levelOf, onlyTests, projectConfig, saveMrReviewer, hasTests, roundChecks, finalChecks, installCommand, jsWorkspace, installEnv, homeInstallScripts, skippedScriptHint, repoPrefs, repoPrefsPath } from './checks.js'
import { runChecks, checkItems, isConfigError } from './runner.js'
import { removeTree } from './temp.js'
import { testGroups, laneCheckouts, platformOf, porcelainDirty } from './parallel-test.js'
import { changes, head, fingerprint, depsStamp, depFolders, linkFolderDeps, linkStands, unlinkLink, unlinkDepLinks, ownFolder, depState, linkLeft, installBlocker, LOCKS, isWorkTree, addedLines, gitText, lineMap, DIFF_FLAGS, readConfined, linkedPart, plainHash, uncommittedHashes, treeStatus } from './repo.js'
import { securityGate, securityHits, securityTable, pushBlocker } from './security-checks.js'
import { runAgent, isQuotaError } from './agents.js'
import { READ_ONLY_ROLES, isUsageLimit, routeMismatch } from './cli-agents.js'
import { baseFailuresAt, regressionGate } from './loop.js'
import { implementerBrief, reviewPrompt, testerPrompt, debuggerBrief, plannerBrief, retroPrompt, handedList, REVIEW_SCHEMA, TESTER_SCHEMA, RETRO_SCHEMA } from './briefs.js'
import { factsOf, loadLessons, addLessons, SELF } from './lessons.js'
import { crossCheckRoute, DEFAULT_EFFORT } from './models.js'
import { ardhanHome, atomicWrite, parseCriteria, realTestCases, EDGE_CASES_QUESTION, specSections, parseBase, parseBranch, divergedAdvice, isBranchName, checkSpec, regressionTest, firstBaseOf } from './store.js'
import { endMessage, progressMessage } from './phone.js'
import { resolveStyle, rtkCompress, approxTokens } from './style.js'
import { runSkills, isUiPath } from './run-skills.js'
import { scopePaths } from './ticket.js'
import { tasksOf, ownsPath, nextTasks, teamStatus, ownedFiles } from './team.js'
import { repairLanes } from './parallel-repair.js'
import { forgeOf, repoForge, createDraft, updateBody, readBody, bodyHash, spliceSection, parseMrRef, markReady, addReviewer, addAssignee, currentUser, recentReviewers, localMediaPaths, mrBody, mergeGuide, openMinors, tooLong, mrTitle, readMr, mrKey, readCiStatus, readDiscussions, findPairedMrs, reviewTooLong, sameNit, BODY_MAX } from './forge.js'
import { moveTicket, commentTicket, assignTicket, readTicket, parseRef } from './tracker.js'
import { MR_REVIEW_SCHEMA, mrReviewPrompt, renderReview, ciRow, compareChecks, mergeCross, mergeFixed, mergeable, reconcilePrior, carryOutOfScope, countsOf, headline, saveReview, loadReview } from './review.js'
import { resolvePrompt, leftoverMarkers } from './resolve.js'
import { proofDir, proofReport, writeSecurity, checkManifest, redact, IMAGES, RECORDINGS, stepAtOk } from './proof-report.js'
import { takeLock, releaseLock } from './lock.js'
import { auditPrompt, readReports, parseReport, auditHeadline, AUDIT_RESTART } from './audit.js'
import { inside } from './orca.js'
import { mainChatSteps, testerCounts, waitsOnMainChat } from './follow.js'

/**
 * maxRunMinutes: wall clock for the whole run; agentTimeoutMinutes / stallMinutes: per agent (no output for that long
 * means it is stopped). A run never waits silently. maxEngineers: tasks of a team run that work at the same time.
 */
/**
 * A unit (the run, or one task) the user resumes after a block gets fresh attempts: the failure counts and the ladder
 * start over, and so does the round budget (`roundBase`: rounds before it do not count against maxRounds). Without the
 * new budget a run stopped at its round limit would stop again at once.
 */
export function freshAttempts(unit) {
  unit.counts = {}
  unit.ladder = { fingerprint: null, rung: 0 }
  unit.roundBase = (unit.history ?? []).length
}

export const RUN_DEFAULTS = Object.freeze({ maxRounds: 5, crossCheck: 'risky', gptMaxUsedPercent: 70, maxRunMinutes: 180, agentTimeoutMinutes: 45, stallMinutes: 10, maxEngineers: 3 })

const RETRO_TIMEOUT_MS = 2 * 60_000
/** The waits before an agent the Hermes gateway cut off is started again: one retry per entry. */
export const GATEWAY_WAITS = Object.freeze([30_000, 120_000])
const GATEWAY_NOTE = 'Note: an earlier attempt at this task was cut off. Read `git log` and `git status` first and go on from there.'
const LOCAL_ONLY = 'no origin on a known code host (GitLab, GitHub): this run stays local only, nothing is pushed'
const NO_COMMITS_YET = 'branch pushed; the draft MR opens at the first commit'
const NO_ASSIGNEE = 'the draft MR opens without an assignee: the forge did not say who you are'
const NO_REVIEWER = 'none' // mr.reviewer: ship adds no reviewer and does not ask for one
const BOTH_REVIEWER_FLAGS = '--reviewer and --no-reviewer cannot be used together'
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/ // a reviewer login from the user: no flag, no space

const SHA_RE = /^[0-9a-f]{40,64}$/
/** Which directory is at `path` now: device and inode (a link put in its place is another one). Throws when nothing is there. */
const dirId = (path) => { const s = lstatSync(path, { bigint: true }); return `${s.dev}:${s.ino}` }
const IMAGE_RE = /\.(?:png|jpe?g)$/i // a design image the goal names
const MAX_IMAGES = 20
/** A branch name that is safe to pass to git as one argument: an MR's branch names are written by others. */
const safeRef = isBranchName
/** The way on after commits by others reached the branch: a ready run needs a note to resume, and the new commits get checked and reviewed. */
const VERIFY_NEW_COMMITS = (runId) => `run ardhan resume ${runId} --note "verify the new commits", then /ardhan ship again`
/** Why a run that waits on the main chat is not shipped, and the step that moves it on (the cases it names are `mainChat.cases`). */
export const WAITS_ON_MAIN_CHAT = (run) => {
  const c = testerCounts(run)
  const keys = run.mainChat.cases ?? []
  const named = keys.length ? ` (${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''})` : ''
  const open = [c['not-run'] && `${c['not-run']} real-test cases not run${named}`, c.fail && `${c.fail} real-test case(s) failed`].filter(Boolean)
  return `run ${run.id} waits on the main chat: ${run.mainChat.movedTo ? mainChatSteps(run) : `${open.join(', ')}. Next: ${mainChatSteps(run)}`}`
}
const clip = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}\n[cut: ${String(s).length - n} more characters]` : String(s ?? ''))
// The value after a flag that names a secret (`--password x`, `--token=x`): the prose redactor knows `password: x`, not this form.
// The flag name must END in the secret word (`--db-pass`, `--auth-token`), optionally plus one tail: key, value, file or id (`--secret-key`, `--password-file`); `--passWithNoTests` is no secret flag.
// shortcut: long flags only (`-p x` is too ambiguous), upgrade when a short one leaks.
const SECRET_FLAG = /(--[\w-]*(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|auth|credentials?)(?:[-_]?(?:key|value|file|id))?)(?=[\s=])(\s+|=)("[^"]*"|'[^']*'|\S+)/gi
/** `s` with the values of secret-named flags and of credential text taken out (a command or a spawn error that is stored and sent to the phone). */
export const redactCommand = (s) => redact(String(s).replace(SECRET_FLAG, '$1$2<REDACTED>')).value

/** The ticket an MR description points at: the first issue / card URL the tracker reads, else `#N` after Closes, Fixes, Refs... (a `group/name#N` is another project's and is skipped). */
function ticketRefOf(text, { remote, tracker }) {
  const t = String(text ?? '')
  for (const [url] of t.matchAll(/https?:\/\/[^\s)>\]"']+/g)) if (!parseRef(url, { remote, tracker }).error) return url
  return /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|related to|ticket|issue)[:\s]+(#\d+)/i.exec(t)?.[1]
}

export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')

/** Escalation ladder per failure fingerprint: 1 repair, 2 debugger, 3 stronger model, 4 stop. */
export function rungFor(counts, items) {
  const worst = Math.max(0, ...items.map((it) => counts[it.fp] || 0))
  if (worst <= 1) return 'repair'
  if (worst === 2) return 'debug'
  if (worst === 3) return 'escalate'
  return 'stop'
}

/** Should the GPT cross-check run? Only when it is worth the scarce quota. */
export function wantsCrossCheck(mode, { level, lines, risky }) {
  if (mode === 'off') return false
  if (mode === 'always') return true
  return level >= 2 && (risky || lines >= 150) // 'risky' (default): risky paths or big changes only
}

/**
 * Should the implementer's round-1 brief carry the failure-path step? Same modes as the cross-check; in 'risky' mode the
 * spec's scope paths stand in for the diff, which is not known yet: 0 paths (no signal), 4 or more, or any risky path.
 */
export function wantsFailurePass(mode, paths, riskyPaths = DEFAULT_RISKY) {
  if (mode === 'off') return false
  if (mode === 'always') return true
  if (paths.length === 0 || paths.length >= 4) return true
  try { const re = new RegExp(riskyPaths, 'i'); return paths.some((p) => re.test(p)) } catch { return true }
}

/**
 * Full or follow-up review? A follow-up judges only the repair since the commit the unit was last reviewed at. It needs that
 * commit (`reviewedHead`), still an ancestor of HEAD (`ancestor`) and no tracked edit outside commits (`dirty`: paths). Whatever the
 * size of the repair (`repair`: levelOf of the diff since it) and whether or not it touches a risky path: a risky repair re-runs the
 * security reviewer on the repair diff, and the final whole-suite checks stay the safety net for unchanged code.
 * → { followUp: true, lines } | { followUp: false, reason }.
 */
export function reviewMode({ reviewedHead, ancestor, repair, dirty = [] }) {
  if (!reviewedHead) return { followUp: false, reason: 'first review' }
  if (!ancestor) return { followUp: false, reason: `the earlier review at ${reviewedHead.slice(0, 10)} is not in this branch any more` }
  if (dirty.length) return { followUp: false, reason: `tracked edits are not committed (${dirty[0]}), so the repair is not only commits` }
  return { followUp: true, lines: repair?.lines ?? 0 }
}

/**
 * A build that cannot run on a linked node_modules: Next/Turbopack refuses packages outside its root, and a module or a bin that does
 * not resolve through the link. The shell form is anchored per line (`sh: 1: vite: not found`), so other "not found" output is no match.
 * A real bad import also matches: it gets one real install and rerun (the gate only fires on a link), then fails as usual.
 */
export function needsRealDeps(output) {
  const text = String(output || '')
  return /installed globally rather than as a project dependency|files outside of the workspace root are not compiled|Filesystem root used for resolution/i.test(text)
    || /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve entry for package/.test(text)
    || /^\S*sh: (?:\d+: )?\S+: (?:command )?not found/m.test(text)
}

// what a tool that a linked package folder does not resolve prints: cmd for a missing bin, npx for a missing tsc
const FOLDER_TOOL_MISSING = /is not recognized as an internal or external command|not the tsc command/i

function setRepoPref(repo, patch) {
  let all = {}
  try { all = JSON.parse(readFileSync(repoPrefsPath(), 'utf8')) } catch { /* first write */ }
  all[repo] = { ...(all[repo] ?? {}), ...patch }
  mkdirSync(ardhanHome(), { recursive: true })
  writeFileSync(repoPrefsPath(), JSON.stringify(all, null, 2))
}

// Version of the check verdicts a run record stores (`baseFailures`, `regression`): older ones may come from installs that ran
// scripts, so they are checked again once. Bump it when what a verdict means changes.
const VERDICTS = 3

/**
 * What to say about a failed check while install scripts are off: its whole output shows a skipped script, else the hint its
 * worktree's install left (`installHint`). '' with scripts on.
 */
function scriptHint(result, repo, installHint = '') {
  return homeInstallScripts(repo) ? '' : skippedScriptHint(result.fullOutput ?? result.output, repo) || installHint
}

/**
 * Check items with a hint get it on their first line (BLOCKED shows only that line) and a log line.
 * shortcut: it cannot tell a skipped script from a node_modules linked from a checkout that ran them; upgrade when that misleads.
 */
function hintScripts(items, results, repo, installHint, log) {
  return items.map((i) => {
    const r = results.find((x) => x.status !== 'PASS' && x.status !== 'SKIP' && (x.name === (i.tests?.check ?? i.check) || i.fp === `check:${x.fp}`))
    const hint = r ? scriptHint(r, repo, installHint) : ''
    if (!hint) return i
    log(`check ${r.name}: ${hint}`)
    return { ...i, text: i.text.replace(/\n|$/, (m) => ` (${hint})${m}`) }
  })
}

/** A failure ignored as "already on the base" may be a skipped install script on both sides (they install alike): name the fix, or ''. */
function preexistingHint(results, preexisting, repo, installHint) {
  for (const r of results) {
    const hint = preexisting.includes(r.name) ? scriptHint(r, repo, installHint) : ''
    if (hint) return `${r.name}: ${hint}`
  }
  return ''
}

/** Remove a node_modules LINK only (never recurse through a junction into the main checkout's packages) → one was removed. */
function unlinkDeps(dir) {
  return depState(dir) === 'link' && unlinkLink(join(dir, 'node_modules'))
}

/** A role with no usable model (a bad override): the run is blocked before any agent of its stage starts. */
function needRoute(role, route) {
  if (!route || route.error) throw new Error(`no model for ${role}: ${route?.error ?? 'unresolved'} (try /ardhan models)`)
}

/** Source paths of files renamed since `ref` (a rename deletes its source, so a scope check must see it too). */
async function renameSources(run, cwd, ref) {
  const r = await git(run, cwd, ['diff', '--name-status', '-z', '-M', ref])
  // -z name-status: "M\0path\0" or "R100\0old\0new\0"
  const parts = r.stdout.split('\0')
  const out = []
  for (let i = 0; i < parts.length; i++) {
    if (/^R\d*$/.test(parts[i])) { out.push(parts[i + 1]); i += 2 } else i += 1
  }
  return out.filter((p) => p && !AGENT_DIRS.test(p))
}

/** The record that holds one unit's loop state: the run for key 'run', else that task's entry in run.tasks. */
function unitOf(run, key) {
  if (key === 'run') return run
  const t = run.tasks?.find((x) => x.id === key)
  if (!t) throw new Error(`no task ${key} in run ${run.id}`)
  return t
}

/**
 * A criterion the agent marked `met:false, not_run:true` (it is read-only and could not run a test) is met when a test
 * check passed on the reviewed tree. `gate`: { passed: PASS check results ({name, command}), head: short sha }.
 * A real defect has not_run false or missing, so it still fails. shortcut: any passing test check clears every
 * not_run criterion (criteria are not mapped to checks), upgrade when they are.
 */
function settleNotRun(report, gate) {
  if (!report?.criteria?.some((c) => !c.met && c.not_run === true) || !hasTests(gate.passed)) return report
  const names = gate.passed.map((c) => c.name).join(', ')
  return { ...report, criteria: report.criteria.map((c) => (!c.met && c.not_run === true
    ? { ...c, met: true, gate: true, evidence: `gate: ${names} passed at ${gate.head}; reviewer could not run: ${c.evidence}` } : c)) }
}

/** One CRITICAL/MAJOR/MINOR finding as the line a repairer, a follow-up reviewer or a note reads. */
const findingText = (f) => `[${f.severity}] ${f.title} (${f.file}${f.line ? `:${f.line}` : ''}). ${String(f.detail).slice(0, 600)}${f.fix ? ` Fix: ${String(f.fix).slice(0, 300)}` : ''}`

/** A recorded MINOR as a brief lists it; an older record has no `text`. */
const minorText = (f) => f.text ?? `[MINOR] ${f.title} (${f.file})`

/** `minors` ({ title, file, text, affects }) once each by file|title, the first one kept with the criteria of all; one naming none: unknown. */
function uniqueMinors(minors) {
  const kept = new Map()
  for (const m of minors) {
    const key = `${m.file}|${m.title}`
    const first = kept.get(key)
    const both = first && [first.affects, m.affects].every((a) => Array.isArray(a) && a.length)
    kept.set(key, first ? { ...first, affects: both ? [...first.affects, ...m.affects] : undefined } : m)
  }
  return [...kept.values()]
}

/**
 * The open MINORs a repairer also fixes, as items of `linkedAcs`. Every specialist record counts too: `openMinors` drops a UX nit
 * the UI reviewer also reported, and the criteria only that one names must not be lost.
 */
function minorItems(unit) {
  const specialists = Object.values(unit.specialists ?? {}).flatMap((s) => (s.findings ?? []).filter((f) => f.severity === 'MINOR'))
  return [...openMinors(unit), ...specialists].map((f) => ({ fp: 'minor', file: f.file && String(f.file), affects: f.affects }))
}

/**
 * The earlier MINORs ({ title, file, ... }) a reviewer still has open after a round, that it did not report again. `found`: everything it
 * reported now, at any severity. A full review was not told the earlier ones, so all of those stay open. A follow-up was told not to
 * review unchanged code again, so its silence keeps only one whose file is in `tree` and not in `repaired` (the paths changed since
 * that reviewer's last review) and that it did not report in other words; `repaired` null: a full review. A link is not in `tree`.
 */
function carryMinors(earlier, found, repaired, tree) {
  // a reviewer's file name as a repo path (`ui/./B.tsx` → `ui/B.tsx`); '' when it names nothing inside `tree`
  const path = (file) => {
    const rel = file ? relative(tree, resolve(tree, String(file))) : ''
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? '' : rel.split(sep).join('/')
  }
  const key = (f) => `${path(f.file) || f.file}|${f.title}`
  const reported = new Set(found.map(key))
  const unchanged = (m) => {
    const file = path(m.file)
    return Boolean(file) && !repaired.includes(file) && !linkedPart(tree, file.split('/')) && existsSync(join(tree, file))
      && !found.some((f) => path(f.file) === file && sameNit(f.title, m.title))
  }
  return earlier.filter((m) => !reported.has(key(m)) && (!repaired || unchanged(m)))
}

// ---------------------------------------------------------------- the tester's lane (the spec's `## Real test` cases)

const UI_SURFACE = /\b(?:ui|browser|screen|page|mobile|android|emulator|ios|iphone|ipad|website|web ?app)\b/i
/**
 * A case on a surface that shows the change in a window: a UI word, or a plain web or Android surface (`platformOf`). Going
 * to the web tester does not by itself make an HTTP, API or database case one.
 */
const windowed = (surface) => UI_SURFACE.test(surface) || platformOf(surface) !== null
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|[._-](?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]*$/i
const IMAGE_MEDIA = /\.(?:png|jpe?g|gif|webp)$/i

/**
 * Must the tester run one case again? `entry`: what the state keeps of it ({ status, head, surface }); `s`: the repair since its head
 * (`since` of reviewMode). A `not-run` case is left to the main chat, a failed one runs again; a passed one only when the repair changed
 * code it can show: any code file for a window surface, a non-UI code file for the rest. A docs- or test-only repair re-runs none.
 * `linked`: false when the repair worked on other ACs only (`linkedAcs`), so a passed case stays.
 */
function testerRerun(entry, s, linked) {
  if (!entry) return true
  if (entry.status === 'not-run') return false
  if (entry.status === 'fail' || !s?.ancestor) return true
  const code = shownCode(s)
  return linked && (windowed(entry.surface ?? '') ? code.length > 0 : code.some((p) => !isUiPath(p)))
}

/** The code files of the change `s` (`since` of reviewMode) that a real-test case can show: no docs, no tests. */
function shownCode(s) {
  // `levelOf` calls every .mdx documentation; one under app/, pages/, components/ or screens/ is a page the browser renders
  const pages = (s.paths ?? []).filter((p) => /\.mdx$/i.test(p) && isUiPath(p))
  return [...(s.repair?.code ?? []), ...pages].filter((p) => !TEST_PATH.test(p))
}

/**
 * What a repair is tied to, `{ ids, files }`, when every item is tied to ACs of the spec: an `ac:<AC>` or `test:<AC>:<n>` item by
 * its fingerprint, any other by the criteria its finding named (`affects`). Else null, and only the changed files decide what the
 * tester runs again. An id is compared as written: a case key (`AC2#1`) is not a criterion.
 * `files`: the files the findings name, outside which their tie does not hold; null without a finding.
 * `items`: everything the repairer was given, the open MINORs (`minorItems`) too.
 */
function linkedAcs(items, spec) {
  const known = new Set(parseCriteria(spec).map((c) => c.id))
  const ids = new Set()
  const files = new Set()
  let findings = false
  for (const i of items) {
    const m = /^(?:ac:(.+)|test:(.+):\d+)$/.exec(i.fp)
    const named = m ? [m[1] ?? m[2]] : i.affects
    if (!Array.isArray(named) || !named.length) return null
    for (const value of named) {
      const id = typeof value === 'string' ? value.trim().toUpperCase() : ''
      if (!known.has(id)) return null
      ids.add(id)
    }
    if (m) continue
    findings = true
    if (i.file) files.add(i.file.replace(/:\d.*$/, '').replace(/^\.\//, ''))
  }
  return ids.size ? { ids, files: findings ? files : null } : null
}

/**
 * The cases of a proof manifest by their spec key: the k-th case of an AC in the manifest is the k-th of that AC in `cases` (the cases the
 * manifest was written for, in their order), so a flow the tester renamed still matches. → Map key → manifest case.
 */
function keyedCases(manifest, cases) {
  const keys = {}
  for (const c of cases) (keys[idOf(c.id)] ??= []).push(c.key)
  const used = {}
  const out = new Map()
  for (const f of manifest?.flows ?? []) {
    for (const c of f?.cases ?? []) {
      const id = idOf(c?.criterion)
      const key = keys[id]?.[used[id] ?? 0]
      if (!key) continue
      used[id] = (used[id] ?? 0) + 1
      out.set(key, c)
    }
  }
  return out
}

/** Does the proof report accept this case as it is (its media files are there)? */
function entryUsable(entry, proof) {
  try { checkManifest({ flows: [{ name: 'kept', cases: [entry] }] }, proof); return true } catch { return false }
}

// a tester's manifest is its own text: only a string is a criterion or an input (anything else matches no case, and is never stringified)
const norm = (v) => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().toLowerCase()
const idOf = (v) => (typeof v === 'string' ? v : '').trim().toUpperCase().replace(/#\d+$/, '') // the brief lists a case as `AC1#2`: a tester that copies that key still names AC1
const EXPLICIT = /#\d+$/ // a criterion the tester numbered (`AC1#2`)
/**
 * The real path of `path`, also when it is not there: the nearest existing ancestor (or the target of a dangling link) is resolved
 * and the missing rest follows, so a missing file below a link to another folder is where the link leads. Any error but a missing
 * path (a loop, no permission) throws: it is not a missing file.
 */
function realOrNearest(path) {
  try { return realpathSync(path) } catch (e) {
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e
    const parent = dirname(path)
    if (parent === path) throw e
    let link = null
    try { if (lstatSync(path).isSymbolicLink()) link = readlinkSync(path) } catch (x) { if (x?.code !== 'ENOENT' && x?.code !== 'ENOTDIR') throw x }
    return link === null ? join(realOrNearest(parent), basename(path)) : realOrNearest(resolve(realOrNearest(parent), link))
  }
}
/** Is `path` below `root`? A `..` is a leading path component of the relative path, so a file named `..capture.json` is inside. */
const insideOf = (root, path) => { const rel = relative(root, path); return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel) }
const posix = (p) => p.split(sep).join('/')
/** Every media path a manifest names, as [owner, key]: a flow's `recording`, a step's `image`, a case media item's `path`; only strings. */
const mediaSlots = (manifest) => (Array.isArray(manifest?.flows) ? manifest.flows : []).flatMap((f) => [
  [f, 'recording'],
  ...(Array.isArray(f?.steps) ? f.steps : []).map((s) => [s, 'image']),
  ...(Array.isArray(f?.cases) ? f.cases : []).flatMap((c) => (Array.isArray(c?.media) ? c.media : []).map((m) => [m, 'path'])),
]).filter(([o, k]) => typeof o?.[k] === 'string')

/**
 * The cases of a tester's manifest matched to the cases it was asked, loosely: inside each AC id, first the case a tester numbered
 * as asked (criterion `AC1#2` pairs with asked key `AC1#2`), then the cases with the same input text, then the rest by order. A case
 * numbered `AC1#n` that did not pair in the first step (a repeat of a key, a number nobody asked) is an extra one: it fills no place.
 * The matched cases, as reported, are checked (checkManifest) before anything is replaced; then a matched case keeps its status and
 * gets the asked AC id as its criterion (the later rounds find it again by it); an asked case nobody matched becomes `not-run`; an
 * extra one is dropped (counted). Media of any reported case, an extra one too, outside its own evidence folder throws, and so does a
 * manifest in which nothing matched (no answer). A `pass` needs evidence: a non-empty image or video for a window surface, any file or a non-blank
 * `actual` text otherwise; one without becomes `not-run`. A second result for an asked case never hides the first one: beside a peer
 * (`lane`) any repeat throws, for a single tester a repeat that says `fail` where the kept one does not.
 * `done`: the cases whose result is already kept and so was not asked: an unnumbered report with the input of one fills no place either.
 * → { got: Map case key → manifest case, dropped: number of extras }.
 */
function matchCases(manifest, asked, evidence, proof, { lane, done = [] } = {}) {
  if (!Array.isArray(manifest?.flows)) throw new Error('its manifest must be {"flows": [...]}')
  // a flow or a case that is no object cannot name a case: it is an extra one
  const objects = manifest.flows.flatMap((f) => (Array.isArray(f?.cases) ? f.cases : []))
  const reported = objects.filter((c) => c && typeof c === 'object')
  const root = realpathSync(evidence)
  const base = realpathSync(proof)
  for (const c of reported) {
    for (const m of Array.isArray(c.media) ? c.media : []) {
      if (typeof m?.path !== 'string' || !m.path) continue // no path names no file: checkManifest refuses it in a matched case, an extra case is dropped
      let real
      try { real = realOrNearest(resolve(base, m.path)) } catch (e) { throw new Error(`its manifest names media that cannot be checked (${e?.code ?? 'error'})`) }
      if (!insideOf(root, real)) throw new Error('its manifest names media outside its own evidence folder')
    }
  }
  const crit = (c) => (typeof c.criterion === 'string' ? c.criterion.trim() : '')
  const paired = new Map() // asked key → its manifest case, as reported
  for (const id of new Set(asked.map((c) => idOf(c.id)))) {
    const want = asked.filter((c) => idOf(c.id) === id)
    let left = reported.filter((c) => idOf(c.criterion) === id)
    // first the case numbered as asked (`AC1#2`, as the brief lists it); what is numbered and still left (a repeat, an unasked number) fills no other place
    for (const w of want) { const i = left.findIndex((c) => crit(c).toUpperCase() === w.key.toUpperCase()); if (i >= 0) paired.set(w.key, left.splice(i, 1)[0]) }
    left = left.filter((c) => !EXPLICIT.test(crit(c)) && !done.some((d) => idOf(d.id) === id && norm(d.input) === norm(c.input)))
    for (const w of want) { if (paired.has(w.key)) continue; const i = left.findIndex((c) => typeof c.input === 'string' && norm(c.input) === norm(w.input)); if (i >= 0) paired.set(w.key, left.splice(i, 1)[0]) }
    want.filter((w) => !paired.has(w.key)).forEach((w, i) => { if (left[i]) paired.set(w.key, left[i]) })
  }
  if (!paired.size) throw new Error('its manifest matches none of the cases asked')
  // a repeat of an asked case: its number, or (unnumbered) its input text or no text at all
  const taken = new Set(paired.values())
  for (const w of asked) {
    const kept = paired.get(w.key)
    const repeats = (c) => !taken.has(c) && idOf(c.criterion) === idOf(w.id)
      && (EXPLICIT.test(crit(c)) ? crit(c).toUpperCase() === w.key.toUpperCase() : !norm(c.input) || norm(c.input) === norm(w.input))
    if (kept && reported.some((c) => repeats(c) && (lane || (c.status === 'fail' && kept.status !== 'fail')))) {
      throw new Error(`its manifest reports ${w.key} more than once`)
    }
  }
  // the extra cases are gone: one bad extra case does not refuse the manifest, and a matched one is refused as reported, before a pass is made not-run
  let checked
  try { checked = checkManifest({ flows: [{ name: 'matched', cases: [...paired.values()] }] }, proof).flows[0].cases } catch (e) { throw new Error(`its manifest is refused: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`) }
  const checkedMedia = new Map([...paired.values()].map((c, i) => [c, checked[i].media])) // each reported case → its media as checked
  const got = new Map()
  for (const w of asked) {
    const c = paired.get(w.key)
    if (!c) { got.set(w.key, notRunCase(w, 'the tester did not report this case')); continue }
    const media = checkedMedia.get(c)
    const window = windowed(w.surface)
    // a window pass needs something to look at: the checked kind (a link's name can differ from its file's type), and not an empty file
    const proven = window ? media.some((m) => (m.kind === 'image' || m.kind === 'video') && statSync(m.abs).size > 0) : media.length > 0 || (typeof c.actual === 'string' && c.actual.trim() !== '')
    got.set(w.key, c.status === 'pass' && !proven ? notRunCase(w, window ? 'the tester reported a pass without a screenshot or a video' : 'pass without evidence') : { ...c, criterion: w.id })
  }
  return { got, dropped: objects.length - paired.size }
}

/**
 * The recording and the timed steps of the tester's flows, on the spec flow of the same name (`norm`: whitespace and case apart).
 * An item stays only when its file is inside the evidence folder, is there, and has an extension the report takes (RECORDINGS for the
 * recording, IMAGES for a step image), and a step needs a valid `at` (`stepAtOk`) and a recording. Anything else is dropped with one
 * `note`; a flow that matches no spec flow is dropped whole. → Map spec flow name → { recording, steps }, only for a flow with a recording.
 */
function flowMedia(manifest, specFlows, evidence, proof, note) {
  const out = new Map()
  const root = realpathSync(evidence)
  const base = realpathSync(proof)
  // why `path` is no good (null: it is), checked as matchCases checks a case's media
  const refuse = (path, accepts) => {
    if (typeof path !== 'string' || !path) return 'it names no file'
    if (!accepts(extname(path).toLowerCase())) return 'its file type is not accepted'
    let real
    try { real = realOrNearest(resolve(base, path)) } catch (e) { return `it cannot be checked (${e?.code ?? 'error'})` }
    if (!insideOf(root, real)) return 'it is outside its evidence folder'
    try { if (!statSync(real).isFile()) return 'it is not a file' } catch { return 'its file is not there' }
    return null
  }
  for (const f of Array.isArray(manifest?.flows) ? manifest.flows : []) {
    const steps = Array.isArray(f?.steps) ? f.steps : []
    if (!f?.recording && !steps.length) continue
    const name = specFlows.find((n) => typeof f.name === 'string' && norm(n) === norm(f.name))
    const label = `tester flow "${typeof f.name === 'string' ? f.name.slice(0, 60) : '?'}"`
    if (name === undefined) { note(`${label}: no flow of the spec has this name; its recording and steps are dropped`); continue }
    if (out.has(name)) { note(`${label}: a flow of this name came before; its recording and steps are dropped`); continue }
    if (!f.recording) { note(`${label}: steps dropped, they need a recording`); continue }
    const bad = refuse(f.recording, (e) => Object.hasOwn(RECORDINGS, e))
    if (bad) { note(`${label}: recording dropped, ${bad}`); continue }
    const kept = []
    for (const [i, s] of steps.entries()) {
      const why = !stepAtOk(s?.at, kept.at(-1)?.at ?? -1) ? 'at must be seconds, not negative and later than the step before'
        : (s.image ?? '') === '' ? null : refuse(s.image, (e) => IMAGES.has(e))
      if (why) { note(`${label} step ${i + 1} dropped: ${why}`); continue }
      kept.push({ at: s.at, caption: typeof s.caption === 'string' ? s.caption : '', ...(s.image ? { image: s.image } : {}) })
    }
    out.set(name, { recording: f.recording, steps: kept })
  }
  return out
}

/** `ardhan_test_<run>_<digest>_r<round>_<try>`: at most 63 characters, `[a-z0-9_]`; the digest of the whole run id keeps two long ids apart. */
export function testDbName(runId, round, tryId) {
  const name = String(runId).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24)
  const digest = createHash('sha256').update(String(runId)).digest('hex').slice(0, 8)
  return `ardhan_test_${name}_${digest}_r${round}_${tryId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6)}`
}

/** The cases of a manifest by status: { pass, fail, 'not-run' }. */
function proofCounts(manifest) {
  const n = { pass: 0, fail: 0, 'not-run': 0 }
  for (const f of manifest?.flows ?? []) for (const c of f?.cases ?? []) if (c?.status in n) n[c.status] += 1
  return n
}

/** Remove the tester's evidence folders that no case of `manifest` has media in; the ones it points to are never touched. */
function pruneEvidence(proof, manifest, note) {
  // the folder under `<proof>/tester` of each media path, however it is written (relative, `./tester/…`, absolute)
  const used = new Set(mediaSlots(manifest).map(([o, k]) => relative(join(proof, 'tester'), resolve(proof, o[k])).split(sep)[0]))
  let dirs = []
  try { dirs = readdirSync(join(proof, 'tester')) } catch { return }
  for (const d of dirs) if (!used.has(d)) removeLeft(join(proof, 'tester', d), note)
}

/** The proof folder's lock, waited for (a report or `ardhan proof-report` is writing); a real file error is not waited for. */
async function takeProofLock(id) {
  for (let i = 0; ; i++) {
    try { return takeLock(id) } catch (e) {
      if (e.code || i >= 9) throw e
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}

// a number a plain parse would round (`9007199254740993`) is kept as written, so only a secret's value changes in a rewritten file
// shortcut: Node before 21 has no JSON.rawJSON; such a number is rounded there.
const SAFE_EXT = /\.(?:png|jpe?g|gif|webp|json)$/i // the extensions the proof report accepts for a case's media
const keepNumbers = (k, v, ctx) => (typeof v === 'number' && ctx?.source !== undefined && JSON.stringify(v) !== ctx.source && JSON.rawJSON ? JSON.rawJSON(ctx.source) : v)

/**
 * The `.json` files in the tester's own evidence folder (its manifest too) with each secret value replaced by `<REDACTED>`; `log` gets
 * one line per file written. The folder must be the real one made for this try, `<proof>/tester/<name>`: a symlink on the way there throws.
 * A symlink and a file that is not JSON keep their content (the proof report refuses a non-JSON file a case names). A file is replaced
 * by a new one (the old entry goes), never written through, so a hard link shares nothing with it. Any file or folder whose name holds a
 * secret (an image too) is renamed in place to a safe name (`redacted-<n>`, with its extension only when that is an image or `.json`), and the manifest's media paths follow,
 * so the manifest still passes the check.
 * `dropBroken` (a cut tester): a `.json` file that does not parse is removed, it was cut in the middle of a write and may hold a
 * secret. Throws when the folder is not safe or a write, a rename or that removal fails.
 * shortcut: the content of JSON files only; a secret inside an image or another file type stays, as checkManifest allows only images and `.json`.
 */
function redactEvidence(evidence, proof, log, { dropBroken } = {}) {
  const realProof = realpathSync(proof)
  const dir = join(realProof, 'tester', basename(evidence))
  if (realpathSync(evidence) !== dir) throw Object.assign(new Error('the evidence folder is not the one made for this try'), { code: 'EUNSAFE' })
  const files = []
  const moved = new Map() // the real path an entry had when the tester left it → its safe path
  const taken = (p) => { try { lstatSync(p); return true } catch { return false } } // a dangling symlink is taken too
  const shown = (f) => posix(relative(proof, join(evidence, relative(dir, f))))
  // where the manifest's media paths lead now, resolved before anything is renamed: an alias (an in-folder symlink) is followed to its target
  const manifestFile = join(dir, 'manifest.json')
  let manifest
  const refs = []
  try { if (lstatSync(manifestFile).isFile()) manifest = JSON.parse(readFileSync(manifestFile, 'utf8'), keepNumbers) } catch { /* no manifest to follow: the files are still redacted */ }
  for (const [o, k] of mediaSlots(manifest)) {
    const abs = resolve(proof, o[k])
    let real = null
    try { real = realOrNearest(abs) } catch { /* unresolvable: only its name can follow */ }
    refs.push({ o, k, real, named: join(realProof, relative(proof, abs)) })
  }
  const walk = (d, was) => { // `d`: the folder now, `was`: the path it had when the tester left it (below `dir`)
    for (const e of readdirSync(d, { withFileTypes: true })) {
      let name = e.name
      if (redact(name).count) {
        const ext = e.isDirectory() ? '' : SAFE_EXT.exec(name)?.[0] ?? '' // only an extension that keeps the file an image or JSON: any other could be the secret
        let n = 1
        while (taken(join(d, `redacted-${n}${ext}`))) n++
        name = `redacted-${n}${ext}`
        renameSync(join(d, e.name), join(d, name)) // a symlink is renamed, never followed
        log(`tester evidence: renamed ${e.isDirectory() ? 'a folder' : 'a file'} whose name held a secret to ${shown(join(d, name))}`)
        moved.set(join(dir, was, e.name), join(dir, relative(dir, join(d, name))))
      }
      if (e.isDirectory()) walk(join(d, name), join(was, e.name)) // a Dirent of a symlink is not a directory: a link is never followed
      else if (e.isFile() && /\.json$/i.test(name)) files.push(join(d, name))
    }
  }
  walk(dir, '')
  // where a path is now: the longest renamed entry it names or lies under
  const follow = (p) => {
    let best = null
    for (const old of moved.keys()) if ((p === old || p.startsWith(old + sep)) && (!best || old.length > best.length)) best = old
    return best ? moved.get(best) + p.slice(best.length) : null
  }
  for (const f of files) {
    let value
    try { value = f === manifestFile ? manifest : JSON.parse(readFileSync(f, 'utf8'), keepNumbers) } catch {
      if (dropBroken) rmSync(f)
      continue
    }
    if (value === undefined) continue
    let renamed = 0
    if (f === manifestFile) {
      for (const { o, k, real, named } of refs) {
        const to = (real && follow(real)) ?? follow(named) // the target first: an alias to a renamed file follows it, whatever the alias is called
        if (to) { o[k] = posix(relative(realProof, to)); renamed++ }
      }
    }
    const result = redact(value)
    if (!result.count && !renamed) continue
    atomicWrite(f, JSON.stringify(result.value, null, 2))
    if (result.count) log(`tester evidence: redacted ${result.count} value(s) in ${shown(f)}`)
  }
}

/** An agent record's end status: a stop that killed or never started it is `cancelled`, not a failure. */
const agentStatus = (res) => (res.ok ? 'done' : res.stopReason === 'cancelled' ? 'cancelled' : 'failed')

/** A case nobody ran: left to the main chat. The reason goes into a manifest that is scanned for secrets, so it carries no `:` or `=`. */
const notRunCase = (c, reason) => ({ criterion: c.id, surface: c.surface, input: c.input, expected: c.expected, status: 'not-run', reason: String(reason).replace(/[:=]/g, ' ').replace(/\s+/g, ' ').slice(0, 200) })

/** A free TCP port on the loopback: the port the tester gets for its app. */
const freePort = () => new Promise((ok, no) => {
  const srv = createServer()
  srv.once('error', no)
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => ok(port)) })
})

/** A tester folder, removed best-effort: files another user owns (a container's) make it fail, and that never blocks a run whose tester has answered. */
function removeLeft(path, note) {
  try { rmSync(path, { recursive: true, force: true }) } catch (e) { note(`tester folder ${path} left: could not remove (${e?.code ?? 'error'}); files owned by another user, e.g. a container's`) }
}

const APP_MAP_MAX = 8000

/** The saved app map of the repo (checks.js appMapFile), cut to the cap; undefined when there is none yet. */
function loadAppMap(repo) {
  try { return readFileSync(appMapFile(repo), 'utf8').trim().slice(0, APP_MAP_MAX) || undefined } catch { return undefined }
}

/** The trimmed text of `<evidence>/app-map.md`; '' for no file or one that is not a regular file (a symlink). Throws when it cannot be read. */
function readAppMap(evidence) {
  // lstat refuses a symlink on every platform (win32 has no O_NOFOLLOW); the opened descriptor must then be that same file (dev/ino,
  // bigint: NTFS ids are 64-bit), or a process the tester left running swapped it in between. O_NONBLOCK keeps a FIFO swapped in
  // after the lstat from hanging the open (the isFile check then refuses it).
  const file = join(evidence, 'app-map.md')
  let st
  try { st = lstatSync(file, { bigint: true }) } catch (e) { if (e?.code === 'ENOENT') return ''; throw e }
  if (!st.isFile()) return ''
  const fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  try {
    const fst = fstatSync(fd, { bigint: true })
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) return ''
    const buf = Buffer.alloc(APP_MAP_MAX * 4 + 1) // 4 bytes is the longest UTF-8 character: more than this is over the cap
    let n = 0
    for (let r; n < buf.length && (r = readSync(fd, buf, n, buf.length - n, n)) > 0;) n += r
    return buf.toString('utf8', 0, n).trim()
  } finally { closeSync(fd) }
}

/**
 * A map as units under their headings. A unit is a line, or a whole fenced block: never split, and a # line in it is no heading.
 * `at` names every open heading, so one subheading under two parents is two sections; `level` is the depth of the innermost.
 */
function mapUnits(map) {
  const units = []
  let path = []
  let fence = null
  for (const line of map.split('\n')) {
    const t = line.trim()
    if (fence) {
      units.at(-1).text += `\n${line}`
      if (t.startsWith(fence) && t === t[0].repeat(t.length)) fence = null
      continue
    }
    fence = /^(`{3,})[^`]*$|^(~{3,})/.exec(t)?.slice(1).find(Boolean) ?? null
    const level = /^(#{1,6})\s/.exec(t)?.[1].length
    if (level) {
      path = path.slice(0, level - 1)
      path[level - 1] = t
    }
    units.push({ at: path.join('\n'), level: path.length, text: line })
  }
  return units
}

/** Where a new section goes: at the end of its nearest parent, but before a heading there that would take it for its child. */
function placeOf(sections, { at, level }) {
  if (!level) return 0 // the text before the first heading
  const path = at.split('\n')
  let from = 0
  let to = sections.length
  for (let n = path.length - 1; n > 0; n--) {
    const parent = path.slice(0, n).join('\n')
    const i = path[n - 1] ? sections.findIndex((s) => s.at === parent) : -1
    if (i < 0) continue
    from = to = i + 1
    while (sections[to]?.at.startsWith(`${parent}\n`)) to++
    break
  }
  const i = sections.findIndex((s, j) => j >= from && j < to && s.level && s.level < level)
  return i < 0 ? to : i
}

/**
 * Two testers' app maps as one. Each was told to carry the earlier map into its own, so a later map adds, under the same headings,
 * only the units the map so far does not have there.
 */
function joinMaps(maps, earlier = '') {
  const held = (units) => {
    const out = new Map() // section → its trimmed units
    for (const { at, text } of units) {
      if (!out.has(at)) out.set(at, new Set())
      out.get(at).add(text.trim())
    }
    return out
  }
  // an earlier unit one tester left out of a section it kept was dropped as wrong: the other's copy does not bring it back
  const all = maps.map(mapUnits)
  const kept = all.map(held)
  const before = held(mapUnits(earlier))
  const dropped = (at, unit) => unit !== '' && before.get(at)?.has(unit) && kept.some((m) => m.has(at) && !m.get(at).has(unit))
  const sections = [] // { at, level, units }, in the order they are written
  for (const units of all) {
    const had = held(sections.flatMap((s) => s.units))
    for (const u of units) {
      if (had.get(u.at)?.has(u.text.trim()) || dropped(u.at, u.text.trim())) continue
      let section = sections.find((s) => s.at === u.at)
      if (!section) {
        section = { at: u.at, level: u.level, units: [] }
        sections.splice(placeOf(sections, section), 0, section)
      }
      section.units.push(u)
    }
  }
  return sections.map((s) => s.units.map((u) => u.text).join('\n').trim()).join('\n\n')
}

/**
 * Saves the testers' `app-map.md` files redacted as the repo's app map (outside the repo, atomic): two testers' maps joined
 * (joinMaps), or the first one when both do not fit. Nothing happens, and nothing is logged, without a map (readAppMap). A map over the
 * cap keeps the old one; a failed save leaves it too. Both log one line: the map is a help, never a reason to fail the run.
 */
function saveAppMap(evidences, repo, note) {
  try {
    const maps = evidences.map(readAppMap).filter(Boolean)
    if (!maps.length) return
    let text = maps.length > 1 ? joinMaps(maps, loadAppMap(repo)) : maps[0]
    if (maps.length > 1 && text.length > APP_MAP_MAX) {
      note(`app map: the testers' maps do not fit together in ${APP_MAP_MAX} characters; only the first is saved`)
      text = maps[0]
    }
    const over = (n) => note(`app map not saved: ${n} is over the ${APP_MAP_MAX} character cap; the earlier map is kept`)
    if (text.length > APP_MAP_MAX) return over(`its ${text.length} characters`)
    const value = redact(text).value // a short secret becomes <REDACTED>: the saved text can grow, and the next prompt would cut its end
    if (value.length > APP_MAP_MAX) return over(`its redacted form of ${value.length} characters`)
    const dest = appMapFile(repo)
    mkdirSync(dirname(dest), { recursive: true })
    atomicWrite(dest, value)
  } catch (e) { note(`app map not saved (${e?.code ?? 'error'}); the tester's cases are kept`) }
}

/** Is anything listening on this loopback port? */
const listening = (port) => new Promise((ok) => {
  const c = connect({ port, host: '127.0.0.1' })
  const done = (v) => { c.destroy(); ok(v) }
  c.once('connect', () => done(true))
  c.once('error', () => done(false))
  c.setTimeout(1000, () => done(false))
})

function findingsToItems(report, source) {
  const items = []
  for (const f of report?.findings || []) {
    if (f.severity !== 'CRITICAL' && f.severity !== 'MAJOR') continue
    items.push({ fp: `${source}:${f.file}:${String(f.title).toLowerCase().replace(/\W+/g, ' ').trim().slice(0, 80)}`, text: findingText(f), ...(f.file && { file: String(f.file) }), ...(f.affects && { affects: f.affects }) })
  }
  for (const c of report?.criteria || []) {
    if (!c.met) items.push({ fp: `ac:${c.id}`, text: `${c.id} is not met. Reviewer: ${String(c.evidence).slice(0, 500)}` })
  }
  return items
}

/** A branch name that is safe to put in a git command: no option-looking or odd characters. `what` names it in the message. */
function checkBranchName(name, where, what = 'base branch') {
  if (!isBranchName(name)) throw new Error(`bad ${what} ${JSON.stringify(name)} in ${where}`)
}

/**
 * The engine. `deps`: { run, store, subagents, roles: () => resolved roles, usage: (provider) => ProviderUsage?,
 *   setCwd?: (agent, path) => Promise, emit, remoteUrl?: string (tests: the URL that forgeOf reads instead of origin's),
 *   gatewayWaits?: number[] (tests: instead of GATEWAY_WAITS) }.
 */
export class Engine {
  constructor(deps) {
    this.d = deps
    this.active = new Map() // runId → AbortController
    this.retros = new Map() // runId → promise of its background retro (never rejects)
    this.failedInstalls = new Map() // runId → `folder\0stamp` of the package installs that failed in this execution
    this.remotes = new Map() // runId → { push, forge }, read before the agents run; in memory only (a push URL can hold a token)
    this.identities = new Map() // runId → promise of the repo's commit identity, read once per run
    this.guarded = new Map() // worktree path → the open window of guarded agents there: { n running, baseline promise, roles, closing promise }
    this.wtQueue = Promise.resolve() // `git worktree add` calls run one at a time: parallel adds corrupt .git/worktrees (commondir)
  }

  /** The commit identity (author and committer env) of the run's repo; read once per run, see gitIdentity. */
  identity(runId) {
    if (!this.identities.has(runId)) this.identities.set(runId, gitIdentity(this.d.run, this.d.store.get(runId).repo))
    return this.identities.get(runId)
  }

  /** How a guarded worktree stands before its agents start: fingerprint, HEAD and the branch HEAD is on (empty when detached). */
  async baseline(cwd) {
    const ref = await git(this.d.run, cwd, ['symbolic-ref', '-q', 'HEAD']) // exit 1 is a detached HEAD, anything above is a failure
    if (ref.code > 1) throw new Error(`the worktree ${cwd} cannot be read (git symbolic-ref failed: ${String(ref.stderr).trim().split('\n')[0]})`)
    return { fp: await fingerprint(this.d.run, cwd), head: await head(this.d.run, cwd), ref: ref.stdout.trim() }
  }

  /**
   * Put the worktree back as the window's baseline: keep what its agents wrote as evidence, out of the change. A stash holds only
   * uncommitted work: a commit (or a checkout) moved HEAD, so the branch is put back where it was (its commits stay in the reflog). Every
   * git step's exit status is checked and a failed one is named; the result is checked again. Does nothing when the tree is as it was,
   * or when no agent of the window was dispatched (a change then is the user's, not an agent's). A tree that is not the baseline marks
   * the agents still running as affected first: whatever they read or wrote is not the baseline either, so their results fail.
   * Throws the "could not be put back" error; `contended` on it: the stash lost to a peer's index.lock and nothing was changed.
   */
  async restore(cwd, win, base, env) {
    if (!win.dispatched || (await fingerprint(this.d.run, cwd)) === base.fp) return
    for (const m of win.running) m.dirty = true
    const stuck = (what, extra) => Object.assign(new Error(`the ${win.roles.join(' and ')} changed the worktree ${cwd} and it could not be put back as it was before; check it (git status, git log) before you resume${what ? ` (${what})` : ''}`), { putBack: true }, extra)
    const step = async (args, opts) => {
      const r = await git(this.d.run, cwd, args, opts)
      if (r.code === 0) return
      const lines = (text) => String(text).trim().split('\n').map((line) => line.trim())
      let locked
      let contended = false
      if (args[0] === 'stash' && !r.timedOut) {
        // Git's sentence for a lock another process holds; not a lock it may not or cannot create.
        const held = (line) => /^(?:error|fatal): Unable to create '.*[\\/]index\.lock': File exists/.test(line)
        const named = lines(r.stderr).filter((line) => line.includes('index.lock'))
        // An older git stash loses to a held index.lock without a word. update-index names the lock on every git, so its
        // held-lock sentence, and nothing else it says, is the reason; --force-write-index, because with nothing to refresh
        // it says nothing about a held lock.
        locked = named.find(held) ?? named[0] ?? lines((await git(this.d.run, cwd, ['update-index', '--force-write-index', '--refresh'], opts)).stderr).find(held)
        contended = held(locked ?? '')
      }
      const said = r.timedOut ? lines(r.stderr).at(-1) : lines(String(r.stderr).trim() || r.stdout)[0] // the runners put the timeout last
      throw stuck(`git ${args[0]} failed: ${locked ?? (said || `exit ${r.code}`)}`, { contended })
    }
    // C: the lock sentence is matched by its words, which git translates
    await step(['stash', 'push', '-u', '-m', `ardhan: edits by ${win.roles.join(' and ')} (not kept)`], { env: { ...env, LC_ALL: 'C' } })
    const refNow = await git(this.d.run, cwd, ['symbolic-ref', '-q', 'HEAD'])
    if (refNow.code > 1) throw stuck(`git symbolic-ref failed: ${String(refNow.stderr).trim().split('\n')[0]}`)
    const ref = refNow.stdout.trim()
    if (ref !== base.ref || (await head(this.d.run, cwd)) !== base.head) {
      if (base.ref) { if (ref !== base.ref) await step(['symbolic-ref', 'HEAD', base.ref]) } else if (ref) await step(['checkout', '-q', '-f', '--detach', base.head])
      await step(['reset', '-q', '--hard', base.head], { env })
    }
    if ((await fingerprint(this.d.run, cwd)) !== base.fp) throw stuck() // a backstop: every step said it worked
  }

  /** The last guarded agent is out of `win`: restore the worktree and close the window. Resolves to an Error or null, never rejects: agents that arrive meanwhile wait for it. */
  async putBack(cwd, win, env) {
    try {
      const base = await win.baseline.catch(() => null) // it failed: the agents of the window already got that error
      if (base) await this.restore(cwd, win, base, env)
      return null
    } catch (e) { return e } finally { this.guarded.delete(cwd) }
  }

  /** `git worktree <args>` in `repo`, queued behind any other add or remove this engine is making. */
  queueWorktree(repo, args) {
    const next = this.wtQueue.then(() => git(this.d.run, repo, ['worktree', ...args]))
    this.wtQueue = next.catch(() => {})
    return next
  }

  addWorktree(repo, args) { return this.queueWorktree(repo, ['add', ...args]) }

  /** RTK / Caveman / Ponytail settings for a run (plugin config < project config). */
  style(run) {
    return resolveStyle(this.d.rtkVersion?.() ?? null, this.d.style, projectConfig(run.repo).style)
  }

  /** runChecks options that compress failing output with rtk and count the tokens saved. */
  compressor(runId, style) {
    if (!style.rtk) return undefined
    return async (output) => {
      const c = await rtkCompress(this.d.run, output, this.d.rtkExe?.() ?? 'rtk')
      if (!c) return null
      const saved = Math.max(0, approxTokens(output) - approxTokens(c.text))
      this.d.store.update(runId, (x) => { x.usage.rtkSaved = (x.usage.rtkSaved || 0) + saved })
      return c.text
    }
  }

  /**
   * The skills for one brief (run-skills.js): core, then stack skills chosen from `paths` (the spec's Scope paths, or the MR's
   * changed files) or the manifests of `tree` (the build worktree or the MR head the paths belong to; the checkout by default),
   * and the project's `skills` override (always read from the checkout, `run.repo`). `images`: the goal names design images (a UI
   * signal for the design skill). `d.skillsDir` replaces the bundled folder (tests). [] on any problem: a skill never blocks a run.
   */
  skillsFor(run, role, { risky = false, goal = '', paths = [], images = false, tree = run.repo } = {}) {
    try { return runSkills(role, { risky, goal, paths, images, repo: tree, config: projectConfig(run.repo), dir: this.d.skillsDir }) } catch { return [] }
  }

  /** The repo's saved lessons for a brief (lessons.js); [] when `"lessons": false` in .ardhan/project.json. A lesson never blocks a run. */
  lessonsFor(run) {
    try { return projectConfig(run.repo).lessons === false ? [] : loadLessons(run.repo) } catch { return [] }
  }

  /**
   * The design images a goal names, as absolute paths: a .png/.jpg/.jpeg file that exists, or the images at the top level
   * of a folder it names (any word or quoted text that is an existing folder), at most 20 in all. Relative paths and `~`
   * resolve against the repo and the home.
   * shortcut: a path with spaces must be quoted; no recursion; name each file when a folder is not enough.
   */
  designImages(run) {
    const found = new Set()
    const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
    const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }
    const goal = String(run.goal ?? '')
    const quoted = [...goal.matchAll(/(?<!\w)(["'`])(.+?)\1(?!\w)/g)].map((m) => m[2]) // a quoted path may hold spaces
    for (const raw of [...quoted, ...goal.split(/[\s"'`<>()[\]{},;]+/)]) {
      const word = raw.trim().replace(/[.:!?]+$/, '')
      if (!word) continue
      const path = resolve(run.repo, word.replace(/^~(?=\/|$)/, homedir()))
      if (IMAGE_RE.test(path) && isFile(path)) found.add(path)
      else if (isDir(path)) {
        try { for (const f of readdirSync(path).sort()) if (IMAGE_RE.test(f) && isFile(join(path, f))) found.add(join(path, f)) } catch { /* unreadable folder: no images */ }
      }
    }
    return [...found].slice(0, MAX_IMAGES)
  }

  log(run, text) {
    this.d.store.update(run.id, (r) => { r.notes.push({ at: Date.now(), text }) })
    this.d.store.emit({ type: 'note', runId: run.id, text })
  }

  /** Move the run to `stage` (and merge `extra`). `when(currentStage, run)`: only when it is true under the run's lock; else nothing is written and null comes back. */
  stage(runId, stage, extra = {}, { when } = {}) {
    const prev = this.d.store.get(runId)?.stage
    let skipped = false
    const run = this.d.store.update(runId, (r) => {
      if (when && !when(r.stage, r)) { skipped = true; return }
      r.stage = stage; r.stageAt = Date.now(); Object.assign(r, extra)
      for (const k of Object.keys(extra)) if (extra[k] === undefined) delete r[k] // an `undefined` extra removes the field
    })
    if (skipped) return null
    if (run && prev !== stage) {
      const text = progressMessage(run, prev)
      if (text) this.send(this.d.progress, run, text)
    }
    if (run) this.send(this.d.orca, run, prev) // the Orca card; opt-in, never awaited
    return run
  }

  /** The Orca card and tab may need a refresh: the worktree exists (made, adopted or re-created) or a step started. */
  worktreeReady(runId) { this.send(this.d.orca, this.d.store.get(runId)) }

  /** Start one agent and keep the run's agent list current for the live view. */
  async agent(runId, role, routeKey, args, task) {
    const roles = this.d.roles()
    let route = typeof routeKey === 'string' ? roles[routeKey] : routeKey
    needRoute(role, route)
    // the task id keeps two engineers that start in the same millisecond apart, the lane two testers
    const id = `${role}${task ? `-${task.toLowerCase()}` : ''}${args.lane ? `-${args.lane}` : ''}-${Date.now().toString(36)}`
    // A route object (the cross-check pick) is GPT or its Claude fallback; both have their own effort.
    const effort = DEFAULT_EFFORT[typeof routeKey === 'string' ? routeKey : route.provider === 'codex' ? 'cross_check' : 'cross_check_fallback']
    // The record is made when the backend is dispatched (`running`), or at the end for an agent that never was (`cancelled`).
    let recorded = false
    const record = (status) => {
      recorded = true
      this.d.store.update(runId, (r) => {
        r.agents.push({ id, role, provider: route.provider, model: route.model, effort, status, startedAt: Date.now(), ...(task ? { task } : {}) })
        if (task) (unitOf(r, task).agents ??= []).push(id)
      })
      this.d.store.emit({ type: 'agent', runId, id, role, provider: route.provider, model: route.model, effort, status })
    }
    const started = (childId, used) => {
      this.d.onChild?.(childId, { runId, agentId: id, role })
      if (used !== effort) this.d.store.update(runId, (r) => { const a = r.agents.find((x) => x.id === id); if (a) a.effort = used })
    }
    const run = this.d.store.get(runId)
    const cfg = { ...RUN_DEFAULTS, ...projectConfig(run.repo) }
    // Every agent has a wall-clock limit and (CLI backends) a stall timer: a run never waits on a hung agent.
    const timeoutMs = cfg.agentTimeoutMinutes * 60_000
    const limits = { timeoutMs, idleMs: cfg.stallMinutes * 60_000, readOnly: args.readOnly ?? READ_ONLY_ROLES.has(role), gitDir: run.gitDir,
      onLine: (line) => this.d.onAgentLine?.(runId, id, line) }
    const identity = await this.identity(runId)
    const backend = this.d.runAgent ?? ((a) => runAgent({ ...a, subagents: this.d.subagents }))
    // The one way into the backend, for the first launch, a gateway retry and the quota fallback alike: a stopped job is never started
    // (the CLI backend would spawn before it looks at the signal).
    let dispatched = false
    let prompt = args.prompt
    let win, joined
    const me = { dirty: false } // set when a restore found the tree changed while this agent ran
    const call = async (rt, eff) => {
      if (args.signal?.aborted) return { ok: false, error: 'cancelled', stopReason: 'cancelled' }
      if (!recorded) record('running')
      dispatched = true
      if (win) { win.dispatched = true; win.running.add(me) }
      const limit = AbortSignal.timeout(timeoutMs)
      const res = await backend({ ...args, ...limits, prompt, env: { ...identity, ...args.env }, signal: AbortSignal.any([args.signal ?? new AbortController().signal, limit]),
        role, route: rt, effort: eff, onStart: started })
      // this limit reaches the backend as an abort; it is a timeout (a failed attempt that is retried), not a cancelled run
      return !res.ok && limit.aborted && !args.signal?.aborted ? { ...res, stopReason: 'timeout', error: `${role} ran past its time limit, stopped` } : res
    }
    // A reviewer, debugger or planner must not edit: its worktree is compared before and after. So must the tester, which has a shell
    // (it starts the app) but keeps everything it writes outside the worktree. A `lane` tester's own checkout is guarded the same way.
    const guard = (limits.readOnly || role === 'tester') && args.cwd && (args.lane || [run.worktree?.path, ...(run.tasks ?? []).map((t) => t.worktree?.path)].includes(args.cwd))
    // Guarded agents of one worktree run side by side (the tester beside the reviewers): they share one window with one baseline, taken by
    // the first one in. One that is not alone cannot tell its own edits from a peer's, so each is failed for a change in the window, and
    // only the last one out puts the worktree back. An agent that arrives while the window closes waits, then opens a new one.
    const label = `${limits.readOnly ? 'read-only ' : ''}${role}`
    if (guard) {
      while (this.guarded.get(args.cwd)?.closing) await this.guarded.get(args.cwd).closing
      win = this.guarded.get(args.cwd)
      if (!win) this.guarded.set(args.cwd, win = { n: 0, baseline: this.baseline(args.cwd), roles: [], running: new Set(), dispatched: false, closing: null, queue: Promise.resolve() })
      joined = win.n++ > 0
      win.roles.push(label)
    }
    let res, failure, backendError
    let status // what the backend's answer says; a guard failure rewrites `res` below but never turns a stop into a failure
    // What one dispatched attempt used, billed to `r.usage` under its own provider and model: the backend's usage when it is non-zero,
    // else what its stream showed (the writer's newest total, which is newer than the stored `liveTokens`). `res` is null when the
    // backend threw. The agent's `liveTokens` and `log` go with the attempt. Returns the tokens, or undefined.
    const used = (u) => u && (u.input || u.output || u.cacheRead || u.cacheWrite)
    const bill = (r, a, res, rt) => {
      const live = this.d.onAgentLine?.finish?.(runId, id) // cancels the writer's pending write: it never lands after this
      const u = used(res?.usage) ? res.usage : live ?? a?.liveTokens ?? res?.usage
      if (a) { delete a.liveTokens; delete a.log } // both are for the time it works; the log of every ended agent would bloat the record
      if (!u) return undefined
      r.usage.input += u.input || 0
      r.usage.output += u.output || 0
      r.usage.cacheRead += u.cacheRead || 0
      r.usage.cacheWrite = (r.usage.cacheWrite ?? 0) + (u.cacheWrite || 0) // records from before these fields have none
      r.usage.calls = (r.usage.calls ?? 0) + (u.calls || 0)
      const key = `${rt.provider}/${res?.model || rt.model}`
      r.usage.byModel[key] = (r.usage.byModel[key] || 0) + (u.input || 0) + (u.output || 0)
      return u
    }
    // The gateway going away ends the turn, not the task: the same agent starts again on the worktree as it was left. Ardhan's own
    // stop, stall and time limit are not `error`; the tester has its own retry, with a fresh port and folders.
    const waits = [...(this.d.gatewayWaits ?? GATEWAY_WAITS)]
    const tries = waits.length + 1
    const launch = async (rt, eff) => {
      let out = await call(rt, eff)
      while (!out.ok && out.gatewayLost && out.stopReason === 'error' && role !== 'tester' && waits.length) {
        const wait = waits.shift()
        this.log({ id: runId }, `${role}${task ? ` (${task})` : ''} was cut off (${out.error}); trying again in ${wait / 1000} s (try ${tries - waits.length} of ${tries})`)
        this.d.store.update(runId, (r) => { bill(r, r.agents.find((x) => x.id === id), out, rt) })
        // a planning run has no executor: `ardhan stop` only marks its record, so no signal fires and the record is polled
        const stopped = () => run.stage !== 'cancelled' && this.d.store.get(runId).stage === 'cancelled'
        for (let left = wait; left > 0 && !args.signal?.aborted && !stopped(); left -= 500) {
          await delay(Math.min(left, 500), undefined, { signal: args.signal }).catch((e) => { if (e.name !== 'AbortError') throw e }) // a stop ends the wait; `call` then answers cancelled
        }
        prompt = `${args.prompt}\n\n${GATEWAY_NOTE}`
        if (stopped()) return { ok: false, text: '', error: 'cancelled', stopReason: 'cancelled' }
        out = await call(rt, eff)
      }
      return out
    }
    try {
      const base = guard ? await win.baseline : null
      // An agent that starts in an open window on a tree that is not the baseline (the tester's retry after its own stray edits) is
      // not blamed for those edits: the tree is put back first, one restore at a time, and the agents running then are failed (restore).
      // A restore that fails blocks the agent before it is dispatched. Only a stash that lost to a peer's index.lock (nothing was
      // changed; no wait, no retry) is deferred: the tree stays as it is, the agent is blamed for it and the last agent out puts it
      // back with the same checked steps and blocks the run when that fails too.
      if (joined && !args.signal?.aborted) {
        const mine = win.queue.then(() => this.restore(args.cwd, win, base, identity))
        win.queue = mine.catch(() => {})
        await mine.catch((e) => {
          if (!e.contended) throw e
          this.log({ id: runId }, `the worktree could not be put back before the ${role} started: ${e.message}`)
        })
      }
      // The awaits above are where a peer's throw can abort the jobs signal: `call` starts nothing after it.
      res = await launch(route, effort)
      // Not the tester: a second model would work in the evidence folder of the first, and its cases would pass the second's route
      // check. Its quota hit keeps what it finished and pauses the run. Nor an agent that only GPT may do (`noFallback`).
      if (!res.ok && isQuotaError(res.error) && role !== 'tester' && !args.noFallback && route.provider !== 'claude' && roles.cross_check_fallback && !roles.cross_check_fallback.error) {
        this.log({ id: runId }, `${route.provider} quota hit for ${role}; retrying on ${roles.cross_check_fallback.model}`)
        // the first attempt is billed to its own provider and model now: the agent's `tokens` stay the retry's (shortcut: the first attempt is in `ardhan usage` only)
        this.d.store.update(runId, (r) => { bill(r, r.agents.find((x) => x.id === id), res, route) })
        res = undefined // a retry that throws must not leave the first attempt's answer to be billed again
        route = roles.cross_check_fallback
        this.d.store.update(runId, (r) => { const a = r.agents.find((x) => x.id === id); if (a) a.effort = DEFAULT_EFFORT.cross_check_fallback })
        res = await launch(route, DEFAULT_EFFORT.cross_check_fallback)
      }
      status = agentStatus(res)
      if (!res.ok) backendError = res.error // the guard below rewrites it; a put-back error tells it too
      const fp = guard && dispatched ? await fingerprint(this.d.run, args.cwd) : null // read before `me.dirty`: a restore marks before it changes the tree
      if (guard && dispatched && (me.dirty || fp !== base.fp)) { // an agent that never started changed nothing
        const peers = win.roles.filter((r, i) => i !== win.roles.indexOf(label))
        const restored = fp === base.fp // only a restore marked it: the tree is already the baseline, so the agent's own part is unknown
        if (status !== 'cancelled') status = 'failed'
        res = { ...res, ok: false, stopReason: 'error', editedTree: true, error: restored ? `the worktree was changed by another agent while the ${role} ran and was already stashed by a restore${backendError ? `; the agent also failed: ${backendError}` : ''}` : `the ${role} changed the worktree although it ${limits.readOnly ? 'may only read' : 'must not edit it'}; its edits ${win.n > 1 ? 'will be stashed when the last agent leaves the worktree' : 'were stashed or reset, not kept'}${peers.length ? `; the ${peers.join(' and ')} ran beside it, so the change is blamed on each of them` : ''}${backendError ? `; the agent also failed: ${backendError}` : ''}` }
      }
    } catch (e) { failure = e } // the backend's error is kept: the worktree is put back first
    if (guard) win.running.delete(me)
    if (guard && --win.n === 0) {
      win.closing = this.putBack(args.cwd, win, identity)
      const stuck = await win.closing
      if (stuck) { // the user has to act on this one: it leads, and the agent's own failure is told after it
        const also = failure?.message ?? backendError
        if (also) stuck.message += `; the agent also failed: ${also}`
        if (failure) stuck.cause = failure
        failure = stuck
      }
    }
    // The one write of an agent's end, whether it answered, threw or was stopped: status, end time and tokens (see `bill`).
    const settle = (res, status) => {
      this.d.store.update(runId, (r) => {
        const a = r.agents.find((x) => x.id === id)
        const u = bill(r, a, res, route)
        if (a) {
          Object.assign(a, { status, endedAt: Date.now(), model: res?.model || route.model, provider: route.provider, ...(res ? { error: res.error, stopReason: status === 'cancelled' ? 'cancelled' : res.stopReason } : {}) }) // the route of the last attempt, also when it threw
          if (u) a.tokens = { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, calls: u.calls }
        }
        if (res?.windows) { r.quota ??= {}; r.quota[route.provider] = { windows: res.windows, at: Date.now() } }
      })
    }
    if (failure) {
      if (recorded) settle(res ?? null, args.signal?.aborted ? 'cancelled' : 'failed') // the agent keeps what it used
      throw failure
    }
    if (!recorded) record(status)
    settle(res, status)
    if (res.windows) this.d.onQuota?.(route.provider, res.windows)
    this.d.store.emit({ type: 'agent', runId, id, role, provider: route.provider, model: route.model, effort: this.d.store.get(runId)?.agents.find((x) => x.id === id)?.effort, status })
    // A backend checks the route of a finished answer only; a caller that keeps what a cut turn wrote needs it for that one too.
    const otherRoute = Boolean(res.mismatch || res.routeUnknown || routeMismatch(route, res))
    return { ...res, provider: route.provider, otherRoute }
  }

  // ---------------------------------------------------------------- steps (the live checklist)
  stepStart(runId, key, label, round, task) {
    this.d.store.update(runId, (r) => {
      r.steps ??= []
      r.steps.push({ key, label, ...(round ? { round } : {}), ...(task ? { task } : {}), state: 'running', startedAt: Date.now() })
      if (r.steps.length > 60) r.steps.splice(0, r.steps.length - 60) // shortcut: keeps the run file small; older steps drop off
    })
    this.worktreeReady(runId) // the card shows "step N of M": it needs the new step
  }

  stepEnd(runId, key, state, detail, task, marks) {
    this.d.store.update(runId, (r) => {
      const s = r.steps?.findLast((x) => x.key === key && x.task === task && x.state === 'running')
      if (!s) return
      s.state = state
      s.endedAt = Date.now()
      if (detail) s.detail = String(detail).slice(0, 200)
      if (marks) Object.assign(s, marks)
    })
  }

  /**
   * Run `fn` as one step: done, or failed when it throws or answers {ok:false}. `mark(res)` adds what the board shows of a done step's
   * answer (a reviewer's criteria, the tester's failed cases), written with its state so the step never shows done without them.
   */
  async step(runId, key, label, fn, round, task, mark) {
    this.stepStart(runId, key, label, round, task)
    try {
      const res = await fn()
      const blocked = typeof res?.text === 'string' && /^\s*BLOCKED:/i.test(res.text) // the agent gave up: not a green step
      const failed = res?.ok === false || blocked
      let marks
      try { marks = !failed && mark ? mark(res) : undefined } catch { /* the board only: never fails the step */ }
      this.stepEnd(runId, key, failed ? 'failed' : 'done', res?.ok === false ? res.error : blocked ? res.text.replace(/^\s*BLOCKED:\s*/i, '') : undefined, task, marks)
      return res
    } catch (e) {
      this.stepEnd(runId, key, 'failed', e?.message ?? e, task)
      throw e
    }
  }

  /** No reports: review starts, open criteria become in_progress. Reports: the reviewer's verdicts, then the cross-check and the tester's failed cases (which can only fail more). */
  markCriteria(runId, review, cross, tester) {
    this.d.store.update(runId, (r) => {
      const list = r.criteria ?? []
      if (!review) { for (const c of list) if (c.status !== 'done') c.status = 'in_progress'; return }
      const verdict = (m, c) => { c.status = m.met ? 'done' : 'failed'; c.evidence = String(m.evidence ?? '').slice(0, 500) }
      for (const m of review.criteria ?? []) { const c = list.find((x) => x.id === m.id); if (c) verdict(m, c) }
      for (const m of [...(cross?.criteria ?? []), ...(tester?.criteria ?? [])]) { const c = list.find((x) => x.id === m.id); if (c && (!m.met || (m.gate && c.status === 'done'))) verdict(m, c) } // a gate-settled verdict only swaps in its evidence
      for (const c of list) if (c.status === 'in_progress') c.status = 'pending' // the reviewer did not answer it
    })
  }

  // ---------------------------------------------------------------- planning
  /**
   * Plan (or plan again) a run: stage plan → approve with the spec, its criteria, assumptions, questions and tasks. A stop wins:
   * a run stopped while the planner works keeps `cancelled`, the late result is dropped and this throws. A plan that
   * fails ends the run (`cancelled`, blocked reason `plan_failed`) and throws too. A re-plan replaces
   * the tasks too (a new spec with none leaves none) and takes the earlier spec as context, so what only it said survives.
   */
  async plan(runId, parent, signal, ticket) {
    const stopped = () => new Error(`run ${runId} was stopped while it was planned: the plan is dropped`)
    const run = this.stage(runId, 'plan', {}, { when: (s) => s !== 'cancelled' })
    if (!run) throw new Error(`run ${runId} was stopped: nothing is planned`)
    try { return await this.writeSpec(run, { parent, signal, ticket, stopped }) } catch (e) {
      // No plan came out: the run ends here, or every view shows it as planning for ever. `run --answer` puts its own run back.
      this.stage(runId, 'cancelled', { outcome: 'BLOCKED', blocked: { reason: 'plan_failed', detail: String(e?.message ?? e).slice(0, 500) } }, { when: (s, r) => s === 'plan' && !r.answering })
      throw e
    }
  }

  /** The planner's work of `plan`: its answer, checked and stored as the run's spec. Throws when there is no usable spec. */
  async writeSpec(run, { parent, signal, ticket, stopped }) {
    const runId = run.id
    const earlier = run.continues && this.d.store.get(run.continues)
    const continues = earlier && { branch: earlier.worktree.branch, mr: earlier.mr.url }
    // the runs the planner may read for decisions already made: this repo's, newest first (the brief lists ten)
    const earlierRuns = this.d.store.list(Infinity).filter((r) => r.repo === run.repo && r.id !== runId)
      .slice(0, 10).map((r) => ({ id: r.id, title: String(r.spec?.title || r.goal || '').split('\n')[0].slice(0, 100), stage: r.stage, mr: r.mr?.url, path: this.d.store.path(r.id) }))
    const res = await this.agent(runId, 'planner', 'planner', { parent, cwd: run.repo, prompt: plannerBrief({ goal: run.goal, repo: run.repo, ticket, continues, earlier: earlierRuns, previous: run.spec?.text, images: this.designImages(run), style: this.style(run), skills: this.skillsFor(run, 'planner', { goal: run.goal }), lessons: this.lessonsFor(run) }), signal })
    if (this.d.store.get(runId)?.stage !== 'plan') throw stopped()
    if (!res.ok || !res.text.includes('## Acceptance criteria')) throw new Error(`the planner did not produce a spec: ${res.error ?? res.text.slice(0, 200)}`)
    const planned = res.text.slice(res.text.indexOf('#'))
    const cfg = { ...RUN_DEFAULTS, ...projectConfig(run.repo) }
    const paths = scopePaths(planned)
    // the same runs whose implementer gets the failure-path step; a question the user already answered is not asked again
    const needEdgeCases = paths.length > 0 && !run.goal.includes(EDGE_CASES_QUESTION) && wantsFailurePass(cfg.crossCheck, paths, cfg.riskyPaths || undefined)
    const { text, assumptions, questions } = specSections(planned, { needEdgeCases }) // unsourced assumptions become questions before the sha
    const title = (/^#\s+(.+)$/m.exec(text)?.[1] ?? run.goal).trim().slice(0, 100)
    const tasks = tasksOf(text) // throws, listing every problem, before the spec reaches the user
    checkSpec(text) // a Base or Branch that is no git ref, a Regression test section with no command, no file or a path outside the repo, a Real test bullet that is no case: refused here, not after approval
    const done = this.stage(runId, 'approve', { spec: { title, text, sha256: sha256(text) }, criteria: parseCriteria(text), assumptions, questions, tasks: tasks.length ? tasks : undefined, approval: null, approvalFrom: undefined }, { when: (s) => s === 'plan' })
    if (!done) throw stopped()
    return done
  }

  /** Record the human's approval of the spec (verified by the caller against their own message). */
  approveSpec(runId, approval) {
    return this.d.store.update(runId, (r) => {
      if (!r.spec) throw new Error('nothing to approve: no spec yet')
      if (r.stage === 'cancelled' || r.stage === 'plan') throw new Error(`run ${r.id} is ${r.stage === 'plan' ? 'being planned' : 'stopped'}: nothing to approve`)
      if (approval.sha256 !== r.spec.sha256) throw new Error('the spec changed after you saw it; read it again and approve that version')
      r.approval = approval
    })
  }

  // ---------------------------------------------------------------- worktree
  /** A worktree folder that exists must still be a git work tree. One git forgot may hold work git cannot see: it is never reused, deleted or re-made in place. */
  async requireWorkTree(run, wt) {
    if (await isWorkTree(this.d.run, wt.path)) return
    throw new Error(`run ${run.id}: git no longer recognises the worktree ${wt.path} (branch ${wt.branch}); it may hold work git cannot see, so move the folder aside and run ardhan resume ${run.id} to re-create it on the branch`)
  }

  /**
   * A continued run's worktree record holds the first phase's base (`firstBase`). One saved without it (a record from before it was
   * kept, or one cut off between the adoption and the line that sets it) gets it from the `continues` lineage here, and the record is updated.
   */
  withFirstBase(run, wt) {
    if (!run.continues || wt.firstBase) return wt
    const firstBase = firstBaseOf(this.d.store, run)
    if (!firstBase) return wt
    this.d.store.update(run.id, (x) => { x.worktree.firstBase = firstBase })
    return { ...wt, firstBase }
  }

  async worktree(runId) {
    const run = this.d.store.get(runId)
    if (run.worktree) {
      if (!run.worktree.removed && existsSync(run.worktree.path)) {
        await this.requireWorkTree(run, run.worktree)
        return this.withFirstBase(run, run.worktree)
      }
      const wt = await this.reviveWorktree(run, run.worktree)
      this.d.store.update(runId, (x) => { x.worktree = wt })
      this.log(run, `worktree re-created ${wt.path} on ${wt.branch}`)
      this.worktreeReady(runId)
      return this.withFirstBase(run, wt)
    }
    const slug = String(run.spec?.title || run.goal).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'change'
    // Under a confined (workspace-write) session the helpers may only write inside the repo: keep the worktree in
    // the repo's own .git folder (every tool ignores it). Otherwise under ~/.dsh/ardhan/worktrees.
    let root = join(ardhanHome(), 'worktrees', run.repo.split(/[\\/]/).pop())
    if (run.wtInRepo) {
      const gd = (await git(this.d.run, run.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
      if (gd) root = join(gd, 'ardhan-wt')
    }
    mkdirSync(root, { recursive: true })
    const fromSpec = parseBase(run.spec?.text)
    const fromBranch = parseBranch(run.spec?.text)
    // a run that continues an existing branch needs only a free folder; a new branch needs a free name too
    const name = await this.freeName(run, root, slug, !run.continues && !fromBranch)
    const path = join(root, name)
    const branch = `feat/${name}`
    if (run.continues) { // a follow-up phase (`ardhan plan --continue`): the earlier run's branch and MR, adopted like a spec `Branch:`
      const earlier = this.d.store.get(run.continues)
      if (!earlier?.worktree?.branch || !earlier.mr?.url) throw new Error(`run ${run.id} continues ${run.continues}, which has no branch and MR to continue`)
      const iid = earlier.mr.adopted?.iid ?? parseMrRef(earlier.mr.url).iid
      if (!iid) throw new Error(`run ${run.id} continues ${run.continues}: no MR number in ${earlier.mr.url}`)
      if (fromSpec || (fromBranch && ![earlier.worktree.branch, `!${iid}`].includes(fromBranch))) throw new Error(`run ${run.id} continues ${run.continues} (branch ${earlier.worktree.branch}, MR !${iid}), but its spec sets ${fromSpec ? `Base: ${fromSpec}` : `Branch: ${fromBranch}`}; a continued run has no base and no other branch. Remove that line.`)
      // The earlier run stays locked until the new worktree holds the branch: a resume of it in between would find its tree gone.
      let release = () => {}
      try { if (this.d.lockRun) release = this.d.lockRun(earlier.id) } catch (e) { throw new Error(`run ${run.id} continues ${earlier.id}: ${String(e?.message ?? e)}. Wait or stop it (ardhan stop ${earlier.id}), then start again`) }
      try {
        // the MR read must still be the earlier run's MR (same url, same source branch) before anything of it is removed
        const adopted = await this.adoptBranch(run, `!${iid}`, path, { expect: { url: earlier.mr.url, branch: earlier.worktree.branch } })
        // the first phase's base, kept for the regression gate and the verify-as-is review (`baseCommit` is this branch's tip)
        const wt = this.withFirstBase(run, adopted)
        this.worktreeReady(runId)
        return wt
      } finally { release() }
    }
    if (fromBranch) {
      if (fromSpec) throw new Error(`the spec sets both Base: ${fromSpec} and Branch: ${fromBranch}; a Branch is continued as it is and has no base. Keep one of them.`)
      const adopted = await this.adoptBranch(run, fromBranch, path)
      this.worktreeReady(runId)
      return adopted
    }
    // a run on Ardhan's own code (`ardhan self`) had its base set in code: a spec's Base line does not move it
    const specWins = fromSpec && !(run.self && run.base)
    if (fromSpec && !specWins) this.log(run, `spec Base: ${fromSpec} ignored: this run on Ardhan's own code starts from ${run.base}`)
    // a remote-tracking name (`origin/develop`) is not a refspec for `git fetch origin`: use the branch name on origin
    const baseName = (specWins ? await this.specBase(run, fromSpec) : run.base ?? projectConfig(run.repo).base)?.replace(/^origin\/(?=.)/, '')
    const base = baseName ? await this.baseCommit(run, baseName, specWins ? 'the spec' : 'the project config') : await head(this.d.run, run.repo)
    const r = await this.addWorktree(run.repo, ['-b', branch, path, base])
    if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim().slice(0, 300)}`)
    await this.claimWorktree(runId, path)
    const wt = { path, branch, baseCommit: base }
    this.d.store.update(runId, (x) => { x.worktree = wt; if (baseName) x.base = baseName })
    this.log(run, `worktree ${path} on ${branch}${baseName ? ` from ${baseName}` : ''}`)
    this.worktreeReady(runId)
    return wt
  }

  /**
   * The first of `slug`, `slug-2`, `slug-3`, ... whose worktree folder under `root` does not exist and, when `newBranch`,
   * whose `feat/` branch is neither local nor on origin. Branch names stay readable (no random tail); the number keeps
   * two runs of one title apart. Origin is asked only when the run pushes (a GitLab or GitHub origin): an origin that
   * cannot be read stops the run, so it never pushes onto a branch somebody else holds.
   */
  async freeName(run, root, slug, newBranch) {
    const forge = newBranch && (await this.remoteOf(run))?.forge
    for (let n = 1; n <= 100; n++) {
      const name = n === 1 ? slug : `${slug}-${n}`
      if (existsSync(join(root, name))) continue
      if (!newBranch) return name
      const ref = `refs/heads/feat/${name}`
      if ((await git(this.d.run, run.repo, ['rev-parse', '-q', '--verify', ref])).code === 0) continue
      if (forge) {
        const ls = await git(this.d.run, run.repo, ['ls-remote', '--heads', 'origin', ref], { timeoutMs: 60_000 })
        if (ls.code !== 0) throw new Error(`cannot read origin to pick a free branch name for feat/${name}: ${(ls.stderr || ls.stdout).trim().slice(-300) || `exit ${ls.code}`}`)
        if (ls.stdout.trim()) continue
      }
      return name
    }
    throw new Error(`no free branch name: feat/${slug} up to feat/${slug}-100 are all taken`)
  }

  /** The path of the worktree that holds `branch` in `run`'s clone (`git worktree list`), or undefined. */
  async branchHolderPath(run, branch) {
    const listed = (await git(this.d.run, run.repo, ['worktree', 'list', '--porcelain'])).stdout.split(/\r?\n\r?\n/)
    return listed.map((b) => b.split(/\r?\n/)).find((l) => l.includes(`branch refs/heads/${branch}`))?.find((l) => l.startsWith('worktree '))?.slice('worktree '.length)
  }

  /**
   * Mark a worktree Ardhan made for `runId`: a file in the worktree's own git folder (`<common>/worktrees/<name>/ardhan-run`).
   * Git deletes that folder with the worktree, so a checkout somebody makes later at the same path has no marker of this run.
   * The marker only rules out a run that differs from the record (freeBranchHolder); a worktree with no marker (made before
   * markers, or a failed write) is decided by the record's path match.
   */
  async claimWorktree(runId, path) {
    const gd = (await git(this.d.run, path, ['rev-parse', '--path-format=absolute', '--git-dir'])).stdout.trim()
    if (gd) try { writeFileSync(join(gd, 'ardhan-run'), runId) } catch { /* no marker, see above */ }
  }

  /**
   * A run that adopts a branch needs it free, and git lets only one worktree hold a branch. The Ardhan run whose worktree holds
   * it (found through `git worktree list`; its record must be of the same clone, by git common directory, and the worktree
   * must not carry another run's marker, see claimWorktree) is freed, through removeWorktree, when that run is not running, not
   * locked, and no tree of it (its own or a task's) has changes or cannot be checked; else this throws and nothing is removed.
   * A holder that is no Ardhan run (the main checkout, a user's own worktree) is never touched: git's own error comes at
   * `worktree add` (adoptBranch), or addExistingBranch names the path. Only the worktree that holds the branch goes, and without force: a change that
   * appears after the check still stops the removal. When the holder is a task worktree of another run (taskWorktree,
   * reviveWorktree), only that task worktree goes, after its own tree is checked, and its task record gets `removed`; the run's own
   * worktree and its other task worktrees stay. adoptBranch calls this after its own checks and passes the local tip it
   * checked (`tip`, '' for none): the tip is read again under the holder's lock, before the removal, so a commit the holder
   * made in between is never dropped.
   * → a function that lets the holder's lock go: call it once the new worktree holds the branch (a resume of the holder in
   * between would find its tree gone). `held` is the id of a run whose lock the caller already holds (a `--continue` run holds the
   * lock of its earlier run), so it is not taken twice.
   */
  async freeBranchHolder(run, branch, tip, held) {
    const real = (p) => { try { return realpathSync(p) } catch { return dirname(p) === p ? p : join(real(dirname(p)), basename(p)) } } // a missing folder: its parent's real path
    const at = await this.branchHolderPath(run, branch)
    if (!at) return () => {}
    const common = async (repo) => { const r = await git(this.d.run, repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']); return r.code === 0 && r.stdout.trim() ? real(r.stdout.trim()) : null }
    const mine = await common(run.repo)
    let holder, own
    for (const r of this.d.store.list(Infinity)) {
      if (!mine || r.id === run.id) continue
      const hit = [{ wt: r.worktree }, ...(r.tasks ?? []).map((task) => ({ wt: task.worktree, task }))].find(({ wt }) => wt?.path && !wt.removed && real(wt.path) === real(at))
      if (hit && await common(r.repo) === mine) { holder = r; own = hit; break }
    }
    if (!holder) return () => {}
    const { wt, task } = own
    const why = holder.id === held ? `run ${run.id} continues ${holder.id}, whose worktree ${wt.path} holds branch ${branch}` : `worktree ${wt.path} of run ${holder.id} holds branch ${branch}`
    // running and lock first: nothing of the holder (not even a prune of its missing folder) is touched before both are clear
    if (this.active.has(holder.id) || (alive(holder.executor?.pid) && !holder.executor.endedAt)) throw new Error(`${why}: run ${holder.id} is still running. Stop it (ardhan stop ${holder.id}) or wait, then start again`)
    let release = () => {}
    try { if (this.d.lockRun && holder.id !== held) release = this.d.lockRun(holder.id) } catch (e) { throw new Error(`${why}: ${String(e?.message ?? e)}. Wait or stop it (ardhan stop ${holder.id}), then start again`) }
    try {
      if (!existsSync(wt.path)) { await git(this.d.run, run.repo, ['worktree', 'prune']); return release }
      const gd = (await git(this.d.run, wt.path, ['rev-parse', '--path-format=absolute', '--git-dir'])).stdout.trim()
      let marker = ''
      if (gd) try { marker = readFileSync(join(gd, 'ardhan-run'), 'utf8').trim() } catch { /* none: made before markers, or the write failed */ }
      if (marker && marker !== holder.id) throw new Error(`${why}, but the worktree at ${wt.path} carries the marker of run ${marker}, not ${holder.id}, so it was not removed. If it is yours to remove: git worktree remove ${wt.path}, then start again`)
      // a stopped team run keeps its partial work uncommitted in the task worktrees: those are checked too, though they are not removed
      // (a task worktree that holds the branch goes alone: only its own tree is checked)
      const trees = task ? [wt.path] : [wt.path, ...(holder.tasks ?? []).map((t) => t.worktree).filter((w) => w?.path && !w.removed && existsSync(w.path)).map((w) => w.path)]
      for (const p of trees) {
        const st = await this.statusOf(holder.id, p)
        if (st.code !== 0) throw new Error(`${why}: could not check ${p} for uncommitted changes (${(st.stderr || st.stdout).trim().slice(0, 200) || `exit ${st.code}`}), so nothing was removed. Repair that tree so git status works there, or stop the run and remove the tree by hand (ardhan stop ${holder.id})`)
        const dirty = st.stdout.trim()
        if (dirty) throw new Error(`${why}, and ${p === wt.path ? 'it' : p} has uncommitted changes (${dirty.split('\n').length} path(s)). Commit or discard them there (or ardhan stop ${holder.id}), then start again`)
      }
      // the holder may have committed since adoptBranch looked at the local branch (it is locked now, and cannot go on)
      const now = (await git(this.d.run, run.repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`])).stdout.trim()
      if (now !== tip) throw new Error(`${why}: the branch moved from ${tip ? tip.slice(0, 8) : '(none)'} to ${now.slice(0, 8) || '(none)'} while checking, so nothing was removed. Push or reset it, then start again`)
      if (task) {
        const left = this.linksLeft(holder.id, wt.path, holder.repo)
        if (left) throw new Error(`${why}: a linked node_modules there could not be removed, so nothing was removed: ${left}`)
        await this.dropInstalledDeps(holder.id, wt.path)
        const r = await this.queueWorktree(run.repo, ['remove', wt.path])
        this.linksLeft(holder.id, wt.path, holder.repo) // git cannot delete deep node_modules paths on Windows, see removeWorktree
        if (existsSync(wt.path)) throw new Error(`${why}: it could not be removed (no force was used): ${(r.stderr || r.stdout).trim().slice(0, 200) || `exit ${r.code}`}`)
        await this.queueWorktree(run.repo, ['prune'])
        this.d.store.update(holder.id, (x) => { x.tasks.find((y) => y.id === task.id).worktree.removed = true })
        this.log({ id: holder.id }, `worktree of ${task.id} removed (branch ${branch} kept): run ${run.id} needs the branch`)
      } else if (!(await this.removeWorktree(holder.id, { safe: true }))) throw new Error(`${why}: it could not be removed (no force was used)`)
    } catch (e) { release(); throw e }
    return release
  }

  /**
   * The tip of a run's branch, with no worktree made: the local branch, else origin's after a fetch (a cached origin/<branch>
   * alone is not proof: origin may have deleted the branch since, so the fetch must succeed). → { sha, local, fetched } where
   * `sha` is null when the branch is neither, and `fetched` is the fetch result (absent for a local branch).
   */
  async branchTip(run, wt = run.worktree) {
    const g = (args, opts) => git(this.d.run, run.repo, args, opts)
    const tip = async (ref) => { const r = await g(['rev-parse', '--verify', '-q', `${ref}^{commit}`]); return r.code === 0 ? r.stdout.trim() : null }
    const local = await tip(`refs/heads/${wt.branch}`)
    if (local) return { sha: local, local: true }
    const fetched = await g(['fetch', 'origin', wt.branch], { timeoutMs: 120_000 })
    return { sha: fetched.code === 0 ? await tip(`refs/remotes/origin/${wt.branch}`) : null, local: false, fetched }
  }

  /**
   * `git worktree add` of the existing local branch `branch` (at `tip`): the worktree of another run that holds it is freed first
   * (freeBranchHolder), and its lock is kept until the add is done. A holder no run records is never touched: this throws,
   * naming it, rather than git's bare "already used by worktree". → the add result.
   */
  async addExistingBranch(run, branch, tip, args) {
    const release = await this.freeBranchHolder(run, branch, tip)
    try {
      const left = await this.branchHolderPath(run, branch)
      if (left) throw new Error(`branch ${branch} is held by the worktree ${left}, which no other Ardhan run records, so it was not removed. Remove it or check out another branch there, then start again`)
      return await this.addWorktree(run.repo, args)
    } finally { release() }
  }

  /**
   * A worktree record whose folder was removed (`ardhan clean`) or is gone: make the folder again at the same path on
   * the record's own branch, at the local branch tip, else at origin's. `baseCommit` stays (the review and the baseline
   * keep their meaning). A branch that is neither local nor on origin stops the run: no branch is made. → the record, not `removed`.
   */
  async reviveWorktree(run, wt) {
    await git(this.d.run, run.repo, ['worktree', 'prune']) // a record of the missing folder would block the add
    const tip = await this.branchTip(run, wt)
    if (!tip.sha) throw new Error(`run ${run.id}: branch ${wt.branch} is neither a local branch nor on origin (git fetch origin ${wt.branch}: ${tip.fetched.code === 0 ? 'no ref' : tip.fetched.stderr.trim().slice(0, 200)}), so its worktree ${wt.path} cannot be re-created`)
    const add = await (tip.local ? this.addExistingBranch(run, wt.branch, tip.sha, [wt.path, wt.branch]) : this.addWorktree(run.repo, ['-b', wt.branch, wt.path, `origin/${wt.branch}`]))
    if (add.code !== 0) throw new Error(`run ${run.id}: re-creating the worktree ${wt.path} on ${wt.branch} failed: ${add.stderr.trim().slice(0, 300)}`)
    await this.claimWorktree(run.id, wt.path)
    const { removed, ...fresh } = wt
    return fresh
  }

  /** The branch the spec's `Base:` names: `!N` is the source branch of MR N. A read that fails stops the run: no fallback to the project base. */
  async specBase(run, ref) {
    return /^!\d+$/.test(ref) ? (await this.specMr(run, ref, 'spec Base')).sourceBranch : ref
  }

  /**
   * The MR a spec line points at, read from the forge: `!N`, or (for `Branch:`) a branch name, found through its open MR on
   * the host. A failed read, a fork and an MR without a source branch stop the run: nothing falls back to HEAD or to
   * another repository. `label` names the spec line in the messages.
   */
  async specMr(run, ref, label) {
    const forge = (await this.remoteOf(run))?.forge
    if (!forge) throw new Error(`${label} ${ref}: no GitLab or GitHub origin to read the MR from`)
    let iid = /^!(\d+)$/.exec(ref)?.[1]
    if (!iid) {
      checkBranchName(ref, 'the spec', 'branch')
      const found = await readBody(this.d.run, forge, { cwd: run.repo, branch: ref })
      if (!found.ok) throw new Error(`${label} ${ref}: no open MR found for the branch: ${found.error}`)
      iid = parseMrRef(found.url).iid
      if (!iid) throw new Error(`${label} ${ref}: no MR number in ${found.url}`)
    }
    const mr = await readMr(this.d.run, forge, { cwd: run.repo, iid: Number(iid) })
    if (!mr.ok) throw new Error(`${label} ${ref}: could not read the MR: ${mr.error}`)
    // a fork's branch is not on origin: origin/<name> could be unrelated code, so it is refused (shortcut: no cross-repository branches)
    if (mr.fork) throw new Error(`${label} ${ref}: MR ${iid} comes from a fork${label === 'spec Base' ? '; name its parent branch on origin instead' : ''}`)
    if (typeof mr.sourceBranch !== 'string' || !mr.sourceBranch.trim()) throw new Error(`${label} ${ref}: the MR read has no source branch`)
    if (!/^!/.test(ref) && mr.sourceBranch !== ref) throw new Error(`${label} ${ref}: the MR found for it is from branch ${mr.sourceBranch}`)
    return mr
  }

  /**
   * `- Branch:` in the spec: continue the open MR's own branch at origin's tip (no new branch, no start commit, no new MR).
   * The MR becomes `run.mr`, marked `adopted`, so every checkpoint writes only Ardhan's section into its description.
   * `baseCommit` is the tip: the run's own diff and baseline start there.
   */
  async adoptBranch(run, ref, path, { expect } = {}) {
    const mr = await this.specMr(run, ref, 'spec Branch')
    if (mr.state !== 'opened') throw new Error(`spec Branch ${ref}: MR ${mr.iid} is ${mr.state}, not open`)
    // a continued run: the number must still name the earlier run's own MR (project and branch), not what origin points it at now
    const sameMr = (a, b) => (mrKey(a) ?? a) === (mrKey(b) ?? b)
    if (expect && (!sameMr(mr.webUrl, expect.url) || mr.sourceBranch !== expect.branch)) throw new Error(`run ${run.id} continues run ${run.continues}, whose MR is ${expect.url} (branch ${expect.branch}), but ${ref} now reads as ${mr.webUrl} (branch ${mr.sourceBranch}). Nothing was removed or made`)
    const name = mr.sourceBranch
    checkBranchName(name, `MR ${mr.iid}`, 'branch')
    const g = (args, opts) => git(this.d.run, run.repo, args, opts)
    const fetched = await g(['fetch', 'origin', name], { timeoutMs: 120_000 })
    const rev = async (ref) => (await g(['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout.trim()
    const tip = fetched.code === 0 ? await rev(`refs/remotes/origin/${name}`) : ''
    if (!tip) throw new Error(`spec Branch ${ref}: branch ${name} of MR ${mr.iid} could not be fetched from origin: ${fetched.stderr.trim().slice(0, 200) || 'no ref'}`)
    const local = await rev(`refs/heads/${name}`)
    // a local branch that is ahead or diverged holds work origin lacks: it is not ours to move or overwrite
    if (local && local !== tip && (await g(['merge-base', '--is-ancestor', local, tip])).code !== 0) throw new Error(`spec Branch ${ref}: local branch ${name} has commits that origin/${name} lacks; push or reset it first`)
    const release = await this.freeBranchHolder(run, name, local, run.continues) // the worktree that holds the branch goes only now, after every check that can refuse
    try {
      let add
      if (!local) add = await this.addWorktree(run.repo, ['-b', name, path, `origin/${name}`])
      else {
        // moved only from the tip that was checked (update-ref's old value), and never under a worktree that still holds it
        // (a checkout that is no Ardhan run's): then `worktree add` gives git's error and the branch stays
        if (local !== tip && !(await this.branchHolderPath(run, name))) {
          const ff = await g(['update-ref', `refs/heads/${name}`, tip, local])
          if (ff.code !== 0) throw new Error(`spec Branch ${ref}: could not move local branch ${name} from ${local.slice(0, 8)} to origin's tip: ${ff.stderr.trim().slice(0, 300)}`)
        }
        add = await this.addWorktree(run.repo, [path, name])
      }
      if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim().slice(0, 300)}`)
      await this.claimWorktree(run.id, path)
    } finally { release() }
    const wt = { path, branch: name, baseCommit: tip }
    const forge = (await this.remoteOf(run)).forge
    this.d.store.update(run.id, (x) => { x.worktree = wt; x.mr = { url: mr.webUrl, forge, adopted: { iid: mr.iid, seen: tip } } })
    this.log(run, `worktree ${path} on ${name}, the branch of MR ${mr.iid} (${mr.webUrl}); no new branch and no new MR`)
    return wt
  }

  /** The commit of a base branch (`where` names the setting it came from): origin's after a fetch, else the local branch. */
  async baseCommit(run, name, where = 'the project config') {
    checkBranchName(name, where)
    const fetched = await git(this.d.run, run.repo, ['fetch', 'origin', name], { timeoutMs: 120_000 })
    for (const ref of fetched.code === 0 ? [`refs/remotes/origin/${name}`, `refs/heads/${name}`] : [`refs/heads/${name}`]) {
      const r = await git(this.d.run, run.repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])
      if (r.code === 0) return r.stdout.trim()
    }
    throw new Error(`base branch ${name} not found: git fetch origin ${name} ${fetched.code === 0 ? 'ok but no ref' : `failed (${fetched.stderr.trim().slice(0, 200)})`}, and no local branch ${name}`)
  }

  /** A worktree for one task on `<run branch>-<task id>`, started at `fromCommit`, beside the run's worktree. Returns the existing one when there is one. */
  async taskWorktree(runId, taskId, fromCommit) {
    const run = this.d.store.get(runId)
    const task = unitOf(run, taskId)
    if (task.worktree) {
      if (!task.worktree.removed && existsSync(task.worktree.path)) {
        await this.requireWorkTree(run, task.worktree)
        return task.worktree
      }
      const wt = await this.reviveWorktree(run, task.worktree)
      this.d.store.update(runId, (x) => { unitOf(x, taskId).worktree = wt })
      this.log(run, `worktree re-created ${wt.path} on ${wt.branch} for ${taskId}`)
      this.worktreeReady(runId)
      return wt
    }
    if (!run.worktree?.path) throw new Error(`run ${runId} has no worktree yet`)
    const suffix = taskId.toLowerCase()
    const branch = `${run.worktree.branch}-${suffix}`
    const path = `${run.worktree.path}-${suffix}`
    // A continued run (plan --continue) adopts the earlier phase's branch, so that phase's task branches may still exist.
    // One already merged into `fromCommit` holds nothing new: reset it there. Unmerged commits are never reset.
    let flag = '-b'
    const local = await git(this.d.run, run.repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`])
    if (local.code === 0) {
      if ((await git(this.d.run, run.repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, fromCommit])).code !== 0) {
        throw new Error(`branch ${branch} already exists with commits not on the run branch; merge or delete it, then resume`)
      }
      flag = '-B'
    }
    const r = flag === '-B' ? await this.addExistingBranch(run, branch, local.stdout.trim(), [flag, branch, path, fromCommit]) : await this.addWorktree(run.repo, [flag, branch, path, fromCommit])
    if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim().slice(0, 300)}`)
    const wt = { path, branch, baseCommit: fromCommit }
    this.d.store.update(runId, (x) => { unitOf(x, taskId).worktree = wt })
    this.log(run, `worktree ${path} on ${branch} for ${taskId}`)
    this.worktreeReady(runId) // the Orca row nests under the run's and gets its card
    return wt
  }

  /**
   * Merge a task's branch into the run's worktree (--no-ff). A conflict is aborted: the run's worktree is left as it was.
   * `at` (a repair lane): { sha, into } merges that very commit, only into a clean run worktree still at `into`; else
   * { merged: false, moved: true }.
   */
  async mergeTask(runId, taskId, at) {
    const run = this.d.store.get(runId)
    const task = unitOf(run, taskId)
    if (!task.worktree?.branch) throw new Error(`task ${taskId} has no worktree`)
    const cwd = run.worktree.path
    const merging = async () => (await git(this.d.run, cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0
    // someone else's unfinished merge is not ours to abort
    if (await merging()) throw new Error(`a merge is already in progress in ${cwd}; finish or abort it first`)
    if (at) {
      const st = await this.statusOf(runId, cwd)
      if (st.code !== 0 || porcelainDirty(st.stdout) || (await head(this.d.run, cwd)) !== at.into) return { merged: false, moved: true }
    }
    // a repo's commit-msg hook judges this subject too, so it is a conventional one
    const what = at ? ['-m', `chore(repair): merge the ${taskId} repair`, '-m', `From ${task.worktree.branch}`, at.sha] : [task.worktree.branch]
    const m = await git(this.d.run, cwd, ['merge', '--no-ff', '--no-edit', '--no-gpg-sign', ...what], { env: await this.identity(runId) })
    if (m.code !== 0) {
      const conflicts = (await git(this.d.run, cwd, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      // abort only a merge this call started (git refused before starting → nothing to abort)
      if (await merging()) {
        const a = await git(this.d.run, cwd, ['merge', '--abort'])
        if (a.code !== 0) throw new Error(`merging ${taskId} failed and git merge --abort failed in ${cwd}: ${(a.stderr || a.stdout).trim().slice(0, 300)}`)
      }
      this.log(run, `merging ${taskId} failed${conflicts.length ? ` with conflicts in ${conflicts.join(', ')}` : ''}; run worktree left as it was`)
      return { merged: false, conflicts, ...(conflicts.length ? {} : { error: (m.stderr || m.stdout).trim().slice(0, 300) }) }
    }
    const h = await head(this.d.run, cwd)
    // The merge commit itself was never checked (tasks pass on separate trees; the merged tree may fail). What was
    // checked is the task's own head, now in the run branch's history: that is the last verified commit until the
    // integration checks pass on the merged tree.
    this.d.store.update(runId, (x) => {
      const u = unitOf(x, taskId)
      u.mergedHead = h
      if (u.checkedHead) x.verified = { head: u.checkedHead, at: Date.now() }
    })
    this.log(run, `merged ${taskId} at ${h.slice(0, 10)}`)
    return { merged: true, head: h }
  }

  /** Which checks (per test) fail on `commit`: a run of them on a separate checkout, cached per commit (loop.js baseFailuresAt). Not saved into the run. */
  async failuresAt(runId, commit, checks, signal) {
    return baseFailuresAt(this.d.run, this.d.store.get(runId).repo, commit, checks.filter((c) => c.stage !== 'full'), { signal, cacheDir: join(ardhanHome(), 'baseline'), onNote: (t) => this.log({ id: runId }, t) })
  }

  /**
   * Baseline: which checks (per test) already fail on the base commit; their failures never block this run. Runs on a
   * separate checkout of the base (loop.js baseFailuresAt, cached per commit), so it can run beside the implementer.
   */
  async baselineFailures(runId, wt, checks, signal) {
    const known = await this.failuresAt(runId, wt.baseCommit, checks, signal)
    if (Object.keys(known).length) this.log({ id: runId }, `already failing before any change (ignored unless made worse): ${Object.keys(known).join(', ')}`)
    this.d.store.update(runId, (x) => { x.baseFailures = known; x.baseFailuresV = VERDICTS })
    return known
  }

  /**
   * Which of the named checks fail on the base commit: the run's baseline first, then (only for names it does not list)
   * one run of those checks on the base. Not saved into the run. [] when the base cannot be run.
   */
  async baseFailing(runId, wt, names, ctx) {
    const known = (await ctx.baseline) ?? {}
    const missing = names.filter((n) => !known[n])
    if (!missing.length) return names
    const found = await baseFailuresAt(this.d.run, this.d.store.get(runId).repo, wt.baseCommit, ctx.checks.filter((c) => missing.includes(c.name) && c.stage !== 'full'), { signal: ctx.signal, cacheDir: join(ardhanHome(), 'baseline'), onNote: (t) => this.log({ id: runId }, t) })
    return names.filter((n) => known[n] || found[n])
  }

  /**
   * Which of the failing test `names` of check `check` fail again when run alone on the base commit: one run of just those names
   * (checks.js onlyTests, cached per commit like any base run). The narrowed command is made from the base commit's own package.json
   * (the checkout it runs in), never the head's: a script that differs there may not run the same program. [] when the check cannot be
   * narrowed to names or the base cannot be run.
   */
  async baseTests(runId, wt, check, names, ctx) {
    const repo = this.d.store.get(runId).repo
    const manifest = await git(this.d.run, repo, ['show', `${wt.baseCommit}:package.json`])
    const only = onlyTests(ctx.checks.find((c) => c.name === check), names, wt.path, { manifest: manifest.code === 0 ? manifest.stdout : '' })
    if (!only) return []
    const found = await baseFailuresAt(this.d.run, repo, wt.baseCommit, [only], { signal: ctx.signal, cacheDir: join(ardhanHome(), 'baseline'), onNote: (t) => this.log({ id: runId }, t) })
    return names.filter((n) => found[check]?.names?.includes(n))
  }

  // ---------------------------------------------------------------- the loop
  /**
   * Run the loop and return its result at once: the outcome is stored and sent, a slow model never delays it. The retro
   * runs behind it in the background (`this.retros.get(runId)` settles when it is done; a host that exits awaits it).
   */
  async execute(runId, parent) {
    const out = await this.executeLoop(runId, parent)
    const p = this.retro(runId, parent).catch(() => {}).finally(() => this.retros.delete(runId))
    this.retros.set(runId, p)
    return out
  }

  /**
   * The retro: the facts of the finished run (lessons.js factsOf) → the `cheap` role, read-only, turns them into at
   * most 3 lessons → saved per repo, or as Ardhan's own lessons (SELF, which self.js fixes) when they are about Ardhan.
   * A self-fix run (`run.self`) files no Ardhan lessons, so a fix never feeds itself. Nothing to say, `"lessons": false`,
   * or any failure: logged or skipped, never thrown.
   */
  async retro(runId, parent) {
    try {
      const run = this.d.store.get(runId)
      if (!run || projectConfig(run.repo).lessons === false) return null
      const facts = factsOf(run) // a stopped run: only the user's corrections
      if (!facts.length) return null
      // a given-up issue stays known: a repeat bumps it instead of filing it again under a new id, where it would be fixed after all
      const known = loadLessons(SELF).filter((l) => !l.fix?.merged).map((l) => ({ id: l.id, text: l.text }))
      // cwd is the repo, not the run's worktree: a resumed run may be editing that worktree while the retro still reads
      const res = await this.agent(runId, 'retro', 'cheap', { parent, cwd: run.repo, prompt: retroPrompt(facts, known, loadLessons(run.repo)), schema: RETRO_SCHEMA, readOnly: true, signal: AbortSignal.timeout(RETRO_TIMEOUT_MS) })
      if (!res.ok || !Array.isArray(res.structured?.lessons)) throw new Error(res.error ?? 'no structured answer')
      const list = res.structured.lessons.slice(0, 3).map((l) => ({ text: l?.text, kind: l?.kind, runId, about: l?.about, sameAs: l?.same_as || undefined }))
      const mine = list.filter((l) => l.about === 'ardhan')
      const { added, bumped } = addLessons(run.repo, list.filter((l) => l.about !== 'ardhan'))
      const self = run.self ? { added: 0, bumped: 0 } : addLessons(SELF, mine)
      this.d.store.update(runId, (x) => { x.retro = { added, bumped, ...((self.added || self.bumped) && { self }), at: Date.now() } })
      this.log({ id: runId }, `retro: ${added} new lesson(s)${bumped ? `, ${bumped} seen again` : ''}${self.added || self.bumped ? `; Ardhan itself: ${self.added} new, ${self.bumped} seen again (ardhan self)` : ''}`)
      return { added, bumped, self }
    } catch (e) {
      try { this.log({ id: runId }, `retro skipped: ${String(e?.message ?? e).slice(0, 200)}`) } catch { /* a retro never breaks a run */ }
      return null
    }
  }

  async executeLoop(runId, parent) {
    const controller = new AbortController()
    this.active.set(runId, controller)
    const { signal } = controller
    try {
      const run = this.d.store.get(runId)
      const cfg = { ...RUN_DEFAULTS, ...projectConfig(run.repo) }
      const style = this.style(run)
      this.d.store.update(runId, (x) => { x.style = style; x.execStartedAt ??= Date.now(); delete x.paused })
      await this.ticketStarted(runId, !run.worktree)
      const compress = this.compressor(runId, style)
      const depsTried = new Set() // a stamp whose install was tried is not tried again in this execution
      this.failedInstalls.delete(runId)
      const wt = await this.step(runId, 'worktree', 'Worktree + deps', async () => {
        const w = await this.worktree(runId)
        // install dependencies when the worktree has none, or the lockfile or a manifest changed since the last install (node projects)
        await this.syncDeps(runId, w, depsTried, signal)
        return w
      })
      if (!run.gitDir) {
        const gd = (await git(this.d.run, wt.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
        this.d.store.update(runId, (x) => { x.gitDir = gd || undefined })
      }
      const { checks } = detectChecks(wt.path, projectConfig(run.repo)) // settings by the project's folder name, not the worktree's
      // The baseline runs on a separate checkout of the base commit. It starts the first time a failing check needs it (the first `await`),
      // never before the head's own checks have shown they can start: a check that cannot start blocks the run with no base run at all.
      let baselineRun
      const stored = this.d.store.get(runId) // read again: the install may just have dropped them
      const known = stored.baseFailuresV === VERDICTS ? stored.baseFailures : undefined
      const baseline = known ? Promise.resolve(known) : { then: (ok, no) => (baselineRun ??= this.baselineFailures(runId, wt, checks, signal)).then(ok, no) }
      const ctx = { parent, signal, cfg, style, compress, baseline, baselineSeen: Boolean(known), resumed: Boolean(run.execStartedAt), resumedFrom: run.stage, seenUnits: new Set(), depsTried, checks, perRound: roundChecks(checks), final: finalChecks(checks) }
      this.d.store.update(runId, (x) => { x.checkCommands = checks.map((c) => ({ name: c.name, command: c.command })) })
      // A new worktree: push the bare branch (no commit added) and open the draft MR where the forge allows one with no
      // commits, so the run is visible from the start (before any agent runs).
      if (!run.worktree) {
        await this.remoteOf(this.d.store.get(runId)) // read the real push url now, before an agent can touch the repo
        this.stage(runId, 'implement')
        if ((await this.publish(runId, 'start')).paused) return this.d.store.get(runId)
      }
      // A spec with tasks is built by a team; the whole branch then gets one verification round (verifyFirst).
      const team = Boolean(run.tasks?.length)
      if (team) {
        await this.releaseLanes(runId) // of a repair round a crash cut off, or whose work a block left unsaved
        const stopped = await this.runTeam(runId, wt, ctx)
        if (stopped) return stopped
      }
      const res = await this.runUnit(runId, { key: 'run', path: wt.path, baseCommit: wt.baseCommit, spec: run.spec?.text, goal: run.goal, ...(team && { verifyFirst: true }) }, ctx)
      if (signal.aborted) return this.stop(runId, 'cancelled', 'stopped by you') // a stop wins over whatever the loop reached in the same moment
      if (res.outcome === 'ready') return await this.ready(runId, wt, signal, res.head) // awaited: the controller stays in `active` (a stop finds it) while learn runs
      if (res.outcome === 'paused') return res.halted ? this.d.store.get(runId) : this.pause(runId, res.reason, res.detail, res.resetAt)
      return this.stop(runId, res.reason, res.detail)
    } catch (error) {
      if (signal.aborted) return this.stop(runId, 'cancelled', 'stopped by you')
      return this.stop(runId, 'error', String(error?.message ?? error))
    } finally {
      this.active.delete(runId)
    }
  }

  /** The record that holds a unit's loop state: the run itself for 'run', else that task's entry in run.tasks. */
  unitState(runId, key) { return unitOf(this.d.store.get(runId), key) }

  /**
   * The team path: engineers work on independent tasks at once, each in its own worktree through runUnit, and an
   * integrator merges each finished task into the run's branch, one merge at a time. A task that ends blocked stops
   * only its dependents. Returns the run record when the run paused or stopped here, null when every task is merged
   * (the caller then runs the integration round on the run's own worktree).
   * `ctx`: the runUnit context of the run.
   */
  async runTeam(runId, wt, ctx) {
    const { cfg } = ctx
    const own = new AbortController() // aborts the running tasks when one of them fails for real
    const tctx = { ...ctx, signal: AbortSignal.any([ctx.signal, own.signal]), final: [] } // whole-suite checks are the integration round's job
    const tasks = () => this.d.store.get(runId).tasks
    // runUnit keeps the files a task changed in the task entry's `files`, so the owned files and the dependencies
    // are read from the spec again (tasksOf is what planned them)
    const defs = tasksOf(this.d.store.get(runId).spec.text)
    const states = () => Object.fromEntries(tasks().map((t) => [t.id, t.state ?? 'pending']))
    const setTask = (id, patch) => { const u = this.updateUnit(runId, id, (t) => Object.assign(t, patch)); this.worktreeReady(runId); return u } // the task's Orca card follows its state
    // a run that died mid-task: its running tasks start again, on their worktree and with their history
    this.d.store.update(runId, (r) => { for (const t of r.tasks) if (t.state === 'running') t.state = 'pending' })
    this.stage(runId, 'implement')
    let mergeQueue = Promise.resolve() // shortcut: one merge at a time keeps the run's worktree simple; fine for 6 tasks
    // after a remote_diverged pause the user merges or rebases in the run worktree: the engine stops touching it,
    // and a task that is ready stays `ready` (read from the store, so a merge already queued sees the pause too)
    const diverged = () => this.d.store.get(runId).paused?.reason === 'remote_diverged'
    const merge = (id) => { const p = mergeQueue.then(() => diverged() ? { skipped: true } : this.mergeTask(runId, id)); mergeQueue = p.catch(() => {}); return p }
    // a checkpoint push waits in the same queue: the run's worktree is never merged into while it is fetched or fast-forwarded
    const publish = (reason) => { const p = mergeQueue.then(() => this.publish(runId, reason)); mergeQueue = p.catch(() => {}); return p }
    let paused = null
    let fatal = null
    let config = null // a task whose check cannot start: the whole run stops with that reason (every task runs the same checks)

    const settle = (id, res) => {
      if (res.outcome === 'paused') { paused ??= res; return setTask(id, { state: 'pending' }) }
      this.log({ id: runId }, `task ${id} blocked (${res.reason}): ${String(res.detail ?? '').slice(0, 300)}`)
      setTask(id, { state: 'blocked', blocked: { reason: res.reason, detail: res.detail } })
      if (res.reason === 'check_config') { config ??= res; own.abort() } // the running tasks are stopped, no other starts
    }
    const build = (id) => {
      const run = this.d.store.get(runId)
      const w = unitOf(run, id).worktree
      return this.runUnit(runId, { key: id, path: w.path, baseCommit: w.baseCommit, spec: run.spec.text, goal: run.goal, task: { ...defs.find((t) => t.id === id), files: ownedFiles(defs, id) } }, tctx)
    }
    const mergeFp = (id) => `merge:${id}`

    /** One task from start to merged (or blocked / paused). A task already `ready` (a resumed run) only merges. */
    const work = async (id) => {
      if (this.unitState(runId, id).state !== 'ready') {
        const w = await this.taskWorktree(runId, id, await head(this.d.run, wt.path))
        await this.prepareDeps(runId, w)
        const res = await build(id)
        if (res.outcome !== 'ready') return settle(id, res)
        setTask(id, { state: 'ready' })
      }
      let m = await merge(id)
      if (m.skipped) return
      // the first conflict goes back to the task's engineer: the run branch is merged into the task's worktree
      // so the conflict markers are there, and the engineer resolves them in one repair round
      if (!m.merged && m.conflicts?.length && !this.unitState(runId, id).counts?.[mergeFp(id)]) {
        const w = await this.taskWorktree(runId, id, await head(this.d.run, wt.path)) // a ready task's worktree may have been cleaned
        await this.prepareDeps(runId, w)
        const branch = this.d.store.get(runId).worktree.branch
        await git(this.d.run, w.path, ['merge', '--no-edit', '--no-gpg-sign', branch], { env: await this.identity(runId) })
        const files = (await git(this.d.run, w.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((s) => s.trim()).filter(Boolean)
        // from here the task's change is measured against the run commit it merged in, not the old base (the scope check)
        const merged = (await git(this.d.run, w.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim()
        const item = { fp: mergeFp(id), text: `Merging the run branch ${branch} into your task branch stopped on conflicts in: ${(files.length ? files : m.conflicts).join(', ')}. The conflict markers are in your worktree. Resolve them keeping both sides' intent, then git add and git commit to finish the merge. Change nothing else.` }
        this.updateUnit(runId, id, (u) => {
          u.state = 'running'
          u.counts = { ...u.counts, [item.fp]: 1 }
          u.pendingItems = [item]
          if (merged) u.worktree = { ...u.worktree, baseCommit: merged }
        })
        this.log({ id: runId }, `merge conflict in ${id}: ${files.join(', ')}; the engineer resolves it in the task's worktree`)
        const res = await build(id)
        if (res.outcome !== 'ready') return settle(id, res)
        setTask(id, { state: 'ready' })
        m = await merge(id)
        if (m.skipped) return
      }
      if (!m.merged) return settle(id, { outcome: 'blocked', reason: m.conflicts?.length ? 'merge_conflict' : 'merge_failed', detail: m.conflicts?.length ? `conflicts in ${m.conflicts.join(', ')}` : m.error })
      setTask(id, { state: 'merged' })
      if ((await publish(`${id} merged`)).paused) paused ??= { diverged: true } // the run is already marked paused: no new task starts
    }

    // the scheduler: one promise per task in flight; whichever settles first wakes it to start what is runnable now
    const running = new Map()
    const start = (id) => {
      const p = work(id).catch((e) => { if (config) return; fatal ??= e; own.abort() }).finally(() => running.delete(id)) // a task stopped by a config stop ends in an abort of its own: not a failure
      running.set(id, p)
    }
    for (;;) {
      if (!paused && !fatal && !config) {
        // a ready task still holds its slot: it waits for its merge and may go back to its engineer to resolve a conflict
        const held = Object.fromEntries(Object.entries(states()).map(([id, s]) => [id, s === 'ready' ? 'running' : s]))
        for (const id of nextTasks(defs, held, { maxParallel: cfg.maxEngineers })) { setTask(id, { state: 'running' }); start(id) }
      }
      for (const t of tasks()) if (t.state === 'ready' && !running.has(t.id) && !fatal && !config && !diverged()) start(t.id)
      if (!running.size) break
      await Promise.race(running.values())
    }
    if (fatal) throw fatal
    if (config) return this.stop(runId, 'check_config', config.detail) // the reason and detail of the task, not a task_blocked summary
    if (paused) return paused.diverged ? this.d.store.get(runId) : this.pause(runId, paused.reason, paused.detail, paused.resetAt)
    const now = tasks()
    const status = teamStatus(defs, states())
    if (status.done) return null
    const blocked = now.filter((t) => t.state === 'blocked').map((t) => `${t.id} blocked (${t.blocked?.reason}${t.blocked?.detail ? `: ${String(t.blocked.detail).slice(0, 200)}` : ''})`)
    return this.stop(runId, 'task_blocked', [...blocked, status.stuck.length && `not started, they depend on a blocked task: ${status.stuck.join(', ')}`].filter(Boolean).join('; ') || 'no task can start')
  }

  /**
   * `branch` moves to `to`; commits `to` lacks are first kept on `<branch>-kept-r<round>` → that name, null when none.
   * `tree`: the worktree that has `branch` checked out, else null (git then refuses a branch another worktree holds).
   */
  async setAside(runId, { branch, tree }, to, round) {
    const { repo } = this.d.store.get(runId)
    const g = (cwd, ...args) => git(this.d.run, cwd, args)
    const at = (await g(repo, 'rev-parse', '--verify', `refs/heads/${branch}`)).stdout.trim()
    if (at === to) return null
    let kept = null
    if ((await g(repo, 'merge-base', '--is-ancestor', at, to)).code !== 0) {
      kept = `${branch}-kept-r${round}`
      for (let n = 2; (await g(repo, 'rev-parse', '-q', '--verify', `refs/heads/${kept}`)).code === 0; n++) kept = `${branch}-kept-r${round}-${n}`
      const made = await g(repo, 'branch', kept, at)
      if (made.code !== 0) throw new Error(`git branch ${kept} failed: ${made.stderr.trim()}`)
      this.log({ id: runId }, `repair: the commits of ${branch} that the run branch lacks are kept on ${kept}`)
    }
    const moved = tree ? await g(tree, 'reset', '-q', '--keep', to) : await g(repo, 'branch', '-f', branch, to)
    if (moved.code !== 0) throw new Error(`moving ${branch} to ${to.slice(0, 10)} failed: ${moved.stderr.trim()}`)
    return kept
  }

  /**
   * Repair-lane work the run branch lacks leaves the task branches, so a later phase can use their names again: after a
   * parallel round, however it ended, and, for one a crash cut off or a block left unsaved, when the run goes on. Only a
   * task marked `repairLane` (its round) is touched. Work that cannot be committed stays in its tree, the task still
   * marked. → { task id: the branch its commits are kept on }.
   */
  async releaseLanes(runId) {
    const run = this.d.store.get(runId)
    const g = (cwd, ...args) => git(this.d.run, cwd, args)
    const kept = {}
    for (const { id, worktree: w, repairLane: round } of run.tasks ?? []) {
      if (!round) continue
      try {
        const here = !w.removed && existsSync(w.path) && (await g(w.path, 'symbolic-ref', '-q', '--short', 'HEAD')).stdout.trim() === w.branch
        if (here) {
          await this.commitLeftovers(runId, w)
          if (await this.holdsWork(runId, w.path)) throw new Error(`its work could not be committed; it stays in ${w.path}`)
        }
        const to = await head(this.d.run, run.worktree.path)
        const tip = (await g(run.repo, 'rev-parse', '-q', '--verify', `refs/heads/${w.branch}`)).stdout.trim()
        if (tip && (await g(run.repo, 'merge-base', '--is-ancestor', tip, to)).code !== 0) kept[id] = await this.setAside(runId, { branch: w.branch, tree: here ? w.path : null }, to, round)
        this.updateUnit(runId, id, (u) => { delete u.repairLane; if (here) delete u.worktree.unsaved })
      } catch (e) { this.log({ id: runId }, `repair lane ${id}: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`) }
    }
    return kept
  }

  /**
   * The lanes of repairLanes at once, each in its first task's worktree at the run's head, their commits merged into the run
   * branch only after every one has ended. A lane is merged when it answered, committed something and changed only its own
   * files; else its commits move to a branch of their own and its findings go to the one repairer. A stop or a thrown agent
   * merges nothing, and neither does a lane whose work cannot be committed: that blocks the run and cleanup keeps its tree.
   * The caller runs releaseLanes after it, however it ends.
   * `ask(lane)`: its repairer (`lane.tree` is set). → null (no separate worktrees, nothing dispatched), `{ impl }` (nothing
   * left to repair, or a usage limit or model mismatch for the caller), `{ left }`, `{ failed, left }` (an agent stalled, timed
   * out or failed: one attempt for the ladder) or `{ blocked }`.
   */
  async parallelRepair(runId, { wt, lanes, round, signal, tried, ask }) {
    const note = (text) => this.log({ id: runId }, text)
    const g = (cwd, ...args) => git(this.d.run, cwd, args)
    const why = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 200)
    const dirty = async (cwd) => {
      const st = await this.statusOf(runId, cwd)
      return st.code !== 0 || porcelainDirty(st.stdout)
    }
    const start = await head(this.d.run, wt.path)
    const onBranch = async (lane) => (await g(lane.tree, 'symbolic-ref', '-q', '--short', 'HEAD')).stdout.trim() === lane.branch
    // while `unsaved` is set, cleanup keeps a task tree that holds work (dropTaskWorktrees): a failed commit, an engine killed mid-repair
    const mark = (lane, unsaved) => this.updateUnit(runId, lane.id, (u) => { if (unsaved) u.worktree.unsaved = true; else delete u.worktree.unsaved })
    // A lane's leftovers go to its task branch: ship removes the task trees. → why they could not, else null.
    const keep = async (lane) => {
      let failed = null
      let away = true
      try {
        away = !await onBranch(lane) // off its branch, a commit would land on somebody else's
        if (!away) await this.commitLeftovers(runId, { path: lane.tree })
        if (await dirty(lane.tree)) failed = away ? `it left the branch ${lane.branch}` : 'its work could not be committed'
      } catch (e) { failed = `its work could not be committed (${why(e)})` }
      mark(lane, Boolean(failed) || away)
      return failed
    }
    const unsaved = [] // lanes whose work could not be committed: nothing is integrated then
    const block = () => ({ blocked: ['repair_unsaved', `${unsaved.join('; ')}. Nothing was merged. Commit or discard it there, then resume`] })
    const stays = (lane, failed) => {
      this.updateUnit(runId, lane.id, (u) => { u.repairLane = round })
      unsaved.push(`${lane.id}: ${failed}; uncommitted work stays in ${lane.tree}`)
    }
    try {
      if (await dirty(wt.path)) throw new Error('the run worktree has uncommitted files')
      let held // a lane that is not fit to start; every lane's work is saved before the first one refuses
      for (const lane of lanes) {
        const w = await this.taskWorktree(runId, lane.id, start)
        Object.assign(lane, { tree: w.path, branch: w.branch })
        // nothing is merged, installed or asked in a tree that holds another branch
        if (!await onBranch(lane)) {
          mark(lane, true)
          held ??= `${w.path} is not on its task branch ${w.branch}`
          continue
        }
        const left = await dirty(w.path) // a killed engine's work
        if (left) {
          const failed = await keep(lane)
          if (failed) { stays(lane, failed); continue }
        }
        const kept = await this.setAside(runId, { branch: lane.branch, tree: lane.tree }, start, round)
        if (left) held ??= `${w.path} held uncommitted work, now committed on ${kept ?? w.branch}`
        await this.syncDeps(runId, w, tried, signal) // the run's head may have moved a lockfile since the task was built
        if ((await head(this.d.run, w.path)) !== start || await dirty(w.path)) throw new Error(`${w.path} is not clean at the run's head`)
      }
      if (unsaved.length) return block()
      if (held) throw new Error(held)
    } catch (e) {
      signal.throwIfAborted()
      if (unsaved.length) return block()
      note(`repair: one repairer, no separate worktrees (${why(e)})`)
      return null
    }
    this.stage(runId, 'repair', { round }) // an install may have moved the stage
    note(`repair round ${round}: ${lanes.length} repairers at once (${lanes.map((l) => l.id).join(', ')})`)
    // `unsaved` until its work is committed, `repairLane` until the run branch has it or it is set aside (releaseLanes)
    for (const lane of lanes) this.updateUnit(runId, lane.id, (u) => { u.worktree.unsaved = true; u.repairLane = round })
    let settled
    // a step with no task beside the lanes' own: the timeline and the time left read only those
    await this.step(runId, 'repair', `Repair round ${round}`, async () => {
      settled = await Promise.allSettled(lanes.map((lane) => this.step(runId, 'repair', `Repair round ${round}`, () => {
        // marked: the Build chapter of the timeline does not count an integration repair as the task's build
        this.d.store.update(runId, (r) => { r.steps.findLast((x) => x.key === 'repair' && x.task === lane.id).integration = true })
        return ask(lane)
      }, round, lane.id)))
      const bad = settled.find((s) => s.status === 'rejected' || !s.value.ok)
      return bad ? { ok: false, error: bad.status === 'rejected' ? String(bad.reason?.message ?? bad.reason) : bad.value.error } : { ok: true }
    }, round)

    // Saved before anything can return: a failed, BLOCKED, thrown or stopped lane merges nothing.
    for (const lane of lanes) {
      const failed = await keep(lane)
      if (failed) stays(lane, failed)
    }
    signal.throwIfAborted()
    const thrown = settled.find((s) => s.status === 'rejected')
    if (thrown) throw thrown.reason
    if (unsaved.length) return block()

    const shas = [] // the commit each lane's scope is checked at, and the one merged
    for (const lane of lanes) shas.push(await head(this.d.run, lane.tree))
    const problem = async (lane, res, sha) => {
      if (!res.ok) return res.error ?? res.stopReason
      if (/^\s*(BLOCKED|DISPUTED):/i.test(res.text)) return res.text.trim().split('\n')[0].slice(0, 200)
      if (!await onBranch(lane)) return `it left the branch ${lane.branch}`
      if ((await g(lane.tree, 'merge-base', '--is-ancestor', start, sha)).code !== 0) return `it rewrote history before ${start.slice(0, 10)}`
      // as the task scope check in runUnit: agent tools' folders do not count, a rename counts at both ends
      const diff = await g(lane.tree, 'diff', '--name-only', '--no-renames', '-z', start, sha)
      if (diff.code !== 0) return `its change cannot be read (${why(diff.stderr)})`
      const changed = diff.stdout.split('\0').filter((p) => p && !AGENT_DIRS.test(p))
      if (!changed.length) return 'it changed nothing'
      const outside = changed.filter((p) => !ownsPath(lane.files, p))
      return outside.length ? `it changed files it does not own: ${outside.slice(0, 10).join(', ')}` : null
    }
    const problems = []
    for (const [i, lane] of lanes.entries()) problems.push(await problem(lane, settled[i].value, shas[i]))
    signal.throwIfAborted() // a stop that came while the lanes were checked merges nothing
    const merged = []
    const moved = async () => {
      const kept = await this.releaseLanes(runId)
      const on = lanes.filter((l) => !merged.includes(l.id)).map((l) => kept[l.id] ?? l.branch)
      return { blocked: ['repair_base_changed', `the run worktree ${wt.path} changed while the repairers worked from ${start.slice(0, 10)}, so ${merged.length ? `only ${merged.join(', ')} was` : 'nothing was'} merged. Their work stays on ${on.join(', ')}`] }
    }
    if ((await head(this.d.run, wt.path)) !== start || await dirty(wt.path)) return moved()
    let into = start // the run head the next merge expects
    for (const [i, lane] of lanes.entries()) {
      if (problems[i]) continue
      // the task's own checks never saw this commit: mergeTask must not move run.verified to an older checked head
      this.updateUnit(runId, lane.id, (u) => { delete u.checkedHead })
      const m = await this.mergeTask(runId, lane.id, { sha: shas[i], into })
      if (m.moved) return moved()
      if (!m.merged) problems[i] = m.conflicts?.length ? `merge conflict in ${m.conflicts.join(', ')}` : `merge failed: ${m.error}`
      else { into = m.head; merged.push(lane.id) }
    }
    const kept = await this.releaseLanes(runId)
    for (const [i, lane] of lanes.entries()) {
      if (problems[i]) note(`repair lane ${lane.id} not merged: ${problems[i]}. Its work stays on ${kept[lane.id] ?? lane.branch}; its findings go to one repairer`)
    }
    const results = settled.map((s) => s.value)
    // a usage limit or a wrong model ends the round as it does for one repairer; what the peer delivered is already merged
    const fatal = results.find((r) => !r.ok && (r.quota || isUsageLimit(r.error) || r.mismatch))
    if (fatal) return { impl: fatal }
    const left = lanes.flatMap((lane, i) => (problems[i] ? lane.items : []))
    const failed = results.find((r) => !r.ok)
    if (failed) return { failed, left }
    return left.length ? { left } : { impl: { ok: true, text: lanes.map((lane, i) => `${lane.id}: ${results[i].text}`).join('\n') } }
  }

  /**
   * A blocked or stopped team run the user resumes: every task that is not merged gets fresh attempts, a blocked task
   * is tried again (a failed merge only merges again, it has nothing to rebuild) and `note` reaches each retried task's brief.
   */
  retryTasks(runId, note) {
    this.d.store.update(runId, (r) => {
      for (const t of r.tasks ?? []) {
        if (t.state === 'merged') continue
        if (t.state === 'blocked') {
          t.state = /^merge_/.test(t.blocked?.reason) ? 'ready' : 'pending'
          delete t.blocked
          if (note) t.pendingItems = [...(t.pendingItems ?? []), note]
        }
        freshAttempts(t)
      }
    })
  }

  updateUnit(runId, key, fn) {
    return this.d.store.update(runId, (r) => { const u = unitOf(r, key); u.history ??= []; fn(u) })
  }

  /**
   * The repair loop for one unit (the whole run, or one task) on one worktree. Returns
   * { outcome: 'ready' | 'blocked' | 'paused', reason?, detail?, head? } and never touches the run's stage: the caller does.
   * `unit`: { key: 'run' | task id, path, baseCommit, spec (text), goal, task? }.
   * `ctx`: { parent, signal, cfg, style, compress, baseline (promise), baselineSeen, checks, perRound, final }.
   */
  async runUnit(runId, unit, ctx) {
    const { key } = unit
    const task = key === 'run' ? undefined : key
    const { parent, signal, cfg, style, compress, baseline, checks, perRound, final } = ctx
    const wt = { path: unit.path, baseCommit: unit.baseCommit }
    const state = this.unitState(runId, key)
    const counts = state.counts ?? {}
    const results = new Map() // tree fingerprint → check results: the same code is never checked twice
    let items = state.pendingItems ?? []
    let debugNote = null
    let escalated = state.ladder?.rung === 'escalate'
    let baselineSeen = ctx.baselineSeen
    // The tree the checks and review last saw: a change since then (a human's commit while paused) is new code to check.
    let checkedFp = state.checkedFp
    // Resumed after a human changed the code: the first round only checks and reviews it, even past the round limit.
    const firstRound = (state.history?.length ?? 0) + 1
    // only on the first visit of a resumed run: a later visit (a merge conflict sent back) is Ardhan's own change
    const firstVisit = Boolean(ctx.resumed) && !ctx.seenUnits?.has(key)
    ctx.seenUnits?.add(key)
    const humanChanged = firstVisit && checkedFp !== undefined && (await fingerprint(this.d.run, wt.path)) !== checkedFp
    // Resumed after `ardhan stop` with uncommitted work in the tree: that is the stopped round's partial work, not a human's fix. It is
    // never committed for the round (no verify-only first round, which would commit it as "leftover changes"): an agent round sees it.
    // `inherited` are its paths: commitLeftovers never takes them; the agent must commit them (or drop them) itself.
    const dirtyPaths = async () => (await this.statusOf(runId, wt.path)).stdout.split('\n').filter(Boolean).map((l) => l.slice(3))
    let inherited = firstVisit && ctx.resumedFrom === 'cancelled' ? await dirtyPaths() : []
    const partial = inherited.length > 0
    if (partial) this.log({ id: runId }, `partial work from the stopped round${task ? ` (${task})` : ''} was kept uncommitted; the next round sees it`)
    // Resumed with hits of the local security checks open: the installed checks may have been corrected since, so a saved hit they no
    // longer give is dropped. Read from the first phase's base, where a continued run's hit may come from. A run that could not check
    // everything (a registry that did not answer) drops nothing.
    // no item is left: nothing to repair, the first round only checks and reviews. Also a unit stopped after a round that left
    // none (the proof page could not be written, a usage limit at the last push): a repairer would have nothing to fix.
    let cleared = firstVisit && !items.length && firstRound > 1
    if (firstVisit && items.some((i) => i.local)) {
      const base = this.d.store.get(runId).worktree?.firstBase ?? wt.baseCommit
      const sec = await this.securityChecks(runId, { task, cwd: wt.path, base, seen: (ctx.npmSeen ??= new Map()), signal })
      const gone = sec.notes.length ? [] : items.filter((i) => i.local && !sec.items.some((h) => h.fp === i.fp))
      if (gone.length) {
        items = items.filter((i) => !gone.includes(i))
        cleared = !items.length
        this.log({ id: runId }, `security checks: no longer reported, dropped: ${[...new Set(gone.map((i) => i.fp))].join(', ')}`)
      }
    }
    // Resumed with only failing checks open (a user's note is not one) and nothing changed: the environment may have been
    // fixed since, so the first round only runs the checks again, without a repairer. Only when the counts start over (a
    // blocked or stopped run): a paused run's repair is still due, and that round would count the same failure again.
    const recheck = firstVisit && checkedFp !== undefined && !Object.keys(counts).length && items.length > 0 && items.every((i) => i.fp.startsWith('check:'))
    // a user's note always gets its repair round first: checking and reviewing alone would end READY without ever acting on it
    const verifyFirstRound = (humanChanged || recheck || cleared) && !partial && !items.some((i) => i.fp.startsWith('note:'))
    // the user's own decisions (resume --note texts) go to the reviewers: they win over the spec where they conflict
    // A correction keeps only the first 500 characters of its note, the pending item the whole note: the whole one is used, and a cut
    // copy of it (a prefix of another) is dropped, so a long decision is neither shown twice nor cut short.
    const noteText = (s) => String(s).replace(/^The user says: /, '').trim()
    const said = new Set([...(this.d.store.get(runId).corrections ?? []).filter((c) => c.kind === 'note').map((c) => noteText(c.text)), ...items.filter((i) => i.fp.startsWith('note:')).map((i) => noteText(i.text))])
    const decisions = [...said].filter((t) => t && ![...said].some((o) => o !== t && o.startsWith(t))).map((t) => clip(t, 4000))
    // round numbers run on across resumes; the budget counts from the last fresh start (freshAttempts)
    const maxRounds = (state.roundBase ?? 0) + cfg.maxRounds
    let lastAllowed = verifyFirstRound ? Math.max(maxRounds + 1, firstRound) : maxRounds + 1
    const step = (k, label, fn, round, mark) => this.step(runId, k, label, fn, round, task, mark)
    // a task keeps its own stage; the run's stage is for the run
    const stage = (name, extra = {}) => (task ? this.updateUnit(runId, key, (u) => Object.assign(u, { stage: name, stageAt: Date.now(), ...extra })) : this.stage(runId, name, extra))
    const blocked = (reason, detail) => ({ outcome: 'blocked', reason, detail })
    const openItems = () => items.map((i) => i.text.split('\n')[0]).join('; ')
    // A checkpoint that took over commits by others moved HEAD after the checks and the review: the next round only verifies.
    // shortcut: that round is not counted against maxRounds; if it fails, the ladder still ends at the usual round limit.
    let verifyNext = false
    // A repair round that changed nothing while every open item is about forge state or was checked by hand: the tree gets
    // one more review (and what was reported goes into its brief) instead of another repair. Once per tree per execution.
    const rereviewed = new Set()
    let baseChecked = false // the base commit is checked at most once per execution of this unit
    let rereviewNext = null
    // The same, when every open item is a failing check (plus notes): the repairer may have fixed the environment (a
    // git-ignored file), which the tree fingerprint does not see. The checks run again on that tree, once per execution.
    const rechecked = new Set()
    let recheckSaid = null // set by the re-check: the round after it stops on a base failure before the ladder climbs
    // A continued run whose phase has no diff of its own, and whose no-op repair has only a stalled round open (`agent:` items): nothing is
    // left to build. The branch is verified as it is (see 3.), once per execution; after that the ladder applies as usual.
    let builtAsIs = false
    // Set while the branch is verified as it is: its failures are compared with the first phase's base, not with the adopted tip
    // (a test that passes on the first base and fails on the tip is the branch's own regression, not "already failing").
    let asIsBase
    const baseWt = () => (asIsBase ? { ...wt, baseCommit: asIsBase } : wt)
    const asIsBaselines = new Map() // commit → its failing checks
    const baselineNow = () => {
      if (!asIsBase) return baseline
      if (!asIsBaselines.has(asIsBase)) asIsBaselines.set(asIsBase, this.failuresAt(runId, asIsBase, checks, signal))
      return asIsBaselines.get(asIsBase)
    }
    const nothingToBuild = async (run) => {
      if (builtAsIs || task || !run.worktree?.firstBase || !items.length || !items.every((i) => i.fp.startsWith('agent:'))) return false
      if (Object.keys(await changes(this.d.run, wt.path, wt.baseCommit)).length) return false
      this.log({ id: runId }, 'repair round changed nothing and this phase has no change of its own: verifying the branch as it is')
      return true
    }
    // A plain \"check X fails\" item that also fails on the base commit is not this change's: another repair round
    // cannot fix it. Stop and ask, once per execution (a base that cannot run is not retried every round).
    const baseStop = async (said) => {
      const plain = [...new Set(items.filter((i) => i.check).map((i) => i.check))]
      if (!plain.length || baseChecked) return null
      baseChecked = true
      const onBase = await this.baseFailing(runId, baseWt(), plain, { ...ctx, baseline: baselineNow() })
      signal.throwIfAborted() // a stopped base check proves nothing
      return onBase.length ? blocked('base_failure', `check ${onBase.join(', ')} fails on base ${baseWt().baseCommit.slice(0, 10)} too and the repair changed nothing. Fix it on the base branch, or tell Ardhan how to go on. Last answer: ${said || '-'}`) : null
    }
    // A no-op repair round whose open items are all per-test NEW failures of a check that already fails on the base: when each of those
    // names fails again run alone on the base, they are pre-existing (the repairer cannot fix what the base lacks). The next round checks
    // the same tree without a repairer. Once per execution; the names live in `extraBase`, never in the run's baseFailures.
    let baseTestsChecked = false
    const extraBase = new Map() // check name → the names that fail alone on the base (a Map: a check may be named `constructor`)
    const withExtraBase = (known) => Object.fromEntries(Object.entries(known).map(([c, b]) => [c, extraBase.has(c) ? { ...b, names: [...b.names, ...extraBase.get(c)] } : b]))
    const preexistingTests = async () => {
      const open = items.filter((i) => !i.fp.startsWith('note:'))
      if (baseTestsChecked || !open.length || !open.every((i) => i.tests)) return false
      const known = (await baselineNow()) ?? {}
      const byCheck = new Map(open.map((i) => [i.tests.check, [...new Set(open.filter((o) => o.tests.check === i.tests.check).flatMap((o) => o.tests.names))]]))
      if (![...byCheck.keys()].every((c) => Object.hasOwn(known, c) && known[c]?.names?.length)) return false
      baseTestsChecked = true
      const covered = new Map()
      for (const [c, names] of byCheck) {
        const onBase = await this.baseTests(runId, baseWt(), c, names, ctx)
        signal.throwIfAborted() // a stopped base run proves nothing
        if (!names.every((n) => onBase.includes(n))) return false
        covered.set(c, names)
      }
      for (const [c, names] of covered) extraBase.set(c, names)
      this.log({ id: runId }, `already failing on the base commit (each fails again when run alone on ${baseWt().baseCommit.slice(0, 10)}; not this change): ${[...covered.values()].flat().slice(0, 15).join(', ')}`)
      verifyNext = true
      lastAllowed++ // shortcut: not counted against maxRounds; the same tree is checked again, without a repairer
      return true
    }
    // The run stops here when a check's command cannot be spawned (checks run without a shell: `VAR=x cmd` is a program named `VAR=x`):
    // it is no test failure, so no repair round, no base run, no ladder. The pending item makes a resume after the fix only check again.
    // Any other launch error (EMFILE) is not this: it stays an ERROR.
    const configStop = (list) => {
      const bad = list.find((r) => isConfigError(r.spawnError))
      if (!bad) return null
      // The fix comes first and the command last: the phone message cuts a long detail at its end, and only the command may be cut.
      const cmd = redactCommand(bad.command) // redacted before the cut: a cut never leaves half a secret
      const detail = `check \`${bad.name}\` cannot start (${redactCommand(bad.spawnError)}). Checks run without a shell: fix the check entry in ${homeProjectFile(this.d.store.get(runId).repo)}, for example \`env VAR=x cmd\` instead of \`VAR=x cmd\`, or install the missing program. Command: \`${cmd.length > 80 ? `${cmd.slice(0, 80)}…` : cmd}\``
      this.updateUnit(runId, key, (x) => { x.pendingItems = [{ fp: `check:config:${bad.name}`, text: detail }] })
      return blocked('check_config', detail)
    }
    const sync = async (reason, opts) => {
      const p = await this.publish(runId, reason, opts)
      if (p.moved) {
        this.d.store.update(runId, (x) => { delete x.verified })
        this.log({ id: runId }, 'commits by others were taken over: checking and reviewing the new code again')
        verifyNext = true
        lastAllowed++
      }
      return p
    }
    // the branch moved off the commit that was checked: nothing is proven for the new one, so it is verified again (as in `sync`)
    const restart = (checked) => {
      if (!task) this.d.store.update(runId, (x) => { delete x.verified })
      this.log({ id: runId }, `the branch moved after ${checked.slice(0, 10)} was checked: checking and reviewing the new code again`)
      verifyNext = true
      lastAllowed++
    }
    const climbArgs = (round) => ({ parent, unit, wt, items, style, signal, round })
    const live = () => signal.throwIfAborted() // a stop ends the unit at once: nothing is recorded, no ladder step, no agent starts
    for (let round = firstRound; round <= lastAllowed; round++) {
      signal.throwIfAborted()
      const run = this.d.store.get(runId)
      const spent = Date.now() - run.execStartedAt
      if (spent > cfg.maxRunMinutes * 60_000) return blocked('time_budget', `the run used its ${cfg.maxRunMinutes} min budget${items.length ? `; still open: ${openItems()}` : ''}`)
      // 1. implement (or repair); the integration round of a team run starts at the checks instead
      // (a user's note is repaired first even there: the checks would replace the pending items and drop it)
      const noted = items.some((i) => i.fp.startsWith('note:'))
      const verifyOnly = (unit.verifyFirst && round === 1 && !noted) || (verifyFirstRound && round === firstRound) || verifyNext
      verifyNext = false
      const repairing = round > 1 || (unit.verifyFirst && items.length > 0) // the integration round of a team run that has something to repair is a repair
      const rereview = rereviewNext
      rereviewNext = null
      const afterRecheck = recheckSaid
      recheckSaid = null
      if (!verifyOnly) stage(repairing ? 'repair' : 'implement', { round })
      const lastRound = round >= maxRounds
      const route = escalated || lastRound ? 'escalation' : 'implementer'
      const before = await fingerprint(this.d.run, wt.path)
      // What this repair works on, for the tester. Nothing (the changed files decide alone) for a verify-only round, after a human's
      // change, or when HEAD is not the commit the tester last judged: others' commits, also ones an interrupted verify round took
      // over while the saved items stayed, are more than this repair.
      const judged = this.unitState(runId, key).tester?.head
      const workedOn = !judged || verifyOnly || (humanChanged && round === firstRound) || judged !== await head(this.d.run, wt.path) || !items.length
        ? [] : [...items, ...minorItems(this.unitState(runId, key))]
      const images = this.designImages(run)
      // A team's combined verification round: findings with separate owners get a repairer each, at once (parallel-repair.js).
      // Only the plain repair rung: the debugger's rung (also when the debugger failed, or on a resume), the stronger model and
      // partial work of a stopped round stay with one.
      const lanes = !verifyOnly && unit.verifyFirst && repairing && !inherited.length && !escalated && !lastRound && cfg.maxEngineers > 1 && rungFor(counts, items) === 'repair'
        // without the file list a bare name could hide a peer's file: one repairer then
        ? await git(this.d.run, wt.path, ['ls-files', '-z']).then((r) => (r.code === 0 ? repairLanes(items, tasksOf(unit.spec), r.stdout.split('\0').filter(Boolean)) : null))
        : null
      const split = lanes && await this.parallelRepair(runId, {
        wt, lanes, round, signal, tried: ctx.depsTried,
        ask: (lane) => this.agent(runId, 'repairer', route, {
          parent, cwd: lane.tree, signal,
          prompt: implementerBrief({ goal: unit.goal, spec: unit.spec, images, worktree: lane.tree, round, items: lane.items, minors: openMinors(this.unitState(runId, key)).filter((m) => ownsPath(lane.files, String(m.file))).map(minorText), style, task: lane, approval: run.approval, skills: this.skillsFor(run, 'repairer', { goal: run.goal, paths: lane.files, images: images.length > 0, tree: lane.tree }), lessons: this.lessonsFor(run) }),
        }, lane.id),
      }).finally(() => this.releaseLanes(runId)) // a stop or a throw too: its commits must not block a later phase's task branches
      if (split?.blocked) return blocked(...split.blocked)
      if (split?.failed) items = split.left // the failed attempt below keeps only what no lane delivered
      const asked = split?.left ?? items // what the one repairer is given: everything, or what no lane delivered
      const impl = verifyOnly ? { ok: true, text: '' } : split?.failed ?? split?.impl ?? await step(repairing ? 'repair' : 'implement', repairing ? `Repair round ${round}` : 'Implement', async () => this.agent(runId, repairing ? 'repairer' : 'implementer', route, {
        parent, cwd: wt.path, signal,
        prompt: implementerBrief({ goal: unit.goal, spec: unit.spec, images, worktree: wt.path, round, items: asked, debugNote, minors: asked.some((i) => !/^(note|agent):/.test(i.fp)) ? openMinors(this.unitState(runId, key)).map(minorText) : [], escalated: escalated || lastRound, style, task: unit.task, integration: unit.verifyFirst, approval: run.approval, failurePass: !repairing && wantsFailurePass(cfg.crossCheck, scopePaths(unit.spec), cfg.riskyPaths || undefined), skills: this.skillsFor(run, repairing ? 'repairer' : 'implementer', { goal: run.goal, paths: scopePaths(unit.spec), images: images.length > 0, tree: wt.path }), lessons: this.lessonsFor(run) }),
      }, task), round)
      live() // an agent that finished just before the stop leaves its work uncommitted: the partial-work resume path takes it
      if (!impl.ok) {
        if (impl.quota || isUsageLimit(impl.error)) return { outcome: 'paused', reason: impl.provider, detail: impl.error, resetAt: impl.quota?.resetAt }
        if (impl.mismatch) return blocked('model_mismatch', impl.error)
        if (!split?.failed && !['stalled', 'timeout'].includes(impl.stopReason)) return blocked('agent_failed', impl.error)
        // A stalled or timed-out implementer is a failed attempt: it climbs the ladder like any other failure.
        this.log({ id: runId }, impl.error)
      }
      if (impl.ok && /^\s*BLOCKED:/i.test(impl.text)) return blocked('needs_info', impl.text.replace(/^\s*BLOCKED:\s*/i, '').slice(0, 1000))
      // The stopped round's partial work is committed by the agent or not at all: an agent that returned without committing (or dropping)
      // it leaves it for the next round, and nothing of it is auto-committed, so no checkpoint can push it.
      if (inherited.length) {
        const left = new Set(await dirtyPaths())
        inherited = inherited.filter((p) => left.has(p))
      }
      if (!inherited.length) await this.commitLeftovers(runId, wt)
      await this.requireWorkTree(run, wt) // the worktree can lose its link mid-round: an empty diff would then read as no_change
      // The lockfile or a manifest changed (by the agent, or a commit taken over): node_modules is stale → install in the worktree.
      await this.syncDeps(runId, wt, ctx.depsTried, signal)
      const after = await fingerprint(this.d.run, wt.path)
      // 2a. a stalled or timed-out agent (or a failed repair lane): a failed attempt, the next one goes on from the worktree as it is
      if (!impl.ok) {
        const how = impl.stopReason ?? 'error'
        const fp = `agent:${how}`
        items = [{ fp, tree: after, from: before, text: `The last attempt ${how === 'stalled' ? 'stalled (no output for a long time) and was stopped' : how === 'timeout' ? 'ran past its time limit and was stopped' : 'failed'}. Go on from the worktree as it is now; work in small steps and commit as you go.${items.length ? `\nStill open from before:\n${items.map((i) => `- ${i.text.split('\n')[0]}`).join('\n')}` : ''}` }]
        counts[fp] = (counts[fp] || 0) + 1
        this.updateUnit(runId, key, (x) => { x.counts = counts; x.pendingItems = items; x.history.push({ round, [how]: true, items: [fp] }) })
        const rung = rungFor(counts, items)
        if (rung === 'stop' || round >= maxRounds + 1) return blocked(how === 'error' ? 'agent_failed' : 'agent_stalled', impl.error)
        ;({ debugNote, escalated } = await this.climb(runId, rung, climbArgs(round)))
        continue
      }
      // 2a'. the agent left the stopped round's partial work uncommitted (a no-op round, or it never touched those files): it is not
      // committed for it. One repair item names the files; the next round must commit what belongs and drop what does not.
      if (inherited.length) {
        const fp = 'partial:uncommitted'
        items = [{ fp, tree: after, text: `The partial work of the round that was stopped is still uncommitted in: ${inherited.slice(0, 20).join(', ')}. Nothing commits it for you. Read it, then commit what belongs to the spec (git add, git commit) and delete what does not (git checkout, git clean). Do not leave it uncommitted.` }, ...items.filter((i) => i.fp !== fp)]
        counts[fp] = (counts[fp] || 0) + 1
        const rung = rungFor(counts, items)
        this.updateUnit(runId, key, (x) => { x.counts = counts; x.pendingItems = items; x.ladder = { rung, fingerprint: fp }; x.history.push({ round, partial: true, items: [fp] }) })
        if (rung === 'stop' || round >= maxRounds + 1) return blocked('partial_work', `the partial work of the stopped round is still uncommitted in ${inherited.slice(0, 20).join(', ')}: commit or discard it in ${wt.path}, then resume`)
        ;({ debugNote, escalated } = await this.climb(runId, rung, climbArgs(round)))
        continue
      }
      // 2b. a repair round that changed nothing: never rerun the same checks on the same code, climb the ladder now
      // (except the one re-check below: a git-ignored environment fix does not show in the fingerprint)
      // (a verify-only round changes nothing by design: it is not a no-op repair)
      if (round > 1 && !verifyOnly && after === before && (checkedFp === undefined || after === checkedFp) && !(await nothingToBuild(run))) {
        const said = impl.ok ? impl.text.split('\n').filter(Boolean).slice(0, 3).join(' ').slice(0, 400) : impl.error
        this.log({ id: runId }, `repair round ${round} changed nothing${said ? `: "${said}"` : ''}`)
        const fps = items.map((i) => i.fp)
        // a scope item is looked at again too: a resume may have widened what the task owns (a corrected spec)
        if (fps.some((fp) => /^(check|scope):/.test(fp)) && fps.every((fp) => /^(check|note|scope):/.test(fp)) && !rechecked.has(after)) {
          rechecked.add(after)
          this.updateUnit(runId, key, (x) => { x.pendingItems = items; x.history.push({ round, noop: true, recheck: true, items: fps, said }) })
          this.log({ id: runId }, 'repair changed nothing; running the checks on the same tree again')
          results.delete(after)
          recheckSaid = said
          verifyNext = true
          lastAllowed++ // shortcut: not counted as a no-op or against maxRounds; the re-check's own result counts in step 6
          continue
        }
        for (const fp of new Set(fps)) counts[fp] = (counts[fp] || 0) + 1
        this.updateUnit(runId, key, (x) => { x.counts = counts; x.pendingItems = items; x.history.push({ round, noop: true, items: fps, said }) })
        // Review, cross-check, specialist (sec, ui, ux), criterion and user-note items name forge state or were checked by hand: no repair changes
        // them. Look at the same tree again (once), with the user's note and the repairer's answer in the brief.
        // Not the local security checks' items (`local`): they read the diff, so the same tree gives the same hit; the ladder climbs.
        // An `agent:` item (a stalled round) is stale once a later round produced output: it names no problem in the code. It
        // only counts when the tree changed since it was made (no recorded tree: as before): a repair that left the stalled tree as it was proves nothing.
        // Except a stall that itself changed the tree (`from` is the round's start, `tree` its end): that work is still unchecked, so it is checked and reviewed once.
        if (fps.length && items.every((i) => (/^(review|cross|ac|sec|ui|ux|test|note):/.test(i.fp) && !i.local) || (i.fp.startsWith('agent:') && (!i.tree || i.tree !== after || (i.from !== undefined && i.from !== i.tree)))) && !rereviewed.has(after)) {
          rereviewed.add(after)
          rereviewNext = { cross: fps.some((fp) => fp.startsWith('cross:')), context: [...items.filter((i) => i.fp.startsWith('note:')).map((i) => i.text), `The repairer's last answer: ${clip(impl.text, 2000) || '(none)'}`].join('\n') }
          this.log({ id: runId }, 'repair changed nothing; reviewing the same tree again')
          verifyNext = true
          lastAllowed++ // shortcut: not counted against maxRounds (as in sync); a re-raised item still climbs the ladder
          continue
        }
        if (await preexistingTests()) continue
        const base = await baseStop(said)
        if (base) return base
        // The repairer was told to start its reply with DISPUTED: when it is sure a finding is wrong: the same repair would only run again.
        if (impl.ok && /^\s*DISPUTED:/i.test(impl.text)) return blocked('disputed', `the repairer says the finding is wrong and changed nothing: ${clip(impl.text.replace(/^\s*DISPUTED:\s*/i, ''), 1000)}. Open: ${openItems()}`)
        const rung = rungFor(counts, items)
        if (rung === 'stop' || round >= maxRounds + 1) return blocked('no_progress', `the repairs changed nothing. Last answer: ${said || '-'}. Open: ${openItems()}`)
        ;({ debugNote, escalated } = await this.climb(runId, rung, climbArgs(round)))
        continue
      }
      // 3. checks (related tests first; the same tree reuses its results)
      stage('checks', verifyOnly ? { round } : {})
      let files = await changes(this.d.run, wt.path, wt.baseCommit)
      // A continued run (a later phase) with nothing of its own in the diff: what is left to verify is the branch as it is, since the
      // first phase's base, not "no change". A fresh run (no firstBase) that changed nothing still blocks.
      const firstBase = !task && run.continues ? run.worktree?.firstBase : undefined
      const asIs = !Object.keys(files).length && Boolean(firstBase)
      asIsBase = asIs ? firstBase : undefined
      if (asIs) builtAsIs = true // the once-per-execution allowance (see `nothingToBuild`) is spent on the first as-is verification, round 1 included
      const diffBase = asIs ? firstBase : wt.baseCommit
      if (asIs) files = await changes(this.d.run, wt.path, firstBase)
      this.updateUnit(runId, key, (x) => { x.files = Object.fromEntries(Object.entries(files).map(([p, n]) => [p, { lines: n }])) })
      if (!Object.keys(files).length) return blocked('no_change', 'the implementer changed nothing')
      // 3a. a task may only change the files it owns: anything else is one repair item for the ladder
      // (a rename counts at both ends: its source is deleted)
      const touched = task ? [...Object.keys(files), ...(await renameSources(this.d.run, wt.path, wt.baseCommit))] : []
      const outside = [...new Set(touched.filter((p) => !ownsPath(unit.task.files, p)))]
      if (outside.length) {
        const fp = `scope:${task}`
        items = [{ fp, text: `Task ${task} changed files it does not own: ${outside.slice(0, 20).join(', ')}. Restore each of them to its state at ${wt.baseCommit.slice(0, 10)} (delete it if you added it). If the change is really needed, stop and reply BLOCKED: with the file and why. A failing test in a file you do not own is handed to the integration round: do not edit it and do not reply BLOCKED for it.` }]
        counts[fp] = (counts[fp] || 0) + 1
        const rung = rungFor(counts, items)
        this.updateUnit(runId, key, (x) => { x.counts = counts; x.pendingItems = items; x.ladder = { rung, fingerprint: fp }; x.history.push({ round, scope: true, items: [fp] }) })
        if (rung === 'stop') return blocked('repeated_failure', openItems())
        if (round >= maxRounds + 1) break
        ;({ debugNote, escalated } = await this.climb(runId, rung, climbArgs(round)))
        continue
      }
      // The scope check depends on ownership, not only on the tree, so a tree is "checked" only once it passes: a
      // later round on the same tree (after a resume widened what the task owns) looks again instead of idling.
      checkedFp = after
      this.updateUnit(runId, key, (x) => { x.checkedFp = after })
      const lv = levelOf(files, { riskyPaths: cfg.riskyPaths || undefined })
      const onEvent = this.checkEvents(runId, round, '', key)
      let res = results.get(after) ?? await this.checksOnRealDeps(runId, wt, perRound, { files: lv.code, signal, compress, onEvent }, () => stage('checks'), live) // live(): a stopped check comes back as FAIL (exit 130), never a failing round
      results.set(after, res)
      const unrunnable = configStop(res)
      if (unrunnable) return unrunnable
      const fails = res.some((r) => r.status === 'FAIL')
      const known = !fails ? {} : baselineSeen ? await baselineNow() : await step('baseline', 'Baseline (base commit)', () => baselineNow())
      live()
      if (fails) baselineSeen = true
      // A task round: a failing test in a file the task does not own is not its to fix (it may not edit that file): it is handed to the integration round.
      const chk = checkItems(res, withExtraBase(known), task ? { owns: (p) => ownsPath(unit.task.files, p) } : {})
      if (chk.preexisting.length) this.log({ id: runId }, `already failing on the base commit (not this change): ${chk.preexisting.join(', ')}`)
      const installHint = this.installHintOf(runId, wt.path)
      const skipped = preexistingHint(res, chk.preexisting, run.repo, installHint)
      if (skipped) this.log({ id: runId }, `check ${skipped}`)
      const handed = chk.handed ?? []
      if (handed.length) this.log({ id: runId }, `handed to the integration round (test files task ${task} does not own): ${handedList(handed, ', ')}`)
      items = hintScripts(chk.items, res, run.repo, installHint, (t) => this.log({ id: runId }, t))
      // a head with a failure handed over was not checked clean: run.verified must not move to it, also not to a head an earlier
      // round recorded (a check resumed after a review pause that fails at the same head)
      if (handed.length) this.updateUnit(runId, key, (u) => { delete u.checkedHead })
      // 4. review (only when the checks pass: a failing change is repaired first, which saves tokens)
      let review = null
      let cross = null
      const specFindings = [] // the specialists' findings of this round: fresh ones, and those a skipped specialist keeps (their MINORs reach the MR)
      let sha
      // The spec's regression test (a run only: the gate is not run per team task): the test command must fail on the base and pass on this head
      const reg = task ? null : regressionTest(unit.spec)
      const wantsReg = Boolean(reg?.command && reg.files.length)
      if (!items.length) {
        // checkpoint: the run's own checks passed. A task keeps the commit its checks saw; mergeTask promotes it.
        sha = await head(this.d.run, wt.path)
        if (task) {
          if (!handed.length) this.updateUnit(runId, key, (u) => { u.checkedHead = sha })
        } else {
          this.d.store.update(runId, (x) => { x.verified = { head: sha, at: Date.now() } })
          const p = await sync('checks passed')
          if (p.paused) return { outcome: 'paused', halted: true }
          if (p.moved) continue
        }
        // 3b. the regression test, before any reviewer starts. A miss is one `repro:` item for the ladder. A base that could not be checked is
        // no item (the agent cannot fix it): the step fails with the reason, the review goes on. The same head is not gated twice: a passed or
        // unchecked verdict is reused, and a failed one replays its item (kept in the record) without running a command.
        if (wantsReg) {
          const had = this.d.store.get(runId).regression
          const gateBase = firstBase ?? wt.baseCommit
          const same = had?.v === VERDICTS && had.head === sha && had.base === gateBase && had.command === reg.command && had.files.join('\0') === reg.files.join('\0')
          if (same && had.ok === false && had.items?.length) {
            items = had.items
            this.log({ id: runId }, `regression test: ${had.reason} (same head as before: not run again)`)
          } else if (!(same && had.ok !== false)) {
            const { gate } = await step('regression', 'Regression test', async () => {
              const g = await regressionGate(this.d.run, this.d.store.get(runId).repo, { worktree: wt.path, baseCommit: gateBase, files: reg.files, command: reg.command, cacheDir: join(ardhanHome(), 'baseline'), signal, onNote: (t) => this.log({ id: runId }, t) })
              return { ok: g.ok === true, error: g.reason, gate: g }
            }, round)
            live() // a stopped gate proves nothing: nothing is recorded
            this.d.store.update(runId, (x) => { x.regression = { v: VERDICTS, command: reg.command, files: reg.files, base: gateBase, head: gate.head, ok: gate.ok, baseCode: gate.baseCode ?? null, headCode: gate.headCode ?? null, ...(gate.reason && { reason: gate.reason }), ...(gate.ok === false && { items: gate.items }), at: Date.now() } })
            if (gate.ok === false) { items = gate.items; this.log({ id: runId }, `regression test: ${gate.reason}`) }
          }
        }
      }
      // 3c. the local security checks on the added lines (docs/security-rules.md), before any reviewer. A hit is one `sec:` item for the ladder.
      let added
      let uncommitted = [] // what the reviewers read beyond the commit
      let stale = '' // why the proof page's security table is not the record's
      if (!items.length) {
        added = await addedLines(this.d.run, wt.path, diffBase)
        const sec = await this.securityChecks(runId, { task, cwd: wt.path, base: diffBase, added, seen: (ctx.npmSeen ??= new Map()), signal })
        uncommitted = sec.uncommitted
        for (const n of sec.notes) this.log({ id: runId }, n)
        if (sec.items.length) this.log({ id: runId }, `security checks: ${sec.items.map((i) => i.fp).join(', ')}`)
        items = sec.items.map((i) => ({ ...i, local: true })) // `local`: a fixed check's `sec:` item, not the security reviewer's
      }
      if (!items.length) {
        stage('review')
        const base = diffBase
        const gate = { passed: res.filter((r) => r.status === 'PASS'), head: sha.slice(0, 10) }
        // A passing check can still rewrite tracked files, and the reviewers read the working tree: the gates and the skills use the
        // change as it is now, not the snapshot taken before the checks.
        const now = await changes(this.d.run, wt.path, base)
        const rlv = levelOf(now, { riskyPaths: cfg.riskyPaths || undefined, added })
        const brief = { goal: unit.goal, spec: unit.spec, images: this.designImages(run), base, files: Object.keys(now), risky: rlv.risky.length > 0, style, task: unit.task, handed, passed: gate.passed.map((r) => r.name), head: gate.head, context: rereview?.context, notCovered: impl.ok ? String(impl.text ?? '').split('\n').filter((l) => /\bNOT COVERED\b/.test(l)).slice(0, 12).map((l) => clip(l.trim(), 300)) : [], proofs: await this.checkProofs(run.proofs, wt.path), decisions, regression: wantsReg ? this.d.store.get(runId).regression : undefined }
        // full or follow-up: a follow-up judges the repair since the commit this reviewer last judged (a second look: nothing since HEAD).
        // Each reviewer has its own commit: the code reviewer's `reviewedHead`, a specialist's `specialists[kind].head`. The repair is always
        // measured from it, also on a second look: checks may have passed on a repair whose review never finished (a pause).
        // Whatever its size, a repair that is still in this branch and committed is a follow-up; a risky one re-runs the security reviewer below.
        const last = this.unitState(runId, key)
        const sinceCache = new Map() // commit → what changed since it: one git read per commit
        const since = (ref) => {
          if (!ref) return { ancestor: false }
          if (!sinceCache.has(ref)) sinceCache.set(ref, (async () => {
            if ((await git(this.d.run, wt.path, ['merge-base', '--is-ancestor', ref, 'HEAD'])).code !== 0) return { ancestor: false }
            // a rename deletes its source: a move out of a risky path is a risky repair
            const moved = { ...(await changes(this.d.run, wt.path, ref)), ...Object.fromEntries((await renameSources(this.d.run, wt.path, ref)).map((p) => [p, 0])) }
            // the follow-up prompt reads `git diff <since>..HEAD`, which omits tracked edits not committed (a check that rewrote a file)
            const dirty = (await git(this.d.run, wt.path, ['diff', '--name-only', 'HEAD'])).stdout.split('\n').filter((p) => p && !AGENT_DIRS.test(p))
            const added = await addedLines(this.d.run, wt.path, ref)
            return { ancestor: true, moved, added, paths: Object.keys(moved), repair: levelOf(moved, { riskyPaths: cfg.riskyPaths || undefined, added }), dirty }
          })())
          return sinceCache.get(ref)
        }
        const modeOf = async (ref) => { const s = await since(ref); return { s, mode: reviewMode({ reviewedHead: ref, ancestor: s.ancestor, repair: s.repair, dirty: s.dirty }) } }
        // What a reviewer has not seen of `s`, by content. `seen` (path → hash): what it read uncommitted, e.g. a check's edit that the
        // next round commits. A link or other non-plain path never counts as seen. A record with no `seen` leaves `s` as it is.
        const unreviewed = async (s, seen = {}) => {
          const moved = {}
          const added = { ...s.added }
          const reread = [] // read uncommitted, then changed
          for (const path of new Set([...s.paths, ...Object.keys(seen)])) {
            const read = Object.hasOwn(seen, path)
            const now = read ? await plainHash(wt.path, path) : null
            if (now !== null && now === seen[path]) continue
            moved[path] = s.moved[path] ?? 0
            if (read) reread.push(path)
            // `s.added` is against the commit, not what was read (a restored risky call is not in it): all its lines count
            const text = read ? (await readConfined(wt.path, path)).text : undefined
            if (text !== undefined) added[path] = text.split('\n')
          }
          return { paths: Object.keys(moved), reread, added, repair: levelOf(moved, { riskyPaths: cfg.riskyPaths || undefined, added }) }
        }
        const { s: codeSince, mode } = await modeOf(last.reviewedHead)
        // a rename out of a risky path leaves only its destination in `files`: its source counts for the security gate and the skills
        const srcs = await renameSources(this.d.run, wt.path, base)
        const srcRisky = levelOf(Object.fromEntries(srcs.map((x) => [x, 0])), { riskyPaths: cfg.riskyPaths || undefined }).risky.length > 0
        const skillRisky = rlv.risky.length > 0 || srcRisky || Boolean(codeSince.repair?.risky.length)
        // the specialists' own skill files carry the risk rules; the code reviewer of a team task has no security reviewer, so it keeps them
        brief.skills = this.skillsFor(run, 'reviewer', { risky: Boolean(task) && skillRisky, paths: scopePaths(unit.spec), tree: wt.path })
        if (mode.followUp) {
          const since = last.reviewedHead
          brief.followUp = { since, open: last.reviewedOpen ?? [], minor: (last.reviewedMinor ?? []).map((m) => m.text), met: last.reviewedMet ?? [], wholeGuide: !last.reviewGuide?.length } // an older run has no guide: this follow-up writes it for the whole branch
          this.log({ id: runId }, `follow-up review: repair since ${since.slice(0, 10)} (${mode.lines} lines)`)
        } else this.log({ id: runId }, `full review: ${mode.reason}`)
        const prompt = reviewPrompt(brief)
        if (!task) this.markCriteria(runId)
        const jobs = new AbortController() // a reviewer that throws stops its peers (see below)
        const jobSignal = AbortSignal.any([signal, jobs.signal])
        // each reviewer leaves its answer on its step, so the board shows it as it lands: `open`, its CRITICAL and MAJOR findings (the
        // repair items it makes), and for a run's code reviewer and cross-check `ac`, its criteria (a specialist's never count; a team task has none)
        const markOf = (k) => (res) => {
          const s = res?.structured
          if (!s) return undefined
          const ac = !task && (k === 'review' || k === 'cross-check') && Array.isArray(s.criteria) ? settleNotRun(s, gate).criteria.map((c) => ({ id: String(c.id), met: c.met === true })) : undefined
          return { open: findingsToItems({ findings: s.findings }, k).length, ...(ac && { ac }) }
        }
        const askAgent = (k, label, role, routeKey, text, extra = {}) => () => step(k, label, () => this.agent(runId, role, routeKey, { parent, cwd: wt.path, prompt: text, schema: REVIEW_SCHEMA, signal: jobSignal, ...extra }, task), round, markOf(k))
        const askReviewer = askAgent('review', 'Review', 'reviewer', task ? 'task_reviewer' : 'reviewer', prompt)
        // The real-test cases (a run only): with some, a tester runs them beside the reviewers; the UI and UX reviewers wait for its screenshots.
        const cases = task ? [] : realTestCases(unit.spec)
        const proof = cases.length ? proofDir(runId) : null
        let testerP = null
        // The specialists (never on a team task: its single task reviewer stays). A first match of a gate gets a full review. After that
        // one with open items re-runs, and so does one whose area the repair touched; a passed one the repair left alone is skipped and
        // keeps its findings (their MINORs still reach the MR).
        const uiPaths = [...Object.keys(now), ...srcs].filter(isUiPath)
        const specs = []
        // the security reviewer's line in the run's record, for this commit (a team task has no security reviewer, so no line)
        const secured = (line) => this.d.store.update(runId, (x) => {
          // the reviewers read the worktree: with uncommitted changes there, no clean verdict is about the commit
          const unproven = uncommitted.length && (line.result === 'passed' || line.result === 'not-needed')
          if (x.security) x.security.reviewer = { head: sha, ...(unproven ? { result: 'not-checked', why: 'the worktree held uncommitted changes' } : line) }
        })
        const minorsOf = (findings) => (findings ?? []).filter((f) => f.severity === 'MINOR').length
        const findingsOf = (sp, res) => {
          const fresh = (res.structured.findings ?? []).map((f) => ({ severity: f.severity, title: f.title, file: f.file, text: findingText(f), affects: f.affects }))
          return [...fresh, ...carryMinors(sp.earlier, fresh, sp.repaired, wt.path)]
        }
        for (const sp of task ? [] : [
          { kind: 'security', source: 'sec', role: 'security-reviewer', label: 'Security review', name: 'security reviewer', gated: skillRisky, touched: (s) => Boolean(s.repair.risky.length), skills: () => this.skillsFor(run, 'security-reviewer', { tree: wt.path }) },
          { kind: 'ui', source: 'ui', role: 'ui-reviewer', label: 'UI review', name: 'UI reviewer', gated: uiPaths.length > 0, touched: (s) => s.paths.some(isUiPath), skills: (paths) => this.skillsFor(run, 'ui-reviewer', { paths: paths.length ? paths : uiPaths, images: brief.images.length > 0, tree: wt.path }) },
          { kind: 'ux', source: 'ux', role: 'ux-reviewer', label: 'UX review', name: 'UX reviewer', gated: uiPaths.length > 0, touched: (s) => s.paths.some(isUiPath), skills: () => this.skillsFor(run, 'ux-reviewer', { tree: wt.path }) },
        ]) {
          const prev = last.specialists?.[sp.kind]
          if (!prev && !sp.gated) {
            if (sp.kind === 'security') secured({ result: 'not-needed' })
            continue
          }
          const { s, mode: byCommits } = await modeOf(prev?.head)
          // run or skip first, from its open items and what it has not reviewed; only a specialist that runs gets a mode (an unrelated
          // tracked edit, which makes the mode full, must not wake a passed specialist)
          const repaired = prev && s.ancestor ? await unreviewed(s, prev.seen) : null
          if (repaired && !prev.open?.length && !sp.touched(repaired)) {
            this.log({ id: runId }, `${sp.kind}: passed at ${prev.head.slice(0, 10)}, unchanged`)
            specFindings.push(...(prev.findings ?? []))
            if (sp.kind === 'security') secured({ result: 'passed', judged: prev.head, minor: minorsOf(prev.findings) })
            continue
          }
          if (sp.kind === 'security') secured({ result: 'not-checked' }) // until it answers
          // the repair diff starts at the commit, not at what it read: it can leave out a restored line, of a file it lists too
          const area = (p) => sp.touched({ paths: [p], repair: levelOf({ [p]: 0 }, { riskyPaths: cfg.riskyPaths || undefined, added: repaired.added }) })
          const hidden = repaired?.reread.find((p) => !s.paths.includes(p) || area(p))
          const m = hidden ? { followUp: false, reason: `${hidden} changed since it read it uncommitted, and the repair diff can miss that` } : byCommits
          this.log({ id: runId }, `${sp.kind}: ${m.followUp ? `follow-up review: repair since ${prev.head.slice(0, 10)} (${m.lines} lines)` : `full review: ${m.reason}`}`)
          const earlier = (prev?.findings ?? []).filter((f) => f.severity === 'MINOR') // what it left open: a follow-up is told them, a full review is not
          const followUp = m.followUp ? { since: prev.head, open: prev.open ?? [], minor: earlier.map(minorText), met: [] } : undefined
          // the repair's own UI paths, deletions and rename sources included: the branch may have no UI file left (a full re-run too, once the earlier commit is still in the branch)
          const skills = sp.skills(s.ancestor ? s.paths.filter(isUiPath) : [])
          const visual = sp.kind !== 'security' && cases.length > 0 // UI and UX read the tester's screenshots: they wait for it
          const entry = { ...sp, followUp, repaired: followUp ? repaired.paths : null, earlier, shots: [] }
          entry.ask = async () => {
            const res = await askAgent(`review-${sp.kind}`, sp.label, sp.role, `${sp.kind}_reviewer`, reviewPrompt({ ...brief, kind: sp.kind, skills, followUp, screenshots: entry.shots }), visual ? { addDirs: [proof] } : {})()
            // recorded as it lands: a peer that fails, pauses or stops the run cannot lose it
            if (sp.kind === 'security' && res.ok && res.structured && (await head(this.d.run, wt.path)) === sha) {
              const open = findingsToItems({ findings: res.structured.findings }, sp.source).length
              secured({ result: open ? 'found' : 'passed', judged: sha, open, minor: minorsOf(findingsOf(entry, res)) })
            }
            return res
          }
          entry.start = visual ? () => testerP.then((t) => { if (t.paused || t.blocked || t.moved) return { ok: false, error: `not started: the tester ${t.paused ? 'paused the run' : 'left no proof report'}` }; entry.shots = t.shots; return entry.ask() }) : entry.ask
          specs.push(entry)
        }
        const codeRepaired = mode.followUp ? (await unreviewed(codeSince, last.reviewedSeen)).paths : null
        const level = Math.max(lv.level, hasTests(checks) ? lv.level : 2)
        // a task is never cross-checked: the GPT check belongs to the whole branch. A second look (re-review) repeats it only when an open
        // item came from it (`cross:`), so its items are rechecked; a first cross-check in a follow-up round has not seen the change, so it reads it all
        const crossedBefore = Boolean(this.unitState(runId, key).crossChecked)
        const crossNow = !task && (rereview ? rereview.cross : !crossedBefore && wantsCrossCheck(cfg.crossCheck, { level, lines: lv.lines ?? 0, risky: lv.risky.length > 0 }))
        // Once per run, GPT also reads a repair that touches a risky path: everything since the commit of `crossRead` (a run from
        // before that record has none). Never in place of a second look, and never on Claude.
        let repairCheck = null
        const { crossRead, crossRepairChecked } = this.unitState(runId, key)
        if (!task && !crossNow && cfg.crossCheck !== 'off' && crossRead && !crossRepairChecked) {
          const s = await since(crossRead.head)
          const skipped = (why) => this.log({ id: runId }, `cross-check of the repair since ${crossRead.head.slice(0, 10)} skipped: ${why}`)
          if (!s.ancestor) skipped('that commit is not in this branch any more') // the record stays: a failed git call reads the same
          else if ((await unreviewed(s, crossRead.seen)).repair.risky.length) {
            const roles = this.d.roles()
            const pick = s.dirty.length ? null : crossCheckRoute(roles, await this.d.usage?.('codex'), cfg.gptMaxUsedPercent)
            if (!pick) skipped(`tracked edits are not committed (${s.dirty.join(', ')})`) // the prompt's `git diff <since>..HEAD` leaves them out
            else if (pick.route === roles.cross_check && pick.route?.provider === 'codex') repairCheck = pick // a Codex fallback skips the quota limit
            else skipped(pick.route === roles.cross_check ? 'the cross_check role is not a GPT model' : pick.reason.replace(/[,:] using Claude$/, ''))
          }
        }
        let askCross = null
        if (crossNow || repairCheck) {
          const pick = repairCheck ?? crossCheckRoute(this.d.roles(), await this.d.usage?.('codex'), cfg.gptMaxUsedPercent)
          this.log({ id: runId }, `cross-check: ${pick.route?.model} (${pick.reason})${repairCheck ? ` on the repair since ${crossRead.head.slice(0, 10)}` : ''}`)
          const followUp = repairCheck ? { since: crossRead.head, open: crossRead.open, minor: crossRead.minor, met: crossRead.met } : crossedBefore ? brief.followUp : undefined
          const xprompt = reviewPrompt({ ...brief, kind: 'cross_check', skills: this.skillsFor(run, 'cross-check', { risky: skillRisky, paths: scopePaths(unit.spec), tree: wt.path }), followUp })
            + (repairCheck ? '\nThe user accepts a finding of this check only when it is about this repair or an open item above, and a realistic input or sequence shows it: name that input in the finding.' : '')
          askCross = askAgent('cross-check', 'Cross-check', 'cross-check', pick.route, xprompt, repairCheck ? { noFallback: true } : {})
        }
        // The tester: it runs the cases the repair can have changed, on a port and with data of its own; the engine turns its manifest into the
        // proof report (`<proof>/manifest.json`, index.html, mr-section.md) and its failed cases into repair items. It never blocks the run by
        // itself: no answer (twice), or a manifest that is no good, leaves its cases `not-run` for the main chat. A quota error pauses.
        const tester = async () => {
          const prev = last.tester
          const mergedFile = join(proof, 'manifest.json')
          let earlier = null // the merged manifest of the earlier round: its cases and its flows' recordings
          let earlierEntries = new Map()
          try { earlier = JSON.parse(readFileSync(mergedFile, 'utf8')); earlierEntries = keyedCases(earlier, cases) } catch { /* none yet, or unreadable: its cases run again */ }
          let acs = linkedAcs(workedOn, unit.spec)
          // a finding's tie holds for the files the items name: a code change anywhere else can show in any case
          if (acs?.files) {
            const repair = await since(judged)
            if (!repair.ancestor || !shownCode(repair).every((p) => acs.files.has(p))) acs = null
          }
          const toRun = []
          const entries = new Map() // case key → its manifest case: the kept ones, then the fresh ones
          let fresh = new Map() // flow name → the recording and steps the tester wrote this time
          for (const c of cases) {
            const e = prev?.cases?.[c.key]
            const had = earlierEntries.get(c.key)
            // a kept entry must still be one the proof report accepts (its media is there); else the case runs again
            if (testerRerun(e, e?.head ? await since(e.head) : null, !acs || [c.id, ...(c.also ?? [])].some((id) => acs.ids.has(idOf(id)))) || (e.status !== 'not-run' && !(had && entryUsable(had, proof)))) { toRun.push(c); continue }
            entries.set(c.key, had ?? notRunCase(c, 'its earlier evidence is gone, needs the main chat'))
            this.log({ id: runId }, e.status === 'pass' ? `test ${c.key}: passed at ${String(e.head).slice(0, 10)}, unchanged` : `test ${c.key}: not run, left to the main chat`)
          }
          // What a tester had finished before it was cut off, and what one of two parallel testers answered before the other paused or
          // stopped the run, is kept for this same revision, spec and decisions: only the rest runs again.
          const stamp = sha256(JSON.stringify([sha, unit.spec, brief.decisions]))
          const saved = last.testerPartial?.stamp === stamp ? last.testerPartial : null
          for (const c of toRun) {
            const had = saved?.cases[c.key]
            if (!had || !entryUsable(had, proof)) continue
            entries.set(c.key, had)
            this.log({ id: runId }, `test ${c.key}: answered before the run stopped, kept`)
          }
          fresh = new Map(saved?.media)
          const todo = toRun.filter((c) => !entries.has(c.key))
          const answered = toRun.filter((c) => entries.has(c.key))
          if (todo.length) {
            const note = (m) => this.log({ id: runId }, m)
            const ports = new Set() // handed out in this round: two testers never get one port
            const marks = (cases, got) => () => {
              const fails = cases.filter((c) => got()?.get(c.key)?.status === 'fail').map((c) => String(c.id)) // one criterion id per failed case
              return got() && { fails, open: fails.length }
            }
            // One try = its own port, data folder, database and evidence folder, so a retry (or a resume that repeats this round) never meets
            // a leaked listener, stale data or the evidence a kept case still points to. A try's evidence folder stays when one of its cases
            // is kept; else it is removed: it is new, nothing refers to it. `group`: { cases, tree, lane? } (parallel-test.js), on a second
            // try also `prior`, what the first one finished.
            const attempt = async (group) => {
              let port, dataDir, evidence, at = 'a free port'
              const prior = cases.filter((c) => group.prior?.has(c.key))
              const done = [...answered, ...prior]
              const held = cases.filter((c) => entries.has(c.key) || group.prior?.has(c.key)) // of an earlier round too
              try {
                do port = await freePort(); while (ports.has(port))
                ports.add(port)
                at = join(proof, 'tester')
                mkdirSync(at, { recursive: true })
                evidence = mkdtempSync(join(at, `r${round}-`))
                at = tmpdir()
                dataDir = mkdtempSync(join(at, 'ardhan-tester-'))
                at = dataDir
                const probe = join(dataDir, '.probe') // a folder that cannot be written fails here, before the tester starts
                writeFileSync(probe, '')
                rmSync(probe)
              } catch (e) {
                if (dataDir) removeLeft(dataDir, note)
                if (evidence) removeLeft(evidence, note)
                return { error: `no port or data folder for the tester: ${at} (${e?.code ?? 'error'})`, final: true, res: {} }
              }
              let kept = false
              try {
                const manifestFile = join(evidence, 'manifest.json')
                const dbName = testDbName(runId, round, basename(evidence))
                const text = testerPrompt({ goal: unit.goal, images: brief.images, base, files: brief.files, criteria: parseCriteria(brief.spec, { full: true }).filter((c) => group.cases.some((k) => k.id === c.id || k.also?.includes(c.id))), cases: group.cases, proven: done.some((d) => group.cases.some((c) => c.flow === d.flow)), worktree: group.tree, port, dataDir, dbName, evidenceDir: evidence, proofDir: proof, style, skills: this.skillsFor(run, 'tester', { tree: group.tree }), decisions: brief.decisions, appMap: loadAppMap(run.repo) })
                const checked = (res, cut) => {
                  // a secret in its own evidence is replaced before the check, so the manifest is not thrown away for it
                  try { redactEvidence(evidence, proof, (m) => this.log({ id: runId }, m), { dropBroken: cut }) } catch (e) { return { res, error: `its evidence cannot be redacted (${e?.code ?? 'error'})` } }
                  let manifest
                  try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) } catch (e) { return { res, error: `its manifest cannot be read (${e?.code ?? 'not valid JSON'})` } } // the parser's message would quote the file
                  // the extra cases go first: only the matched ones are checked, so one bad extra case does not refuse the manifest
                  let matchedCases
                  try { matchedCases = matchCases(manifest, group.cases, evidence, proof, { lane: group.lane, done: held }) } catch (e) { return { res, error: String(e?.message ?? e).slice(0, 200) } }
                  const { got, dropped } = matchedCases
                  if (dropped) this.log({ id: runId }, `the tester reported ${dropped} extra case${dropped === 1 ? '' : 's'} the spec did not ask for; dropped`)
                  if (cut) {
                    // only what it really reported, never a not-run that matchCases filled in; no recording, it can be incomplete
                    const finished = new Map([...got].filter(([, c]) => c.status === 'pass' || c.status === 'fail'))
                    if (finished.size) kept = true
                    return { res, got: finished, evidence, media: [] }
                  }
                  kept = true
                  // beside a peer, only its own flows: it never replaces the other side's recording
                  return { res, got, evidence, media: flowMedia(manifest, [...new Set((group.lane ? group.cases : cases).map((c) => c.flow))], evidence, proof, note) }
                }
                // A try with no usable answer (a stall, its time limit, a crash, a usage limit, a stop): the cases its manifest already holds
                // are kept, unless it edited the tree or ran on another model or provider.
                const cutOff = (res) => {
                  const error = res.error ?? 'no structured result'
                  if (res.otherRoute) this.log({ id: runId }, 'nothing of the cut try is kept: its model or provider is not the one asked, or cannot be read')
                  if (res.editedTree || res.otherRoute) return { res, error }
                  const had = checked(res, true)
                  if (had.error) this.log({ id: runId }, `nothing of the cut try is kept: ${had.error}`)
                  return { ...had, error }
                }
                // The step covers the manifest check too: output that is no good must show as a failed "Real test", not a done one.
                let out
                const ask = async () => {
                  const res = await this.agent(runId, 'tester', 'tester', { parent, cwd: group.tree, lane: group.lane, prompt: text, schema: TESTER_SCHEMA, signal: jobSignal, addDirs: [evidence, dataDir], dataDir }, task) // never the proof: the peer's evidence and the merged manifest are the engine's to write
                  if (await listening(port)) this.log({ id: runId }, `tester left 127.0.0.1:${port} listening`)
                  out = res.ok && res.structured ? checked(res) : cutOff(res)
                  // the step's answer: a cut tester that had finished every case it was asked is done
                  if (group.cases.every((c) => out.got?.has(c.key))) return { ...res, ok: true }
                  return out.error && res.ok ? { ...res, ok: false, error: out.error } : res
                }
                if (group.lane) await ask() // the two sides share one "Real test" step
                else await this.step(runId, 'tester', 'Real test', ask, round, undefined, marks([...prior, ...group.cases], () => out?.got && new Map([...(group.prior ?? []), ...out.got])))
                return out
              } finally {
                removeLeft(dataDir, note)
                if (!kept) removeLeft(evidence, note)
              }
            }
            const quota = (r) => !r.ok && Boolean(r.quota || isUsageLimit(r.error))
            const who = (group) => (group.lane ? `the ${group.lane} tester` : 'the tester')
            const checkouts = [] // every set made this round, disposed once both sides are done
            const copy = async (lanes) => {
              const made = await laneCheckouts({
                run: this.d.run, source: wt.path, sha, lanes, note, depDirs: () => this.d.store.get(runId).depDirs, worktree: (args) => this.queueWorktree(run.repo, args),
                install: async (dir) => {
                  for (const { folder, path } of await this.depTrees(runId, { path: dir })) {
                    if (!existsSync(join(wt.path, folder, 'node_modules')) || !(await depsStamp(this.d.run, path))) continue
                    const why = installBlocker(dir, folder)
                    if (why) throw new Error(`dependency install refused${folder && ` in ${folder}`}: ${why}`)
                    const { r, hint } = await this.runInstall(installCommand(path, { repo: run.repo }), path, run.repo, jobSignal)
                    if (hint) note(hint)
                    if (r.code !== 0) throw new Error(`dependency install failed${folder && ` in ${folder}`}: ${String(r.stderr).trim().split('\n').at(-1).slice(0, 200)}`)
                  }
                },
              })
              checkouts.push(made)
              return made
            }
            // a side's answer, and what any cut try had finished, outlives a pause or a stop of this same revision
            const save = (group, out) => {
              const finished = group.cases.filter((c) => (group.lane || out.error) && out.got?.has(c.key))
              if (!finished.length) return
              this.updateUnit(runId, key, (x) => {
                if (x.testerPartial?.stamp !== stamp) x.testerPartial = { stamp, cases: {}, media: [] }
                for (const c of finished) x.testerPartial.cases[c.key] = out.got.get(c.key)
                x.testerPartial.media.push(...out.media)
              })
              if (out.error) for (const c of finished) note(`test ${c.key}: finished before the tester was cut off, kept`)
            }
            const runGroup = async (group) => {
              const once = async (group) => {
                let out
                try { out = await attempt(group) } catch (e) {
                  if (!group.lane) throw e
                  // beside a peer, one side's crash never throws away the other's answer. Its checkout goes with this round, so one that
                  // cannot be put back asks nothing of the user; it is only never asked again on that tree.
                  return { error: String(e?.message ?? e).split('\n')[0].slice(0, 200), res: {}, final: Boolean(e.putBack) }
                }
                save(group, out)
                return out
              }
              const out = await once(group)
              const first = out.got ?? new Map()
              const rest = group.cases.filter((c) => !first.has(c.key))
              if (!out.error || !rest.length || out.final || quota(out.res) || out.res.mismatch || jobSignal.aborted) return out
              this.log({ id: runId }, `${who(group)} did not answer (${out.error}); asking it once more`)
              let again = { ...group, cases: rest, prior: first }
              // a failed try can leave ignored build outputs behind: a side is asked again in a new checkout, or not at all
              if (group.lane) {
                try { again = { ...again, tree: (await copy([group.lane])).trees[0] } } catch (e) {
                  note(`${who(group)} is not asked again, no fresh checkout (${String(e?.message ?? e).split('\n')[0].slice(0, 200)})`)
                  return out
                }
              }
              const next = await once(again)
              return { ...next, got: new Map([...first, ...(next.got ?? [])]) }
            }
            const split = testGroups(cases, todo)
            let copies = null
            if (split) {
              try {
                copies = await copy(split.map((g) => g.lane))
              } catch (e) {
                signal.throwIfAborted()
                note(`real test: one tester at a time, no separate checkouts (${String(e?.message ?? e).split('\n')[0].slice(0, 200)})`)
              }
            }
            const groups = copies ? split.map((g, i) => ({ ...g, tree: copies.trees[i] })) : [{ cases: todo, tree: wt.path }]
            let outs
            try {
              if (!copies) outs = [await runGroup(groups[0])]
              else {
                let settled
                await this.step(runId, 'tester', 'Real test', async () => {
                  settled = await Promise.allSettled(groups.map(runGroup)) // both end before anything is cleaned up or thrown
                  const errors = settled.map((s, i) => (s.status === 'rejected' ? String(s.reason?.message ?? s.reason) : s.value.error && `${groups[i].lane}: ${s.value.error}`)).filter(Boolean)
                  return { ok: !errors.length, error: errors.join('; ') || undefined }
                }, round, undefined, marks(todo, () => new Map(settled.flatMap((s) => [...s.value.got]))))
                const thrown = settled.find((s) => s.status === 'rejected')
                if (thrown) throw thrown.reason
                outs = settled.map((s) => s.value)
              }
            } finally { for (const c of checkouts) await c.dispose() }
            saveAppMap(outs.filter((o) => !o.error).map((o) => o.evidence), run.repo, note)
            signal.throwIfAborted()
            if (jobSignal.aborted) return { aborted: true } // a peer reviewer threw and stopped this agent: its error is the one reported, no case is recorded not-run
            const limited = outs.find((o) => o.error && quota(o.res))
            if (limited) return { paused: limited.res }
            for (const [i, out] of outs.entries()) {
              if (out.error && groups[i].cases.some((c) => !out.got?.has(c.key))) this.log({ id: runId }, `${who(groups[i])} did not answer (${out.error}); its cases stay not-run for the main chat`)
              // a side kept from before a stop keeps its own recording: a tester replaces it only for a flow it was asked
              for (const [flow, media] of out.media ?? []) if (!fresh.has(flow) || groups[i].cases.some((c) => c.flow === flow)) fresh.set(flow, media)
              for (const c of groups[i].cases) entries.set(c.key, out.got?.get(c.key) ?? notRunCase(c, `the tester did not answer (${out.error})`))
            }
            signal.throwIfAborted()
          }
          // one manifest of all the cases, in the spec's order (the kept ones keep their media), then the report: no manual step
          // a flow keeps its earlier recording and steps unless the tester wrote new ones, as long as the report still accepts them
          const keptMedia = (name) => {
            const f = (Array.isArray(earlier?.flows) ? earlier.flows : []).find((x) => x?.name === name)
            if (!f?.recording) return undefined
            const media = { recording: f.recording, steps: f.steps ?? [] }
            try { checkManifest({ flows: [{ name, ...media }] }, proof); return media } catch { return undefined }
          }
          const merged = { flows: [] }
          for (const c of cases) {
            let f = merged.flows.find((x) => x.name === c.flow)
            if (!f) merged.flows.push(f = { name: c.flow, ...(fresh.get(c.flow) ?? keptMedia(c.flow)), cases: [] })
            f.cases.push(entries.get(c.key))
          }
          // testers in their own checkouts outlive the reviewers' guard on this tree: a commit can land here before they end
          if ((await head(this.d.run, wt.path)) !== sha) return { moved: true }
          const header = { id: runId, mrUrl: this.d.store.get(runId)?.mr?.url, head: sha, date: new Date().toISOString().slice(0, 10) }
          header.security = securityTable(this.d.store.get(runId).security, sha) // the security reviewer may not have answered yet: see securityOnProof
          // The report is the proof READY points at: it is written for this head or the run does not go on. The canonical manifest is replaced
          // last, after the manifest passed the check and both report files are written; a held lock is waited for, never skipped.
          let lock
          try {
            mkdirSync(proof, { recursive: true })
            lock = await takeProofLock(`${runId}.proof`)
            checkManifest(merged, proof)
            await proofReport({ manifest: merged, dir: proof, header, run: this.d.run })
            atomicWrite(mergedFile, `${JSON.stringify(merged, null, 2)}\n`)
          } catch (e) { return { blocked: `the proof report was not written for ${sha.slice(0, 10)}: ${String(e?.message ?? e).split('\n')[0].slice(0, 300)}` } } finally { if (lock) releaseLock(lock) }
          pruneEvidence(proof, merged, (m) => this.log({ id: runId }, m)) // an evidence folder no case points to any more (all its cases ran again)
          const ran = new Set(toRun.map((c) => c.key))
          this.updateUnit(runId, key, (x) => {
            x.tester = { head: sha, cases: Object.fromEntries(cases.map((c) => [c.key, { status: entries.get(c.key).status, head: ran.has(c.key) ? sha : prev?.cases?.[c.key]?.head ?? sha, surface: c.surface }])) }
            x.proofCounts = { head: sha, ...proofCounts(merged) }
            delete x.testerPartial // the merged proof holds them now
          })
          const fails = cases.filter((c) => entries.get(c.key).status === 'fail').map((c) => {
            const e = entries.get(c.key)
            const media = (e.media ?? []).map((m) => join(proof, String(m?.path))).join(', ')
            return { id: c.id, fp: `test:${c.id}:${c.n}`, evidence: clip(`real test ${c.key} failed: ${e.actual || 'no result written'}`, 500),
              text: clip(`Real test ${c.key} failed (${c.surface}). Input: ${c.input}. Expected: ${c.expected}. The tester saw: ${e.actual || '(nothing written)'}.${media ? ` Evidence: ${media}` : ''}`, 1200) }
          })
          // the screenshots for the UI and UX reviewers: the images of every case's media, kept ones included
          // one file may prove several cases: listed once, so it takes one of the MAX_IMAGES places
          const images = [...entries.values()].flatMap((e) => (e.media ?? []).map((m) => String(m?.path ?? '')))
            .filter((p) => IMAGE_MEDIA.test(p) && !isAbsolute(p) && !p.split(/[\\/]/).includes('..')).map((p) => resolve(proof, p))
          const shots = [...new Set(images)].slice(0, MAX_IMAGES)
          return { fails, shots }
        }
        // every selected reviewer starts before any of them is awaited
        const roles = this.d.roles()
        for (const k of [task ? 'task_reviewer' : 'reviewer', ...(cases.length ? ['tester'] : []), ...specs.map((sp) => `${sp.kind}_reviewer`)]) needRoute(k, roles[k]) // before any starts: no peer is left running
        // what the reviewers about to start read uncommitted: the next round does not count it as changed (`unreviewed`)
        const seen = await uncommittedHashes(this.d.run, wt.path)
        // one that throws (not one that answers badly) stops its peers, and the run waits for them before it is blocked
        testerP = cases.length ? tester() : null
        const started = [askReviewer(), ...(askCross ? [askCross()] : []), ...specs.map((sp) => sp.start()), ...(testerP ? [testerP] : [])].map((p) => p.catch((e) => { jobs.abort(); throw e }))
        const settled = await Promise.allSettled(started)
        const failed = settled.find((r) => r.status === 'rejected' && r.reason?.putBack) ?? settled.find((r) => r.status === 'rejected') // a worktree that could not be put back needs the user: it beats a peer's backend error
        if (failed) throw failed.reason
        const done = settled.map((r) => r.value)
        if (signal.aborted) throw new Error('cancelled') // a stop killed a reviewer: end as cancelled, never retry or report "did not answer"
        review = done[0]
        cross = askCross ? done[1] : null
        specs.forEach((sp, i) => { sp.res = done[(askCross ? 2 : 1) + i] })
        const lane = testerP ? done.at(-1) : null
        // a commit landed meanwhile: neither this review nor the proof is about what the branch holds now
        if (lane?.moved || (await head(this.d.run, wt.path)) !== sha) { restart(sha); continue }
        if (lane?.paused) return { outcome: 'paused', reason: lane.paused.provider, detail: lane.paused.error, resetAt: lane.paused.quota?.resetAt }
        if (lane?.blocked) return blocked('proof_unavailable', lane.blocked) // READY points at the proof report: no report for this head, no READY
        // A reviewer that gave no answer once (a flaky read) is asked once more with the same prompt: no repair round, no new
        // checks, no new cross-check. A usage limit and a model mismatch are not flakes. A specialist is handled like the code
        // reviewer, so a security gate is never skipped silently.
        for (const r of [{ name: 'reviewer', ask: askReviewer, get: () => review, set: (v) => { review = v } }, ...specs.map((sp) => ({ name: sp.name, ask: sp.ask, get: () => sp.res, set: (v) => { sp.res = v } }))]) {
          let res = r.get()
          if ((!res.ok || !res.structured) && !(res.quota || isUsageLimit(res.error) || res.mismatch)) {
            this.log({ id: runId }, `the ${r.name} did not answer (${res.error ?? 'no structured result'}); asking it once more`)
            res = await r.ask()
            r.set(res)
          }
          if (!res.ok && (res.quota || isUsageLimit(res.error))) return { outcome: 'paused', reason: res.provider, detail: res.error, resetAt: res.quota?.resetAt }
          if (!res.ok || !res.structured) return blocked(res.mismatch ? 'model_mismatch' : 'unverified', `the ${r.name} did not answer: ${res.error ?? 'no structured result'}`)
        }
        // a not_run verdict is settled by the gate before it fails a criterion or becomes a repair item
        review.structured = settleNotRun(review.structured, gate)
        if (cross?.ok && cross.structured) cross.structured = settleNotRun(cross.structured, gate)
        if (!task) this.markCriteria(runId, review.structured, cross?.ok ? cross.structured : undefined, lane?.fails.length ? { criteria: lane.fails.map((f) => ({ id: f.id, met: false, evidence: f.evidence })) } : undefined)
        items.push(...findingsToItems(review.structured, 'review'))
        if (lane) items.push(...lane.fails.map(({ fp, text }) => ({ fp, text }))) // `test:<AC>:<n>`: a not-run case makes no item
        if (cross) {
          this.updateUnit(runId, key, (x) => { x.crossChecked = true; if (repairCheck) x.crossRepairChecked = true })
          if (cross.ok && cross.structured) items.push(...findingsToItems(cross.structured, 'cross'))
          else this.log({ id: runId }, `cross-check did not answer (${cross.error}); the Claude review stands`)
        }
        // a specialist's criteria never reach markCriteria or make an `ac:` item: the spec is context for it
        for (const sp of specs) {
          items.push(...findingsToItems({ ...sp.res.structured, criteria: [] }, sp.source))
          sp.findings = findingsOf(sp, sp.res)
          specFindings.push(...sp.findings)
        }
        if (proof) stale = await this.securityOnProof(runId, proof, sha)
        // the next round's follow-up review starts from here: this commit, what this review left open, and what it found met
        const reports = [review.structured, cross?.ok && cross.structured].filter(Boolean)
        const unmet = new Set([...reports.flatMap((r) => (r.criteria ?? []).filter((c) => !c.met).map((c) => c.id)), ...(lane?.fails ?? []).map((f) => f.id)]) // a failed real-test case is not a met criterion
        // The MINORs this round reported, then the earlier ones it did not report again that stay open (`carryMinors`).
        const found = reports.flatMap((r) => r.findings ?? [])
        const minors = found.filter((f) => f.severity === 'MINOR').map((f) => ({ title: f.title, file: f.file, text: findingText(f), affects: f.affects }))
        this.updateUnit(runId, key, (x) => {
          x.reviewedHead = sha
          x.reviewedSeen = seen
          x.reviewGuide = mergeGuide(x.reviewGuide, review.structured.guide) // the code reviewer's "where to look" list only: not the cross-check, not a specialist
          x.reviewedMet = (review.structured.criteria ?? []).filter((c) => c.met && !unmet.has(c.id)).map((c) => c.id)
          x.reviewedOpen = items.filter((i) => /^(review|cross|ac|sec|ui|ux|test):/.test(i.fp)).map((i) => i.text)
          x.reviewedMinor = uniqueMinors([...minors, ...carryMinors(x.reviewedMinor ?? [], found, codeRepaired, wt.path)])
          // What the repair check starts from: the commit the last answered cross-check read, and what it left open.
          if (cross?.ok && cross.structured && (!crossedBefore || x.crossRead)) {
            x.crossRead = {
              head: sha, seen, met: x.reviewedMet,
              open: findingsToItems(cross.structured, 'cross').map((i) => i.text),
              minor: (cross.structured.findings ?? []).filter((f) => f.severity === 'MINOR').map(findingText),
            }
          }
          for (const sp of specs) {
            ;(x.specialists ??= {})[sp.kind] = { head: sha, seen, open: items.filter((i) => i.fp.startsWith(`${sp.source}:`)).map((i) => i.text),
              findings: sp.findings.map((f) => ({ severity: f.severity, title: f.title, file: f.file, text: f.text, affects: f.affects })) }
          }
        })
      }
      // 5. the final candidate: the whole suite and the full-stage checks, once
      let fullRun = null
      if (!items.length && final.length) {
        stage('checks', { activity: 'final checks (whole suite)' })
        fullRun = await this.checksOnRealDeps(runId, wt, final, { files: lv.code, signal, compress, onEvent: this.checkEvents(runId, round, 'final', key) }, () => stage('checks', { activity: 'final checks (whole suite)' }), live)
        const unrunnableFinal = configStop(fullRun)
        if (unrunnableFinal) return unrunnableFinal
        const fk = checkItems(fullRun, fullRun.some((r) => r.status === 'FAIL') ? withExtraBase(await baselineNow()) : {})
        if (fk.preexisting.length) this.log({ id: runId }, `whole suite: already failing on the base commit (not this change): ${fk.preexisting.join(', ')}`)
        const fullSkipped = preexistingHint(fullRun, fk.preexisting, run.repo, installHint)
        if (fullSkipped) this.log({ id: runId }, `whole suite: ${fullSkipped}`)
        items.push(...hintScripts(fk.items, fullRun, run.repo, installHint, (t) => this.log({ id: runId }, `whole suite: ${t}`)))
      }
      const fps = items.map((i) => i.fp)
      for (const fp of new Set(fps)) counts[fp] = (counts[fp] || 0) + 1
      this.updateUnit(runId, key, (x) => {
        x.counts = counts
        x.pendingItems = items
        x.history.push({ round, results: [...res, ...(fullRun ?? [])].map(({ output, fullOutput, brief, failures, failureFiles, ...r }) => ({ ...r, failed: failures?.length })), items: fps, ...(handed.length && { handed }), texts: items.map((i) => { const t = i.text.split('\n')[0]; return t.length > 600 ? `${t.slice(0, 599)}…` : t }), review: review?.structured?.summary, cross: cross?.structured?.summary,
          findings: [...(review?.structured?.findings ?? []), ...(cross?.ok ? cross.structured?.findings ?? [] : []), ...specFindings].map((f) => ({ severity: f.severity, title: f.title, file: f.file })) })
      })
      if (!items.length) {
        if (stale) return blocked('proof_unavailable', stale) // READY points at the proof page: it must not contradict the MR
        if (!task) { // READY: the last push (the description stays the draft until ship), and nothing may change HEAD between this and the READY record
          const p = await sync('ready')
          if (p.paused) return { outcome: 'paused', halted: true }
          if (p.moved) continue
        }
        if ((await head(this.d.run, wt.path)) !== sha) { restart(sha); continue }
        return { outcome: 'ready', head: sha }
      }
      // 6. the ladder (the re-check of a no-op repair round failed again: is it the base's failure? then no debugger)
      if (afterRecheck !== null) {
        if (await preexistingTests()) continue
        const base = await baseStop(afterRecheck)
        if (base) return base
      }
      const rung = rungFor(counts, items)
      this.updateUnit(runId, key, (x) => { x.ladder = { rung, fingerprint: fps[0] } })
      if (rung === 'stop') return blocked('repeated_failure', openItems())
      if (round >= maxRounds + 1) break
      ;({ debugNote, escalated } = await this.climb(runId, rung, climbArgs(round)))
    }
    return blocked('repair_limit', openItems())
  }

  /**
   * Run checks. A failure whose own output (the full text, not the 60-line display tail) says a module or bin does not resolve, on a
   * linked node_modules (Next/Turbopack will not build on one either): install for real once, rerun, remember the repo.
   * Both the per-round and the full-stage checks go through here; after the install node_modules is no link, so it cannot loop.
   */
  async checksOnRealDeps(runId, wt, list, opts, restage, live) {
    const checks = async () => (await runChecks(this.d.run, wt.path, list, { stopOnConfigError: true, ...opts })).results
    let res = await checks()
    live()
    const failed = (says) => res.some((r) => r.status !== 'PASS' && says(r.fullOutput ?? r.output))
    // a check that cannot start is no dependency problem: no install, no rerun (the run stops on it)
    if (res.some((r) => isConfigError(r.spawnError))) return res
    const build = failed(needsRealDeps)
    if (!build && !failed((o) => FOLDER_TOOL_MISSING.test(o))) return res
    const linked = []
    for (const t of await this.depTrees(runId, wt)) {
      // the root: only for a build failure, and not for the merge checks (`foldersOnly`)
      if (t.folder ? ownFolder(t.root, t.folder) : build && !opts.foldersOnly) { if (unlinkDeps(t.path)) linked.push(t) }
    }
    if (!linked.length) return res
    const names = linked.map((t) => t.folder).filter(Boolean).join(', ')
    this.log({ id: runId }, `the build cannot use a linked node_modules here: installing dependencies in the worktree (remembered for this repo)${names && `: ${names}`}`)
    setRepoPref(this.d.store.get(runId).repo, { realDeps: true })
    for (const t of linked) await this.installDeps(runId, t, opts.signal)
    restage()
    res = await checks()
    live()
    return res
  }

  /**
   * The fixed checks on the worktree `cwd`. For a whole run (no `task`) the run records what ran, for the commit the worktree
   * is at, for the MR and the proof page.
   */
  async securityChecks(runId, { task, cwd, base, added, seen, signal }) {
    const at = task ? '' : await head(this.d.run, cwd)
    const uncommitted = task ? [] : Object.keys(await uncommittedHashes(this.d.run, cwd))
    const sec = await securityGate({ run: this.d.run, cwd, base, added, seen, uncommitted })
    signal.throwIfAborted() // a stopped check proves nothing
    if (!task) this.d.store.update(runId, (x) => { x.security = { ...x.security, head: at, base, checks: sec.checks } }) // the reviewer's line keeps its own commit
    return sec
  }

  /**
   * The tester writes the proof page before the security reviewer has answered: its table is put there again as the record has
   * it now. → '' or why the page could not be updated.
   */
  async securityOnProof(runId, dir, head) {
    let lock
    try {
      lock = await takeProofLock(`${runId}.proof`)
      writeSecurity(dir, securityTable(this.d.store.get(runId).security, head))
      return ''
    } catch (e) {
      return `the security table of the proof report was not updated for ${head.slice(0, 10)}: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`
    } finally { if (lock) releaseLock(lock) }
  }

  /** One rung of the ladder: a debugger note before the 2nd attempt, the strongest model for the 3rd. */
  async climb(runId, rung, { parent, unit, wt, items, style, signal, round }) {
    signal.throwIfAborted() // no debugger starts after a stop
    this.updateUnit(runId, unit.key, (x) => { x.ladder = { rung, fingerprint: items[0]?.fp } })
    let debugNote = null
    if (rung === 'debug') {
      const task = unit.key === 'run' ? undefined : unit.key
      if (task) this.updateUnit(runId, unit.key, (u) => { u.stage = 'repair'; u.stageAt = Date.now() })
      else this.stage(runId, 'repair')
      const run = this.d.store.get(runId)
      const dbg = await this.step(runId, 'debugger', 'Debugger', async () => this.agent(runId, 'debugger', 'debugger', { parent, cwd: wt.path, prompt: debuggerBrief({ worktree: wt.path, items, style, spec: unit.spec, task: unit.task, skills: this.skillsFor(run, 'debugger', { goal: run.goal, paths: scopePaths(unit.spec), tree: wt.path }), lessons: this.lessonsFor(run) }), signal }, task), round, task)
      debugNote = dbg.ok ? dbg.text : null
    }
    return { debugNote, escalated: rung === 'escalate' }
  }

  /** The live-view handler for one round's check events (`key`: the unit that runs them). */
  checkEvents(runId, round, prefix = '', key = 'run') {
    const task = key === 'run' ? undefined : key
    return (e) => {
      this.updateUnit(runId, key, (x) => { x.checks ??= {}; x.checks[e.name] = { status: e.status, ms: e.ms, ...(prefix ? { stage: prefix } : {}) } })
      this.d.store.emit({ ...e, runId, ...(task ? { task } : {}) })
      const k = `check:${prefix}${e.name}`
      const label = prefix ? `${e.name} (whole suite)` : e.name
      if (e.status === 'RUNNING' || e.status === 'SKIP') this.stepStart(runId, k, label, round, task)
      if (e.status !== 'RUNNING') this.stepEnd(runId, k, e.status === 'PASS' ? 'done' : e.status === 'SKIP' ? 'skipped' : 'failed', e.status === 'PASS' || e.status === 'SKIP' ? undefined : e.status, task)
    }
  }

  /** A usage or rate limit: the run waits (PAUSED) instead of failing; /ardhan resume (or the reset) goes on. */
  async pause(runId, provider, detail, resetAt) {
    const when = resetAt ? ` until ${new Date(resetAt).toISOString().replace('T', ' ').slice(0, 16)} UTC` : ''
    const run = this.stage(runId, 'paused', { outcome: 'PAUSED', paused: { reason: 'usage_limit', provider, detail: String(detail ?? '').slice(0, 300), resetAt, at: Date.now() } })
    this.log(run, `PAUSED: the ${provider} usage limit was reached${when}. Resume it with /ardhan resume.`)
    this.notify(run, endMessage(run))
    await this.publish(runId, 'paused')
    return this.d.store.get(runId)
  }

  /** The remote branch has commits this branch lacks and the other way round: nothing is pushed, a human reconciles them. */
  pauseDiverged(runId, detail, rewound = false) {
    const run = this.stage(runId, 'paused', { outcome: 'PAUSED', paused: { reason: 'remote_diverged', detail: String(detail ?? '').slice(0, 300), ...(rewound && { rewound: true }), at: Date.now() } })
    const advice = divergedAdvice(run)
    this.log(run, `PAUSED: ${detail}. ${advice[0].toUpperCase()}${advice.slice(1)}.`)
    this.notify(run, endMessage(run))
    return run
  }

  /** Tell the user (phone, chat) when a run needs them. Never throws. */
  notify(run, text) { this.send(this.d.notify, run, text) }

  /** `notify` and `progress` both go out this way: a notifier never breaks a run. */
  send(fn, run, text) {
    try { Promise.resolve(fn?.(run, text)).catch(() => {}) } catch { /* a notifier never breaks a run */ }
  }

  /**
   * Where the dependencies of the checkout `wt` go (repo.js depFolders), as `{ folder, path, root }`; what is left alone is logged
   * once per run. Preparing and syncing go through this list. Throws when the folders cannot be listed.
   */
  async depTrees(runId, wt) {
    const run = this.d.store.get(runId)
    const { folders, skipped, error } = await depFolders(this.d.run, wt.path, detectChecks(wt.path, projectConfig(run.repo)).checks)
    if (error) throw new Error(`package folders could not be listed in ${wt.path}: ${error}`)
    for (const s of skipped) this.leftAlone(runId, s.folder, s.why)
    return folders.map((folder) => ({ folder, path: folder ? join(wt.path, folder) : wt.path, root: wt.path }))
  }

  /** Say once per run that a package folder is left alone. */
  leftAlone(runId, folder, why) {
    const text = `${folder}: package folder left alone, ${why}`
    if (this.d.store.get(runId).depsSkipped?.includes(text)) return // read now: two tasks look at once
    this.d.store.update(runId, (x) => { (x.depsSkipped ??= []).push(text) })
    this.log({ id: runId }, text)
  }

  /**
   * `link: false` (a review's worktrees, which run the MR author's code and may write): always a real install, never a link
   * to the main checkout's node_modules, so nothing written there can reach the user's checkout or another worktree.
   */
  async prepareDeps(runId, wt, opts) {
    const trees = await this.depTrees(runId, wt)
    this.dropObsolete(runId, wt, trees)
    for (const t of trees) await this.prepareFolder(runId, t, opts)
  }

  /** The links of packages that are no longer listed (lockfile or manifest gone, folder renamed, no check names it) and their stamps go. */
  dropObsolete(runId, wt, trees) {
    const run = this.d.store.get(runId)
    const keep = [wt.path, ...trees.map((t) => t.path)]
    unlinkDepLinks(wt.path, { repo: run.repo, keep, ...(run.depDirs?.length && { all: true }), onFail: (path, why) => this.log({ id: runId }, `an obsolete node_modules link may be left: ${path} (${why})`) })
    const gone = Object.keys(run.deps ?? {}).filter((p) => p.startsWith(join(wt.path, sep)) && !keep.includes(p) && !linkLeft(p))
    if (gone.length) this.d.store.update(runId, (x) => { for (const p of gone) { delete x.deps[p]; delete x.depsHint?.[p] } })
  }

  /**
   * Asked right before a package folder is linked, unlinked or installed (an earlier install may have replaced it): it must
   * still be a folder of the checkout, and a link it has must still match the main checkout, else it goes. → usable.
   */
  async checkFolder(runId, t, link = true) {
    if (!ownFolder(t.root, t.folder)) { this.leftAlone(runId, t.folder, 'it is a link, or is reached through one'); return false }
    if (depState(t.path) !== 'link' || (link && await linkStands(this.d.run, this.d.store.get(runId).repo, t.root, t.folder))) return true
    this.log({ id: runId }, `${t.folder}: its node_modules link no longer matches the main checkout: replacing it`)
    if (unlinkDeps(t.path)) return true
    this.log({ id: runId }, `${t.folder}: the node_modules link could not be removed: nothing is installed through it`)
    return false
  }

  /** `git status --porcelain` of a tree of this run, the dependencies of its package folders left out (repo.js treeStatus). */
  statusOf(runId, cwd) {
    return treeStatus(this.d.run, cwd, this.d.store.get(runId).depDirs)
  }

  /**
   * Remove the installed dependencies of package folders from `tree` right before its unforced removal: git refuses one with
   * untracked files, and statusOf let these pass. Never through a link, and only where git tracks nothing below.
   */
  async dropInstalledDeps(runId, tree) {
    for (const folder of this.d.store.get(runId).depDirs ?? []) {
      const dir = join(tree, folder)
      if (!ownFolder(tree, folder) || depState(dir) !== 'real') continue
      const tracked = await git(this.d.run, tree, ['ls-files', '-z', '--', `:(literal)${folder}/node_modules`])
      if (tracked.code !== 0 || tracked.stdout) continue
      // one that stays makes git refuse the removal, which the caller reports
      await removeTree(join(dir, 'node_modules')).catch((e) => this.log({ id: runId }, `${folder}: installed dependencies could not be removed from ${tree}: ${e.message}`))
    }
  }

  /** A package folder whose node_modules the engine makes: never staged, and its links are looked for before a removal. */
  madeDeps(runId, folder) {
    if (!this.d.store.get(runId).depDirs?.includes(folder)) this.d.store.update(runId, (x) => { (x.depDirs ??= []).push(folder) })
  }

  /** Remove the dependency links of the checkout `path` before it is removed → null, or what is left ('path (why)'). */
  linksLeft(runId, path, repo) {
    let left = null
    unlinkDepLinks(path, { repo, ...(this.d.store.get(runId)?.depDirs?.length && { all: true }), onFail: (p, why) => { left ??= `${p} (${why})` } })
    return left
  }

  async prepareFolder(runId, wt, { link = true, signal } = {}) {
    const fs = await import('node:fs')
    if (wt.folder && !(await this.checkFolder(runId, wt, link))) return
    if (!fs.existsSync(join(wt.path, 'package.json')) || fs.existsSync(join(wt.path, 'node_modules'))) return
    // Nothing to install: no lockfile and no dependencies declared.
    const hasLock = LOCKS.some((f) => fs.existsSync(join(wt.path, f)))
    if (!hasLock) {
      let pkg = {}
      try { pkg = JSON.parse(fs.readFileSync(join(wt.path, 'package.json'), 'utf8')) } catch { /* unreadable: try the install */ }
      if (!Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }).length) return
    }
    // Fast path: same lockfile as the main checkout → link its node_modules (a junction; no reinstall).
    // Not for a workspace: its packages need their own installed node_modules (the same rule as `withCheckout` in loop.js).
    const run = this.d.store.get(runId)
    const lockName = LOCKS.find((f) => fs.existsSync(join(wt.path, f)))
    const workspace = link && jsWorkspace(wt.path)
    if (workspace) this.log({ id: runId }, `${wt.folder ? `${wt.folder}: ` : ''}a JS workspace: installing dependencies in the worktree (no link)`)
    if (wt.folder) {
      this.madeDeps(runId, wt.folder) // recorded before the link or the install: a crash still leaves it listed
      if (link && await linkFolderDeps(this.d.run, run.repo, wt.root, wt.folder)) {
        this.log({ id: runId }, `linked ${wt.folder}/node_modules from the main checkout (same lockfile)`)
        return this.markDeps(runId, wt)
      }
      return this.installDeps(runId, wt, signal)
    }
    const same = link && !workspace && !repoPrefs(run.repo).realDeps && lockName && fs.existsSync(join(run.repo, lockName)) && fs.existsSync(join(run.repo, 'node_modules'))
      && fs.readFileSync(join(run.repo, lockName), 'utf8') === fs.readFileSync(join(wt.path, lockName), 'utf8')
      && (await depsStamp(this.d.run, run.repo)) === (await depsStamp(this.d.run, wt.path)) // a manifest change with the same lockfile needs a real install
    if (same) {
      try {
        fs.symlinkSync(join(run.repo, 'node_modules'), join(wt.path, 'node_modules'), 'junction')
        this.log({ id: runId }, 'linked node_modules from the main checkout (same lockfile)')
        return this.markDeps(runId, wt)
      } catch { /* fall back to an install */ }
    }
    return this.installDeps(runId, wt, signal)
  }

  /** One dependency install in `dir`: the command's result, and the hint about install scripts that did not run ('' for none). */
  async runInstall(argv, dir, repo, signal) {
    const r = await this.d.run(argv, { cwd: dir, timeoutMs: 900_000, signal, scrub: true, env: installEnv(repo) })
    return { r, hint: homeInstallScripts(repo) ? '' : skippedScriptHint(`${r.stdout}\n${r.stderr}`, repo) }
  }

  async installDeps(runId, wt, signal) {
    const repo = this.d.store.get(runId)?.repo
    const blocker = installBlocker(wt.root ?? wt.path, wt.folder ?? '')
    if (blocker) return void this.log({ id: runId }, `${wt.folder ? `${wt.folder}: ` : ''}dependencies not installed, ${blocker}`)
    // a package folder's failed install is not repeated for the same files in this execution, whichever step or checkout asks
    const key = wt.folder && `${wt.folder}\0${await this.installStamp(runId, wt)}`
    if (key && this.failedInstalls.get(runId)?.has(key)) return
    if (wt.folder) this.madeDeps(runId, wt.folder)
    const argv = installCommand(wt.path, { repo })
    const where = wt.folder ? ` in ${wt.folder}` : ''
    this.stage(runId, this.d.store.get(runId)?.kind === 'review' ? 'review' : 'implement', { activity: `installing dependencies${where} (${argv.join(' ')})` })
    const { r, hint } = await this.runInstall(argv, wt.path, repo, signal)
    this.d.store.update(runId, (x) => { if (hint) (x.depsHint ??= {})[wt.path] = hint; else delete x.depsHint?.[wt.path] }) // a later check that fails without saying why still names it
    if (r.code !== 0) {
      if (key) this.failedInstalls.set(runId, (this.failedInstalls.get(runId) ?? new Set()).add(key))
      this.log({ id: runId }, `dependency install failed${where} (checks may error): ${r.stderr.slice(-300)}${hint && ` (${hint})`}`)
    } else {
      if (hint) this.log({ id: runId }, `${wt.folder ? `${wt.folder}: ` : ''}${hint}`)
      await this.markDeps(runId, wt)
    }
  }

  /** The install-script hint left by the install of the checkout `path` or of a package folder in it; undefined for none. */
  installHintOf(runId, path) {
    return Object.entries(this.d.store.get(runId).depsHint ?? {}).find(([p]) => p === path || p.startsWith(join(path, sep)))?.[1]
  }

  /** What an install of this worktree reads: the manifests (depsStamp) and whether install scripts run. null: no package.json. */
  async installStamp(runId, wt) {
    const stamp = await depsStamp(this.d.run, wt.path)
    // versioned: a stamp with no prefix predates scripts-off installs, so what it describes is installed once more
    return stamp && `v2:${stamp}${homeInstallScripts(this.d.store.get(runId)?.repo) ? ':scripts' : ''}`
  }

  /** Remember what the worktree's node_modules was installed from. */
  async markDeps(runId, wt) {
    const stamp = await this.installStamp(runId, wt)
    if (stamp) this.d.store.update(runId, (x) => { (x.deps ??= {})[wt.path] = stamp })
  }

  /** Remove the worktree's node_modules, the root's and each package's: pnpm and yarn do not rebuild in place. Never through a link. */
  async removeDeps(wt) {
    const root = realpathSync(wt.path)
    const manifests = await git(this.d.run, wt.path, ['ls-files', '-z', '--', ':(glob)**/package.json'])
    for (const d of manifests.stdout.split('\0').filter(Boolean).map((f) => dirname(f))) {
      const dir = join(wt.path, d)
      if (!existsSync(dir) || realpathSync(dir) !== join(root, d)) continue // reached through a link: not this worktree's folder
      unlinkDeps(dir)
      if (depState(dir) === 'real') rmSync(join(dir, 'node_modules'), { recursive: true, force: true, maxRetries: 3 }) // never below a link
    }
  }

  /**
   * Install again when the lockfile or a package.json changed since the last install (or none is recorded: an older run).
   * A changed installScripts setting removes node_modules first and drops the results made under the old one.
   * `tried` holds the stamps already attempted in this execution, so a failing install is not repeated every round.
   */
  async syncDeps(runId, wt, tried, signal) {
    const trees = await this.depTrees(runId, wt)
    this.dropObsolete(runId, wt, trees)
    for (const t of trees) await this.syncFolder(runId, t, tried, signal)
  }

  async syncFolder(runId, wt, tried, signal) {
    if (wt.folder && !(await this.checkFolder(runId, wt))) return // before the stamp: the main checkout may have moved under a link
    const stamp = await this.installStamp(runId, wt)
    if (!stamp) return
    const present = () => existsSync(join(wt.path, 'node_modules'))
    const had = this.d.store.get(runId).deps?.[wt.path]
    if (present() && had === stamp) return
    const key = `${wt.path}\0${stamp}`
    if (tried.has(key)) return // in flight, or an attempt that did not leave a recorded install
    tried.add(key)
    // a legacy stamp counts as toggled: that install may have run scripts, and its recorded verdicts came from it
    const toggled = had !== undefined && (!had.startsWith('v2:') || had.endsWith(':scripts') !== stamp.endsWith(':scripts'))
    if (toggled) {
      this.log({ id: runId }, had.startsWith('v2:') ? 'installScripts changed: removing node_modules and installing again' : 'dependencies installed before install scripts went off: removing node_modules and installing again')
      await this.removeDeps(wt)
      this.d.store.update(runId, (x) => { delete x.baseFailures; delete x.regression })
    }
    unlinkDeps(wt.path) // a link is replaced by a real install or a fresh link (prepareFolder checks it against the stamp); a real folder is installed over
    if (linkLeft(wt.path)) return void this.log({ id: runId }, `${wt.folder ? `${wt.folder}: ` : ''}node_modules is still a link that could not be removed: nothing is installed through it`)
    // toggled: never a link to the main checkout's node_modules, which was not installed for this setting
    if (!toggled && !present()) await this.prepareFolder(runId, wt, { signal })
    else await this.installDeps(runId, wt, signal)
    // only a failed attempt stays suppressed: a stamp that was installed once may be needed again (A → B → A, a deleted node_modules)
    if (present() && this.d.store.get(runId).deps?.[wt.path] === stamp) tried.delete(key)
  }

  /** The implementer should commit; anything left uncommitted is committed for it so READY means a real commit. */
  async commitLeftovers(runId, wt) {
    const st = await this.statusOf(runId, wt.path)
    if (!st.stdout.trim()) return
    await git(this.d.run, wt.path, ['add', '-A'])
    // the dependencies of package folders are never part of the change, whatever .gitignore says
    const made = this.d.store.get(runId).depDirs ?? []
    if (made.length) await git(this.d.run, wt.path, ['reset', '-q', '--', ...made.map((f) => `:(literal)${f}/node_modules`)])
    await git(this.d.run, wt.path, ['commit', '-q', '--no-gpg-sign', '-m', 'chore: commit leftover changes'], { env: await this.identity(runId) })
  }

  async ready(runId, wt, signal, h) {
    // asked before the stage flips: `ardhan follow` exits on the first `ready` it sees; `learn` is undefined for none, which also clears an earlier round's block
    const learn = await this.learnBlock(runId, signal)
    if (signal?.aborted) return this.stop(runId, 'cancelled', 'stopped by you') // a stop that came while learn ran: no READY, no preview
    // READY is for the commit that was checked (`h`, else the current one), never for one that arrived since
    const now = await head(this.d.run, wt.path)
    h ??= now
    if (now !== h) return this.stop(runId, 'head_moved', `the branch moved from ${h.slice(0, 10)} to ${now.slice(0, 10)} after it was checked: resume to check the new commits`)
    // Real-test cases the tester left to the main chat (or a failed one) on this head: no READY. The run waits in `review` with a
    // `mainChat` marker until `ardhan proof-report` brings the head to 0 not-run and 0 fail (settleProof). `ready: { head }` is
    // given to testerCounts because an earlier round's READY may still be in the record.
    const cur = this.d.store.get(runId)
    const counts = cur.tester ? testerCounts({ ...cur, ready: { head: h } }) : null
    if (counts && (counts['not-run'] || counts.fail)) {
      this.waitOnMainChat(runId, h, learn)
      return this.d.store.get(runId)
    }
    return (await this.markReady(runId, h, learn))?.run ?? this.d.store.get(runId)
  }

  /** The wait on the main chat: `review` with the marker (head, the cases not run), no READY, no preview; one phone message. `when` as in `stage`. */
  waitOnMainChat(runId, h, learn, { when } = {}) {
    const cur = this.d.store.get(runId)
    const cases = Object.entries(cur.tester?.cases ?? {}).filter(([, c]) => c.status === 'not-run').map(([key]) => key)
    const run = this.stage(runId, 'review', { mainChat: { head: h, cases, at: Date.now() }, outcome: 'WAITING', learn: learn || undefined, ready: undefined, shipPreview: undefined, shipPreparedAt: undefined, shipShownAt: undefined }, { when })
    if (!run) return null
    const c = testerCounts(run)
    this.log(run, `WAITING on the main chat: ${c['not-run']} real-test case(s) not run, ${c.fail} failed at ${h.slice(0, 10)}`)
    this.notify(run, endMessage(run))
    return run
  }

  /**
   * After `ardhan proof-report` recorded the cases of a tester-backed run for `at` (a head). The caller holds the run's lock (no executor,
   * no resume); an executor recorded alive refuses here too. A waiting run whose head has 0 not-run and 0 fail, and which the branch still
   * has, goes to READY with the learn block `ready` stored; one with cases open stays, its `mainChat.cases` refreshed. A READY or ship run
   * whose report reopened a case waits again, its preview withdrawn. → { run, why, previewError }; `why`: 'ready' (released), 'reopened',
   * 'open' (still waiting), 'moved' (the branch has commits after the proof: resume checks them), 'executor', 'stale' (not at `at` any more).
   */
  async settleProof(runId, at) {
    const run = this.d.store.get(runId)
    if (run.kind || !run.tester) return { run }
    if (this.active.has(runId) || (alive(run.executor?.pid) && !run.executor.endedAt)) return { run, why: 'executor' }
    const waits = waitsOnMainChat(run)
    if (!waits && !['ready', 'ship'].includes(run.stage)) return { run }
    if ((waits ? run.mainChat.head : run.ready?.head) !== at || run.proofCounts?.head !== at) return { run, why: 'stale' }
    const c = testerCounts(run)
    const open = c['not-run'] > 0 || c.fail > 0
    if (!waits) {
      if (!open) return { run }
      const next = this.waitOnMainChat(runId, at, run.learn, { when: (s, r) => ['ready', 'ship'].includes(s) && r.ready?.head === at })
      return { run: next ?? this.d.store.get(runId), why: next ? 'reopened' : 'stale' }
    }
    const cases = Object.entries(run.tester.cases ?? {}).filter(([, e]) => e.status === 'not-run').map(([key]) => key)
    this.d.store.update(runId, (x) => { if (x.mainChat?.head === at) { x.mainChat.cases = cases; delete x.mainChat.movedTo } }) // a new report decides again whether the branch moved
    if (open) { this.worktreeReady(runId); return { run: this.d.store.get(runId), why: 'open' } } // the card's count may have changed
    // the proof is for `at`: a branch with commits after it is not READY (the preview would refuse the new tip); resume checks them
    const tip = run.worktree?.path ? await head(this.d.run, run.worktree.path) : undefined
    if (tip !== at) {
      // the views cannot ask git: they read `movedTo` and name resume, not proof-report (there is no case left to record)
      this.d.store.update(runId, (x) => { if (x.mainChat?.head === at) x.mainChat.movedTo = tip || 'unknown' })
      this.worktreeReady(runId)
      return { run: this.d.store.get(runId), why: 'moved' }
    }
    const done = await this.markReady(runId, at, run.learn, { when: (s, r) => s === 'review' && r.mainChat?.head === at })
    return done ? { ...done, why: 'ready' } : { run: this.d.store.get(runId), why: 'stale' }
  }

  /**
   * The READY write, its ship preview and its phone message: the end of a run, and the end of a wait on the main chat. `when` as in `stage`.
   * → { run, previewError } (`previewError`: why no preview was prepared; the phone message says so), or null when `when` refused.
   */
  async markReady(runId, h, learn, { when } = {}) {
    // shipPreparedAt goes: a preview from an earlier round is not this head's (a failed preparation below must not leave it counting)
    const run = this.stage(runId, 'ready', { ready: { head: h, at: Date.now() }, outcome: 'READY', learn: learn || undefined, mainChat: undefined, shipPreparedAt: undefined, shipShownAt: undefined }, { when })
    if (!run) return null
    this.log(run, `READY at ${h.slice(0, 10)} — say "yes / ship it" after /ardhan ship to mark the MR ready`)
    // the preview is made now, so one yes that names the run can ship it; a failure changes neither the stage nor the outcome
    let previewError = ''
    try { await this.shipPreview(runId, { prepare: true }) } catch (e) { previewError = String(e?.message ?? e).slice(0, 300); this.log(run, `ship preview not prepared: ${previewError}`) }
    this.notify(run, endMessage(this.d.store.get(runId), { previewError }))
    return { run: this.d.store.get(runId), previewError }
  }

  /**
   * The "New in <repo>" block of learn-your-project for the READY message: `learn update --from-run` reads the run file under
   * ARDHAN_HOME and prints it. → the trimmed text, or '' (no `learnExe` wired, nothing new, or a failure: one note, never a changed outcome).
   * `learnExe()` is the program, or its argv prefix (a Windows npm link is node plus a script). `signal` is the run's stop: the call
   * is killed with its process tree, and a stop is not a skip. The 30 s deadline is a signal too, so a command that ignores SIGTERM
   * or leaves a child on its pipes still ends (the runner kills the tree).
   */
  async learnBlock(runId, signal) {
    const exe = this.d.learnExe?.()
    if (!exe) return ''
    const ms = this.d.learnTimeoutMs ?? 30_000
    const skip = (why) => { this.log({ id: runId }, `learn update skipped: ${String(why).replace(/\s+/g, ' ').trim()}`.slice(0, 200)); return '' }
    const deadline = AbortSignal.timeout(ms)
    try {
      // ARDHAN_HOME absolute: Store.root may be relative to this process, while a runner may start the command elsewhere
      const r = await this.d.run([...[].concat(exe), 'update', '--from-run', runId], { env: { ARDHAN_HOME: resolve(this.d.store.root) }, timeoutMs: ms, signal: signal ? AbortSignal.any([signal, deadline]) : deadline })
      if (signal?.aborted) return ''
      if (deadline.aborted || r.timedOut || r.code === 124) return skip(`timed out after ${ms / 1000} s`) // before the exit code: a clean exit on SIGTERM is still a timeout
      if (r.code === 0) return String(r.stdout ?? '').trim()
      if (r.code === 127) return skip('learn is not on PATH')
      const said = String(r.stderr ?? '').trim().split('\n')[0]
      return skip(`${said ? `${said} ` : ''}(exit ${r.code})`)
    } catch (e) { return signal?.aborted ? '' : skip(e?.message ?? e) }
  }

  /** Where a stopped run left its work: stage and round, worktree, branch, short HEAD, uncommitted files. Never throws. */
  async stoppedState(runId) {
    const run = this.d.store.get(runId)
    const at = `${run.stage}${run.round ? ` round ${run.round}` : ''}`
    const wt = run.worktree
    if (run.kind === 'audit') {
      return existsSync(run.audit?.work ?? '')
        ? `Stopped the audit, but its work folder ${run.audit.work} could not be removed: ardhan clean tries again. Nothing else runs.`
        : 'Stopped the audit: its work folder is removed. Nothing else runs.'
    }
    if (!wt?.path) return `Stopped at ${at}: no worktree yet. Nothing else runs.`
    const where = `worktree ${wt.path}, branch ${wt.branch}`
    try {
      if (!existsSync(wt.path)) return `Stopped at ${at}: ${where} is missing. Nothing else runs.`
      const sha = (await git(this.d.run, wt.path, ['rev-parse', '--short', 'HEAD'])).stdout.trim()
      const st = await this.statusOf(runId, wt.path)
      if (!sha || st.code !== 0) return `Stopped at ${at}: ${where} is not readable. Nothing else runs.`
      const files = st.stdout.split('\n').filter(Boolean).map((l) => l.slice(3))
      const dirty = files.length ? `uncommitted: ${files.slice(0, 20).join(', ')}${files.length > 20 ? ` (+${files.length - 20} more)` : ''}` : 'clean'
      return `Stopped at ${at}: ${where}, HEAD ${sha}, ${dirty}. Nothing else runs.`
    } catch {
      return `Stopped at ${at}: ${where} is not readable. Nothing else runs.`
    }
  }

  async stop(runId, reason, detail) {
    this.d.store.update(runId, (r) => {
      for (const s of r.steps ?? []) if (s.state === 'running') Object.assign(s, { state: 'failed', endedAt: Date.now() })
      for (const c of r.criteria ?? []) if (c.status === 'in_progress') c.status = 'pending' // never reviewed
    })
    const state = reason === 'cancelled' ? await this.stoppedState(runId) : undefined // read before the stage changes
    const run = this.stage(runId, reason === 'cancelled' ? 'cancelled' : 'blocked', { outcome: 'BLOCKED', blocked: { reason, detail, ...(state && { state }) }, ...(reason === 'cancelled' && { shipPreparedAt: undefined, shipShownAt: undefined, reviewPreparedAt: undefined, reviewShownAt: undefined }) }) // a stopped run is not shipped or posted on an earlier yes
    this.log(run, `BLOCKED (${reason}): ${String(detail ?? '').slice(0, 400)}`)
    if (state) this.log(run, state)
    const posted = reason === 'needs_info' ? await this.ticketAsked(runId, detail) : ''
    if (reason !== 'cancelled') this.notify(run, endMessage(run, { posted }))
    await this.publish(runId, 'blocked')
    return this.d.store.get(runId)
  }

  // ---------------------------------------------------------------- the ticket (GitLab and GitHub: moves follow the run)
  /**
   * One tracker call for the run's ticket. Every call is logged on the run; a failure is noted and never changes the
   * outcome. `call(ticket, { config, run, cwd })` is a tracker.js function (it never throws; this catches anyway).
   * → the call's result, or null when the run has no ticket. A read-only tracker (Trello, Jira) is a silent no-op.
   */
  async onTicket(runId, what, call) {
    const run = this.d.store.get(runId)
    const t = run?.ticket
    if (!t) return null
    let r
    try { r = await call(t, { config: projectConfig(run.repo), run: this.d.run, cwd: run.repo }) } catch (e) { r = { ok: false, error: String(e?.message ?? e) } }
    if (r.skipped === 'read-only') return r
    try { this.log(run, `ticket ${t.ref}: ${what} ${r.ok ? (r.skipped ? `skipped (${r.skipped})` : 'ok') : `failed: ${String(r.error).slice(0, 200)}`}`) } catch { /* a ticket call never breaks a run */ }
    return r
  }

  /** The run starts (or goes on): the ticket is in progress and, on the first start, assigned. */
  async ticketStarted(runId, first) {
    await this.onTicket(runId, 'move to in_progress', (t, o) => moveTicket(t, 'in_progress', o))
    if (first) await this.onTicket(runId, 'assign', (t, o) => assignTicket(t, o.config.tracker?.assignee, o))
  }

  /** The run is blocked on a question: post it on the ticket and move the ticket to needs_info. → the sentence for the notify ('' when it was not posted). */
  async ticketAsked(runId, detail) {
    const question = String(detail ?? '').slice(0, 1500)
    const c = await this.onTicket(runId, 'post the question', (t, o) => commentTicket(t, `Ardhan run ${runId} needs more information to go on:\n\n${question}`, o))
    await this.onTicket(runId, 'move to needs_info', (t, o) => moveTicket(t, 'needs_info', o))
    return c?.ok && !c.skipped ? ' The question was posted on the ticket.' : ''
  }

  cancel(runId) {
    this.active.get(runId)?.abort()
  }

  // ---------------------------------------------------------------- publish (the run branch and its draft MR on the code host)
  /**
   * { push: the url to push to, forge: 'gitlab' | 'github' | null } of origin; null without an origin. Read once per
   * run, before the first agent starts: an agent's own git env blocks pushes (cli-agents.js noPushEnv), the engine's
   * push passes this url with -c remote.origin.pushurl instead.
   */
  async remoteOf(run) {
    if (this.remotes.has(run.id)) return this.remotes.get(run.id)
    const url = (await git(this.d.run, run.repo, ['remote', 'get-url', 'origin'])).stdout.trim()
    if (!url) return null
    const push = (await git(this.d.run, run.repo, ['remote', 'get-url', '--push', 'origin'])).stdout.trim() || url
    // A self-hosted GitLab without "gitlab" in its host name (git.example.com) is named by the project's `forge` setting.
    const remote = { push, forge: repoForge(this.d.remoteUrl ?? url, projectConfig(run.repo).forge) }
    this.remotes.set(run.id, remote)
    return remote
  }

  /** The branch the MR targets: the run's `base`, else origin's default branch, else main. */
  async baseBranch(run) {
    if (run.base) return run.base
    return (await git(this.d.run, run.repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '') || 'main'
  }

  /**
   * Where the run's own change starts, for the MR body and the push preview: the merge base of HEAD with the MR's target
   * branch on origin (an adopted MR's own target, else `baseBranch`), after a fetch of that branch; with the fetch failed,
   * the cached `origin/<target>`; else `worktree.baseCommit`. The review and the baseline keep `baseCommit`. Never throws.
   * `mr`: the adopted MR, when the caller has read it already.
   */
  async diffBase(run, mr) {
    const wt = run.worktree
    try {
      const own = mr ?? (run.mr?.adopted && await readMr(this.d.run, run.mr.forge, { cwd: run.repo, iid: run.mr.adopted.iid }))
      const target = own?.ok && own.targetBranch ? own.targetBranch : await this.baseBranch(run)
      if (!safeRef(target)) return wt.baseCommit
      await git(this.d.run, wt.path, ['fetch', 'origin', target], { timeoutMs: 60_000 }) // a failed fetch: the cached ref below
      const r = await git(this.d.run, wt.path, ['merge-base', `refs/remotes/origin/${target}`, 'HEAD'])
      return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : wt.baseCommit
    } catch { return wt.baseCommit }
  }

  /** The MR title by the project's `mr.title` template (the spec title without one). */
  mrTitle(run) { return mrTitle(run, projectConfig(run.repo)) }

  /** The team fields of the run's MR: labels (the ticket's own among `mr.labels`, else the first) and the ticket's milestone. */
  mrFields(run) {
    const mine = (projectConfig(run.repo).mr?.labels ?? []).map(String)
    const has = new Set((run.ticket?.labels ?? []).map((l) => String(l).toLowerCase()))
    const own = mine.filter((l) => has.has(l.toLowerCase()))
    return { labels: own.length ? own : mine.slice(0, 1), milestone: run.ticket?.milestone ?? undefined }
  }

  /** The login of the forge user, the MR's assignee; undefined (and one note) when the forge does not say. */
  async assigneeOf(run, forge, cwd) {
    const me = await currentUser(this.d.run, forge, { cwd })
    if (!me.ok && !run.notes?.some((n) => n.text === NO_ASSIGNEE)) this.log(run, NO_ASSIGNEE)
    return me.ok ? me.login : undefined
  }

  /**
   * Put the forge user on the MR when it has no assignee (added, never set). Never throws: a failed read, user lookup or add is
   * one note, and the ship goes on. An unreadable list is unknown, not empty, so nobody is added then.
   */
  async assignIfNone(runId, forge, target) {
    const note = (why) => this.log({ id: runId }, `the MR was not given an assignee: ${String(why).split('\n')[0].slice(0, 200)}`)
    try {
      const now = await readBody(this.d.run, forge, target)
      if (!now.ok) return note(`could not read it: ${now.error}`)
      if (!now.assignees) return note('the forge did not list its assignees')
      if (now.assignees.length) return
      const login = await this.assigneeOf(this.d.store.get(runId), forge, target.cwd)
      if (!login) return // assigneeOf logged why
      const add = await addAssignee(this.d.run, forge, { ...target, login })
      if (!add.ok) note(`adding ${login} failed: ${add.error}`)
    } catch (e) { note(e?.message ?? e) }
  }

  /**
   * The reviewer the MR gets at the end: `asked` (a login the user named), else `none` (--no-reviewer: no reviewer at all), else
   * `mr.reviewer` (a login, or the word `none`), else the most frequent reviewer of the last 30
   * merged MRs (the user and bots left out). -> { reviewer, reviewerFrom: 'asked' | 'config' | 'recent' }, or { noReviewer: true,
   * reviewerFrom: 'asked' | 'config' } for no reviewer by choice, or {} when none is found (the
   * forge is unknown, or the read worked and found no one), or { reviewerError } (first line, at most 120 characters) when the forge could
   * not be read. A failed read of the user's own login means the count cannot leave the user out, so none is picked then. Never throws.
   */
  async reviewerOf(run, asked, none) {
    if (asked) return { reviewer: asked, reviewerFrom: 'asked' }
    if (none) return { noReviewer: true, reviewerFrom: 'asked' }
    const set = projectConfig(run.repo).mr?.reviewer
    if (set === NO_REVIEWER) return { noReviewer: true, reviewerFrom: 'config' }
    if (typeof set === 'string' && LOGIN.test(set)) return { reviewer: set, reviewerFrom: 'config' }
    const forge = (await this.remoteOf(run))?.forge
    if (!forge) return {}
    const failed = (r) => ({ reviewerError: String(r.error ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 120) || 'unknown error' })
    const me = await currentUser(this.d.run, forge, { cwd: run.repo })
    if (!me.ok) return failed(me)
    const recent = await recentReviewers(this.d.run, forge, { cwd: run.repo, self: me.login })
    if (!recent.ok) return failed(recent)
    return recent.reviewers[0] ? { reviewer: recent.reviewers[0].login, reviewerFrom: 'recent' } : {}
  }

  /** The real-test section `ardhan proof-report` wrote for the run (mr-section.md); undefined without one. */
  proofText(run) {
    try { return readFileSync(join(proofDir(run.id), 'mr-section.md'), 'utf8') } catch { return undefined }
  }

  /** MR urls of the runs this one is linked to (`--with`) that have an MR yet: the body's `Related:` line. */
  related(run) { return (run.linked ?? []).map((id) => this.d.store.get(id)?.mr?.url).filter(Boolean) }

  /** A create that opened the MR without a field the host refused: say which. */
  logDropped(run, res) { if (res.dropped) this.log(run, `MR opened without ${res.dropped.join(', ')}: the host refused one of them`) }

  /**
   * The MR body of a run as it stands now: the draft form until ship. A shipped run (`ship`) keeps the full form, with the proof and stat
   * that were shipped: a relink or a later checkpoint never writes a proof the user did not approve, nor a draft over the shipped text.
   * A ship that wrote the full body and then failed (`shipBody`: the reviewer or ready step) keeps it the same way; as the later write it
   * wins over the record of an earlier ship (`ship`), and a finished ship clears it.
   */
  currentBody(run) {
    const related = this.related(run)
    const shipped = run.shipBody ?? run.ship
    if (!shipped) return mrBody(run, { related })
    return mrBody(run, { final: true, stat: shipped.stat ?? run.shipPreview?.stat, related, proof: shipped.proof ?? run.shipPreview?.proof, files: shipped.files ?? run.shipPreview?.files })
  }

  /**
   * What putting `args.body` on the run's MR would do, without writing: Ardhan's description is kept when someone edited it on the host
   * after Ardhan last wrote it (a test report with screenshots, a reviewer's notes): that text stays. An MR Ardhan never wrote a
   * description for (opened by hand: `mr.foreign`) counts as edited when it is not empty. A failed read falls back to writing.
   * An adopted MR (`mr.adopted`, the spec's `Branch:`) is a human's: only Ardhan's marker section is written into it
   * (spliceSection), and a failed read or a marker pair that is not clean writes nothing.
   * `exact`: a continued run's block is never cut to fit the host's limit; the plan fails instead (the text is an approved one).
   * → { ok: false, error } | { ok: true, kept: true, text } | { ok: true, unchanged: true, text } | { ok: true, write, text, args }.
   * `text` is the whole description the MR has after the plan is carried out.
   */
  async planBody(runId, forge, args, { exact = false } = {}) {
    const run = this.d.store.get(runId)
    const adopted = Boolean(run.mr?.adopted)
    // an adopted MR is read and written by its number, which adoption checked (url, project, branch): not by a branch name that
    // could name another MR later. The description read must still be of that MR.
    if (adopted) args = { ...args, branch: String(run.mr.adopted.iid) }
    const now = await readBody(this.d.run, forge, args)
    if (adopted && !now.ok) return { ok: false, error: `could not read the MR description, so nothing was written: ${now.error}` }
    if (adopted && run.mr.url && now.url !== run.mr.url) return { ok: false, error: `MR ${args.branch} now reads as ${now.url}, not ${run.mr.url}, so nothing was written` }
    let body = adopted ? spliceSection(now.body, args.body, run.continues ? run.id : undefined) : args.body
    // a continued run adds a block beside the earlier phases' text: the whole description must still fit the host's limit, so this block gives way
    // shortcut: only this phase's block is cut; an earlier text that alone fills the limit fails the write (logged, retried at the next checkpoint)
    if (body && run.continues && body.length > BODY_MAX) {
      if (exact) return { ok: false, error: tooLong(body) }
      const note = '\n[cut: the description is full]'
      const keep = args.body.length - (body.length - BODY_MAX) - note.length - 1
      if (keep < 200) return { ok: false, error: `the MR description (${now.body.length} characters) leaves no room for this phase's block (limit ${BODY_MAX}), so nothing was written` }
      body = spliceSection(now.body, `${args.body.slice(0, keep)}${note}`, run.id)
    }
    // a record from before descriptions were fingerprinted (no hash, not foreign) keeps the old behaviour: write
    const known = run.mr?.bodyHash ?? (run.mr?.foreign ? null : undefined)
    // a cleared description is an edit too, once Ardhan's section was written into an adopted MR (a foreign MR that is empty is not)
    const changed = now.ok && (String(now.body).trim() || (adopted && typeof known === 'string')) && known !== undefined && bodyHash(now.body) !== known && bodyHash(now.body) !== bodyHash(body)
    if (changed || body === null) return { ok: true, kept: true, text: now.ok ? now.body : '' }
    // the host already shows this text: no write, and the stored hash stays, so an edit by a human is not taken as Ardhan's own text
    if (now.ok && known !== undefined && bodyHash(now.body) === bodyHash(body)) return { ok: true, unchanged: true, text: body }
    return { ok: true, write: body, text: body, args }
  }

  /** Put Ardhan's description on the run's MR as `planBody` says. → the updateBody result, or { ok: true, kept: true } / { ok: true, unchanged: true }. */
  async writeBody(runId, forge, args, opts) {
    const plan = await this.planBody(runId, forge, args, opts)
    if (!plan.ok) return plan
    if (plan.kept) {
      const note = 'the MR description was edited outside Ardhan: kept it, not replaced'
      if (!this.d.store.get(runId).notes?.some((n) => n.text === note)) this.log(this.d.store.get(runId), note)
      return { ok: true, kept: true }
    }
    if (plan.unchanged) return { ok: true, unchanged: true }
    const res = await updateBody(this.d.run, forge, { ...plan.args, body: plan.write })
    if (res.ok) this.d.store.update(runId, (x) => { if (x.mr) { x.mr.bodyHash = bodyHash(plan.write); delete x.mr.foreign } })
    return res
  }

  /**
   * This run's MR now has a url: bring the body of each linked run's MR up to date so it shows it. A run that is READY
   * or shipped keeps its final body. Never throws; a failed update is logged and the next checkpoint of that run fixes it.
   */
  async relink(run) {
    for (const id of run.linked ?? []) {
      try {
        const other = this.d.store.get(id)
        if (!other?.mr) continue
        const body = await this.currentBody(other)
        const res = await this.writeBody(id, other.mr.forge, { cwd: other.repo, branch: other.worktree.branch, body })
        if (!res.ok) this.log(run, `could not add the link to ${id}'s MR: ${String(res.error).slice(0, 200)}`)
      } catch (e) { this.log(run, `could not add the link to ${id}'s MR: ${String(e?.message ?? e).slice(0, 200)}`) }
    }
  }

  /**
   * Fetch the run branch, take over commits others pushed to it (fast-forward), then push (never --force).
   * → { ok: true } | { ok: false, error } | { diverged: true, detail, rewound? } (nothing pushed); `moved: true` when the
   * fast-forward changed HEAD (code the checks and the review never saw).
   */
  async pushBranch(run, remote, { fresh = false } = {}) {
    const { path, branch } = run.worktree
    const g = (args, opts) => git(this.d.run, path, args, opts)
    const fetched = await g(['fetch', 'origin', branch], { timeoutMs: 120_000 })
    let moved = false
    const first = fetched.code !== 0 && /couldn't find remote ref/i.test(fetched.stderr) // not on the remote yet: the first push sets the upstream
    if (fetched.code !== 0 && !first) return { ok: false, error: `git fetch failed: ${fetched.stderr.trim().slice(-300)}` }
    // `fresh`: a new run's branch must not exist on origin yet; taking over its commits would adopt a stranger's branch
    if (fresh && !first) return { diverged: true, detail: `origin already has a branch named ${branch}: the name is taken` }
    // an adopted branch is a human's: origin lacking a commit Ardhan saw or pushed means it was rewound or force-pushed, and a push would put it back.
    // `seen` is a record from before this check: its baseCommit stands in. A human resolves by dropping the commits (HEAD no longer has `seen`) or pushing them.
    const seen = run.mr?.adopted && (run.mr.adopted.seen ?? run.worktree.baseCommit)
    if (seen && (await g(['merge-base', '--is-ancestor', seen, 'HEAD'])).code === 0 && (first || (await g(['merge-base', '--is-ancestor', seen, 'FETCH_HEAD'])).code !== 0)) {
      return { diverged: true, rewound: true, detail: `origin/${branch} was rewound or force-pushed: it no longer has ${seen.slice(0, 10)}` }
    }
    if (!first) {
      const theirs = (await g(['rev-parse', 'FETCH_HEAD'])).stdout.trim()
      if ((await g(['merge-base', '--is-ancestor', theirs, 'HEAD'])).code !== 0) {
        if ((await g(['merge-base', '--is-ancestor', 'HEAD', theirs])).code !== 0) return { diverged: true, detail: `origin/${branch} and the run branch each have commits the other lacks` }
        const ff = await g(['merge', '--ff-only', '--no-edit', theirs])
        if (ff.code !== 0) return { ok: false, error: `fast-forward to origin/${branch} failed: ${(ff.stderr || ff.stdout).trim().slice(-300)}` }
        moved = true
        this.log(run, `took over commits pushed to ${branch} by others (now at ${theirs.slice(0, 10)})`)
      }
    }
    // nothing leaves the machine with a secret in it, whichever checkpoint this is: every commit the push would send is scanned
    const unsafe = await pushBlocker(this.d.run, path, first ? [] : ['FETCH_HEAD'], run.repo)
    if (unsafe) return { ok: false, error: unsafe, ...(moved && { moved }) }
    const push = await g(['-c', `remote.origin.pushurl=${remote.push}`, 'push', ...(first ? ['-u'] : []), 'origin', `${branch}:${branch}`], { timeoutMs: 180_000 })
    if (push.code === 0 && seen) {
      const tip = (await g(['rev-parse', 'HEAD'])).stdout.trim()
      this.d.store.update(run.id, (x) => { x.mr.adopted.seen = tip })
    }
    return push.code === 0 ? { ok: true, ...(moved && { moved }) } : { ok: false, error: `git push failed: ${push.stderr.trim().slice(-400)}`, ...(moved && { moved }) }
  }

  /**
   * A checkpoint: push the run branch and create the draft MR (once) or bring its description up to date. A no-op
   * without an origin on a known code host. A failed push or forge call is logged and retried at the next checkpoint;
   * it never fails the run. The description stays the draft (summary and to-do) until ship writes the full one. → { skipped } | { ok, moved? } | { paused: true } (diverged).
   * `moved: true`: the checkpoint took over commits by others, so HEAD changed: the caller re-verifies before it goes on.
   */
  async publish(runId, reason) {
    try {
      const run = this.d.store.get(runId)
      if (!run?.worktree?.path || run.worktree.removed || run.paused?.reason === 'remote_diverged') return { skipped: true }
      if (run.self) return { skipped: true } // no human reads a self-fix: its branch, spec and description stay here, and only self.js landFix pushes it
      const remote = await this.remoteOf(run)
      if (!remote?.forge) {
        if (!run.notes.some((n) => n.text === LOCAL_ONLY)) this.log(run, LOCAL_ONLY)
        return { skipped: true }
      }
      // the start of a new run: its branch has no commit of its own yet, so a branch of that name on origin is someone else's
      const pushed = await this.pushBranch(run, remote, { fresh: reason === 'start' && !run.mr })
      if (pushed.diverged) {
        if (['blocked', 'paused', 'cancelled'].includes(run.stage)) { this.log(run, `not pushed: ${pushed.detail}`); return { ok: false } }
        this.pauseDiverged(runId, pushed.detail, pushed.rewound)
        return { paused: true }
      }
      const moved = pushed.moved ? { moved: true } : {}
      if (!pushed.ok) return { ...this.publishFailed(run, reason, pushed.error), ...moved }
      const now = this.d.store.get(runId)
      const args = { cwd: run.worktree.path, branch: run.worktree.branch, body: this.currentBody(now) }
      // GitHub refuses a PR with no commits, and a draft with nothing in it is noise on GitLab: the branch is pushed, and the
      // draft opens at the first checkpoint with a commit.
      if (!now.mr && (await git(this.d.run, run.worktree.path, ['rev-list', '--count', `${run.worktree.baseCommit}..HEAD`])).stdout.trim() === '0') {
        if (!now.notes.some((n) => n.text === NO_COMMITS_YET)) this.log(now, NO_COMMITS_YET)
        return { ok: true, ...moved }
      }
      let res = now.mr
        ? await this.writeBody(runId, remote.forge, args)
        : await createDraft(this.d.run, remote.forge, { ...args, ...this.mrFields(now), assignee: await this.assigneeOf(now, remote.forge, run.worktree.path), base: await this.baseBranch(run), title: this.mrTitle(now) })
      if (res.ok && !now.mr) {
        // an MR that already existed (opened by hand, or its record was lost): its text is not Ardhan's, so no hash
        this.d.store.update(runId, (x) => { x.mr = { url: res.url, forge: remote.forge, createdAt: Date.now(), ...(res.existing ? { foreign: true } : { bodyHash: bodyHash(args.body) }) } })
        this.logDropped(now, res)
        await this.relink(this.d.store.get(runId))
      }
      if (res.ok && res.existing) res = { ...(await this.writeBody(runId, remote.forge, args)), url: res.url }
      if (!res.ok) return { ...this.publishFailed(run, reason, res.error), ...moved }
      return { ok: true, ...moved }
    } catch (e) {
      return this.publishFailed({ id: runId }, reason, e?.message ?? e)
    }
  }

  publishFailed(run, reason, error) {
    // 800: a push-guard refusal ends with how to clear a false hit
    try { this.log(run, `publish (${reason}) failed: ${String(error).slice(0, 800)}; retrying at the next checkpoint`) } catch { /* a checkpoint never breaks a run */ }
    return { ok: false }
  }

  // ---------------------------------------------------------------- ship
  /** A review is a draft of notes on somebody else's MR, and a resolve merges into an existing MR: neither has a run branch to push or ship. */
  notAReview(run, what) {
    if (run?.kind === 'audit') throw new Error(`run ${run.id} is an audit of the codebase, not a change of ours: there is nothing to ${what}. A paused audit goes on with plain ardhan resume ${run.id}; else ${AUDIT_RESTART}`)
    if (run?.kind === 'review') throw new Error(`run ${run.id} is a review of an MR, not a change of ours: there is nothing to ${what}. Post the draft with ardhan review-post ${run.id}`)
    if (run?.kind === 'resolve') throw new Error(`run ${run.id} resolves the conflicts of an MR, not a change of ours: there is nothing to ${what}. Push a waiting merge with ardhan resolve-push ${run.id}, or run ardhan resolve again`)
  }

  /** The MR of a run as the forge has it now: 'opened' | 'merged' | 'closed', or null (no MR, or the read failed). */
  async mrState(run, { timeoutMs } = {}) {
    if (!run?.mr?.forge) return null
    const iid = run.mr.adopted?.iid ?? parseMrRef(run.mr.url).iid
    if (!iid) return null
    const r = await readMr(this.d.run, run.mr.forge, { cwd: run.repo, iid, timeoutMs })
    return r.ok && ['opened', 'merged', 'closed'].includes(r.state) ? r.state : null
  }

  /**
   * A waiting run (READY or ship preview) whose MR was merged or closed on the forge is done: record `mrClosed`. A run that
   * is running, an MR that is still open and a failed read change nothing. One forge read per run at most every 5 minutes
   * (`mrSeenAt`), because the board polls. `repo` limits it to one repository. Every waiting run is scanned, however old.
   * The stamp is written before the read and a read is cut at 10 s, so a hanging forge cannot outlive the caller's
   * timeout (the dashboard kills `ardhan board` at 30 s) and re-hang the next poll. The reads run in parallel.
   * Before those reads, a local pass (no forge read, no `mrSeenAt`): a waiting run that another run continues (`continues`
   * names it and that run has a `worktree`, so it took over the branch and MR) is done with `supersededBy`.
   */
  async settleWaitingRuns({ repo } = {}) {
    const now = Date.now()
    // still waiting: READY or ship, not running in this process, no live executor of another one
    const waiting = (r) => r && ['ready', 'ship'].includes(r.stage) && !this.active.has(r.id) && !(alive(r.executor?.pid) && !r.executor.endedAt)
    const all = this.d.store.list(Infinity)
    const successor = new Map() // earlier run id → the run that continues it and has a live worktree (a removed one no longer owns the branch)
    for (const r of all) if (r.continues && r.worktree && !r.worktree.removed && !successor.has(r.continues)) successor.set(r.continues, r.id)
    for (const r of all) {
      const by = successor.get(r.id)
      if (!by || !waiting(r) || (repo && r.repo !== repo)) continue
      // The executor's own lock, then a fresh read: a resume that took the lock (or started an executor) since the list was read
      // keeps its run. A held lock means somebody works on it: skip, the next poll looks again.
      let lock
      try { lock = takeLock(r.id) } catch { continue }
      try {
        if (!waiting(this.d.store.get(r.id))) continue
        // `when`: the stage is checked again under the store's lock
        const done = this.stage(r.id, 'done', { supersededBy: by }, { when: (s) => ['ready', 'ship'].includes(s) })
        if (done) this.log(done, `continued by run ${by}: run done`)
      } finally { releaseLock(lock) }
    }
    const due = this.d.store.list(Infinity).filter((r) => waiting(r) && r.mr && (!repo || r.repo === repo) && now - (r.mrSeenAt ?? 0) >= 300_000)
    await Promise.all(due.map(async (r) => {
      this.d.store.update(r.id, (x) => { x.mrSeenAt = now })
      const state = await this.mrState(r, { timeoutMs: 10_000 })
      // the read took a while: a run resumed meanwhile keeps its new state (no await between this check and the write)
      if ((state === 'merged' || state === 'closed') && waiting(this.d.store.get(r.id))) this.log(this.stage(r.id, 'done', { mrClosed: { state, at: now } }), `MR ${state} on the forge: run done`)
    }))
  }

  /**
   * Each proof of a run with what the engine finds now: the file exists, its sha256 still matches, and the commits made after
   * the proof's head (up to 20 listed). A read-only reviewer cannot run `sha256sum`, so the engine does and the brief shows
   * the answer in `check`. Never throws; undefined without proofs.
   */
  async checkProofs(proofs, cwd) {
    if (!proofs?.length) return undefined
    return Promise.all(proofs.map(async (p) => {
      let check
      try {
        const sum = createHash('sha256').update(readFileSync(p.path)).digest('hex')
        const log = await git(this.d.run, cwd, ['log', '--oneline', '-n', '20', `${p.head}..HEAD`])
        if (sum !== p.sha256) check = `NOT verified: the file now has sha256 ${sum}`
        else if (log.code !== 0) check = `NOT verified: the head ${p.head} is not in this branch`
        else check = `verified: file exists, sha256 matches; ${log.stdout.trim() ? `commits made after the proof's head:\n${log.stdout.trim()}` : 'no commit after the proof\'s head'}`
      } catch (e) {
        check = `NOT verified: cannot read the file (${e.code ?? e.message})`
      }
      return { ...p, check }
    }))
  }

  /**
   * What /ardhan ship shows before the user says yes. A done run whose MR is still open can be previewed (and shipped) again.
   * The preview fixes everything ship will do: the reviewer and where it came from (`asked`, a login the user named, else the setting, else
   * the recent count; the source decides whether ship saves it, so it is part of `id`),
   * the real-test proof text, and the description as it will stand on the MR: `body` is that text, with the host's own text kept
   * or Ardhan's block spliced into an adopted MR (`descriptionKept` when ship will write none). `generated` is what ship writes.
   * `id` names this exact preview: an approval carries it, so a newer preview replaces it and refuses the older yes.
   * `prepare` (the engine at READY, `proof-report`) stores it and `shipPreparedAt` and leaves the stage as it is.
   */
  async shipPreview(runId, { reviewer: asked, noReviewer, prepare } = {}) {
    const run = this.d.store.get(runId)
    this.notAReview(run, 'ship')
    if (waitsOnMainChat(run)) throw new Error(WAITS_ON_MAIN_CHAT(run))
    // a preview made again (proof-report) keeps the reviewer the user named in an earlier one
    if (prepare && !asked && !noReviewer && run?.shipPreview?.reviewerFrom === 'asked') ({ reviewer: asked, noReviewer } = run.shipPreview)
    if (asked && noReviewer) throw new Error(BOTH_REVIEWER_FLAGS)
    if (asked && !LOGIN.test(asked)) throw new Error(`"${asked}" is not a valid login`)
    if (run?.stage === 'done') {
      const state = await this.mrState(run)
      if (state !== 'opened') throw new Error(`run is done and its MR is ${state ?? 'not readable'}, not open: nothing to ship again`)
    } else if (run?.stage !== 'ready' && run?.stage !== 'ship') throw new Error(`run is ${run?.stage}, not READY`)
    const wt = await this.worktree(runId) // a worktree removed by ardhan clean is made again on its branch
    const h = await head(this.d.run, wt.path)
    if (h !== run.ready.head) throw new Error(`commits were added after the run was verified; run ardhan resume ${run.id} to check and review them first`)
    // an adopted MR keeps its own title, so the preview shows the one on the forge; its target branch is the diff base's
    const own = run.mr?.adopted && await readMr(this.d.run, run.mr.forge, { cwd: run.repo, iid: run.mr.adopted.iid })
    const from = await this.diffBase(run, own)
    const log = await git(this.d.run, wt.path, ['log', '--oneline', `${from}..HEAD`])
    const stat = (await git(this.d.run, wt.path, ['diff', '--stat', from, 'HEAD'])).stdout.trim()
    // not read from the stat (it shortens long paths); --no-renames lists a rename's source too (the MR removes it); a failed read is no empty diff
    const names = await git(this.d.run, wt.path, ['diff', '--name-only', '--no-renames', '-z', from, 'HEAD'])
    if (names.code !== 0) throw new Error(`the changed files cannot be listed for the preview: ${(names.stderr || `git exited ${names.code}`).trim().slice(0, 300)}`)
    const files = names.stdout.split('\0').filter(Boolean)
    const remote = await git(this.d.run, run.repo, ['remote', 'get-url', 'origin'])
    const title = run.mr?.adopted ? (own.ok ? own.title : `(the MR's own title is kept)`) : this.mrTitle(run)
    const proof = this.proofText(run)
    const generated = mrBody(run, { final: true, stat, files, related: this.related(run), proof })
    const long = tooLong(generated)
    if (long) throw new Error(long)
    // the description as it will be on the MR: the host's own text when a human edited it, else the generated one (spliced into an adopted MR)
    let body = generated
    let descriptionKept = false
    if (run.mr) {
      const plan = await this.planBody(runId, run.mr.forge, { cwd: wt.path, branch: wt.branch, body: generated }, { exact: true })
      if (!plan.ok) throw new Error(`the MR description cannot be previewed: ${plan.error}`)
      body = plan.text
      descriptionKept = Boolean(plan.kept)
    }
    const who = await this.reviewerOf(run, asked, noReviewer)
    const preview = { head: h, branch: wt.branch, title, body, generated, bodyHash: bodyHash(body), ...(descriptionKept && { descriptionKept }), commits: log.stdout.trim(), stat, files, remote: remote.stdout.trim() || null, mrUrl: run.mr?.url ?? null, ...who, proof }
    preview.id = createHash('sha256').update(JSON.stringify([preview.head, preview.title, preview.generated, preview.bodyHash, preview.reviewer ?? null, preview.noReviewer ?? false, preview.reviewerFrom ?? null, preview.descriptionKept ?? false])).digest('hex').slice(0, 32)
    // a closed MR that was opened again is open: a clean must not take its worktree on the strength of the old state
    this.d.store.update(runId, (x) => { delete x.mrClosed })
    // every write of the preview sets the time again and clears the time it was shown: a yes given for an earlier preview (before
    // this one was made, or after its ship-preview) covers neither the hook's rule (a) nor rule (b) for this one
    const stored = { shipPreview: preview, shipPreparedAt: Date.now() }
    if (!prepare) this.stage(runId, 'ship', { ...stored, shipShownAt: undefined })
    // prepared: the stage stays (follow ends on `ready`); skipped when the run moved on while this was built (a resume, a new head,
    // or an explicit ship-preview that wrote its own preview meanwhile and must not be replaced by this one)
    else this.d.store.update(runId, (x) => { if (['ready', 'ship'].includes(x.stage) && x.ready?.head === h && x.shipPreparedAt === run.shipPreparedAt) { Object.assign(x, stored); delete x.shipShownAt } })
    return preview
  }

  /**
   * Finish the run: push the last commits, put the full description (with the real-test proof) on the MR, add the reviewer and mark
   * it ready, move the ticket to review, remember the reviewer, remove the task worktrees (the run's own stays until its MR is merged
   * or closed, see cleanFinished). A run with no draft (an old run, or the forge was down) gets its MR now, as a draft that is marked
   * ready only after the reviewer is added. Only after a verified human yes for this exact preview (`approval.preview` is its id) and head.
   * `reviewer` (--reviewer) overrides the preview's. Refuses, before any push or forge write, without a reviewer, while the previewed proof
   * still names a local path, from inside a task worktree, and when the description on the MR is no longer the one previewed.
   * It writes the preview's text, never a newer one. Never merges.
   */
  async ship(runId, approval, { reviewer: asked, noReviewer } = {}) {
    if (asked && noReviewer) throw new Error(BOTH_REVIEWER_FLAGS)
    const run = this.d.store.get(runId)
    this.notAReview(run, 'ship')
    if (waitsOnMainChat(run)) throw new Error(WAITS_ON_MAIN_CHAT(run))
    if (run.stage !== 'ready' && run.stage !== 'ship') throw new Error(`run is ${run.stage}, not waiting to ship: a stopped or finished run is shipped only after a new ship preview`)
    const p = run.shipPreview
    if (!p) throw new Error('run /ardhan ship first to see the preview')
    if (!p.id || approval.preview !== p.id) throw new Error('this yes was for another preview than the one stored now (a newer ship preview replaced it); run /ardhan ship again, show it, and ask again')
    const none = !asked && Boolean(noReviewer || p.noReviewer) // the user chose no reviewer: an explicit --reviewer still wins
    const reviewer = none ? undefined : asked || p.reviewer
    if (!reviewer && !none) throw new Error('no reviewer: none is set in mr.reviewer and none was found in the last merged MRs; run /ardhan ship again with --reviewer <login> or --no-reviewer')
    if (reviewer && !LOGIN.test(reviewer)) throw new Error(`"${reviewer}" is not a valid login`)
    const local = localMediaPaths(p.proof)
    if (local.length) throw new Error(`the real-test proof still has local paths (${local.join(', ')}); upload the files, put their URLs (https://..., or the /uploads/<secret>/<file> path GitLab answers an upload with) in mr-section.md in place of the paths, then run /ardhan ship-preview again`)
    // ship closes the tabs of the task worktrees before it removes them: from a terminal inside one of them it would close itself
    const here = (run.tasks ?? []).find((t) => t.worktree?.path && !t.worktree.removed && inside(t.worktree.path))
    if (here) throw new Error(`ship is running inside the worktree of ${here.id} (${here.worktree.path}), which it removes and whose tabs it closes; run it from the run's own worktree ${run.worktree.path} or the repository, nothing was changed`)
    const wt = run.worktree
    const h = await head(this.d.run, wt.path)
    if (h !== p.head || approval.head !== p.head) throw new Error('the branch changed after the preview; run /ardhan ship again')
    const remote = p.remote && (await this.remoteOf(run))
    if (!remote) throw new Error('no git remote "origin": nothing to push to')
    const forge = remote.forge ?? 'github' // an unknown host: gh, as before
    // the user said yes to this text: ship writes it, and refuses when it would differ now (a linked MR opened since gives a new Related
    // line) or when the MR's description is no longer what the preview showed
    const args = { cwd: wt.path, branch: wt.branch, body: p.generated }
    const changed = 'the MR description is no longer the one the preview showed (someone edited it, a linked MR opened, or the MR changed); run /ardhan ship again to see the new one'
    if (mrBody(run, { final: true, stat: p.stat, files: p.files, related: this.related(run), proof: p.proof }) !== p.generated) throw new Error(changed)
    if (run.mr) {
      const plan = await this.planBody(runId, forge, args, { exact: true })
      if (!plan.ok) throw new Error(plan.error)
      if (bodyHash(plan.text) !== p.bodyHash) throw new Error(changed)
    }
    const pushed = await this.pushBranch(run, remote)
    if (pushed.rewound) throw new Error(`${pushed.detail}; nothing was pushed. ${divergedAdvice(run, { rewound: true }).replace(/^./, (c) => c.toUpperCase())}`)
    if (pushed.diverged) throw new Error(`${pushed.detail}; nothing was pushed. Merge or rebase them, then ${VERIFY_NEW_COMMITS(runId)}`)
    if (!pushed.ok) throw new Error(pushed.error)
    // the push took over commits by others: they were not in the preview the user said yes to
    if ((await head(this.d.run, wt.path)) !== p.head) throw new Error(`commits by others were added to the branch; ${VERIFY_NEW_COMMITS(runId)}`)
    const fullBody = () => ({ proof: p.proof ?? '', stat: p.stat, files: p.files, at: Date.now() }) // what the MR holds once the full description is on it
    let url = run.mr?.url
    let made = null
    if (!run.mr) {
      // a draft: it becomes ready only after the reviewer is on it, so a refused reviewer never leaves a ready MR without one
      made = await createDraft(this.d.run, forge, { ...args, ...this.mrFields(run), assignee: await this.assigneeOf(run, forge, wt.path), base: await this.baseBranch(run), title: p.title })
      if (!made.ok) throw new Error(`pushed ${wt.branch}, but opening the MR failed: ${made.error}`)
      url = made.url
      // a MR just created holds the full body: its url and shipBody are stored together, so a relink that sees the url never writes the draft over it
      this.d.store.update(runId, (x) => {
        x.mr = { url, forge, createdAt: Date.now(), ...(made.existing ? { foreign: true } : { bodyHash: bodyHash(args.body) }) }
        if (!made.existing) x.shipBody = fullBody()
      })
      this.logDropped(run, made)
      await this.relink(this.d.store.get(runId))
    }
    const target = run.mr?.adopted ? { ...args, branch: String(run.mr.adopted.iid) } : args
    // a draft of ours (or an MR that was there already: its record was lost, or a human opened it) gets the full description now; one just created has it
    if (!made || made.existing) {
      if (made?.existing) { // not the MR the preview could show: what it holds is read now, and a different text is a new preview
        const plan = await this.planBody(runId, forge, args, { exact: true })
        if (!plan.ok || bodyHash(plan.text) !== p.bodyHash) throw new Error(`pushed ${wt.branch}, but the MR of this branch already existed with a description the preview did not show, so it was left as it is. ${changed}`)
      }
      const upd = await this.writeBody(runId, forge, args, { exact: true })
      if (!upd.ok) throw new Error(`pushed ${wt.branch}, but updating the MR description failed: ${upd.error}`)
      // the full body is on the MR: a later relink or checkpoint must write it again, not the draft, even if the reviewer or ready step fails.
      // A kept description (a human's edit) was not replaced: nothing to record.
      if (!upd.kept) this.d.store.update(runId, (x) => { x.shipBody = fullBody() })
    }
    // added, never set: a reviewer somebody put on the MR stays
    const add = none ? { ok: true } : await addReviewer(this.d.run, forge, { ...target, login: reviewer })
    if (!add.ok) throw new Error(`pushed ${wt.branch}, but adding the reviewer failed: ${add.error}`)
    // an MR that ship created already has the user as its assignee; any other one gets him when it has none
    if (!made || made.existing) await this.assignIfNone(runId, forge, target)
    // an adopted MR may be ready already (a human marked it): it stays as it is; a failed read calls markReady as for any run
    const cur = run.mr?.adopted && await readMr(this.d.run, forge, { cwd: run.repo, iid: run.mr.adopted.iid })
    const ready = cur?.ok && !cur.draft ? { ok: true } : await markReady(this.d.run, forge, target)
    if (!ready.ok) throw new Error(`pushed ${wt.branch}, but marking the MR ready failed: ${ready.error}`)
    this.d.store.update(runId, (x) => { delete x.mrClosed })
    // `proof`, `stat` and `files` are what was shipped: a later relink writes these, never a newer proof
    this.stage(runId, 'done', { ship: { approvedHead: p.head, quote: approval.quote, prUrl: url, reviewer, at: Date.now(), proof: p.proof ?? '', stat: p.stat, files: p.files } })
    const done = this.d.store.update(runId, (x) => { delete x.shipBody }) // the finished ship's record is the latest body now
    this.log(done, `MR ready: ${url ?? wt.branch}`)
    await this.onTicket(runId, 'move to review', (t, o) => moveTicket(t, 'review', o))
    // the next preview of this repo offers the same reviewer; the repo's own project.json is never written. A reviewer that came from
    // mr.reviewer is already saved (in the home file or the repo's): rewriting it would only reformat the user's file.
    const from = asked || noReviewer ? 'asked' : p.reviewerFrom
    if (from === 'asked' || from === 'recent') {
      const saved = reviewer ?? NO_REVIEWER // --no-reviewer is saved as `mr.reviewer: none`
      try { saveMrReviewer(run.repo, saved) } catch (e) { this.log({ id: runId }, `could not save mr.reviewer (${saved}): ${String(e?.message ?? e).slice(0, 200)}`) }
    }
    await this.removeTaskWorktrees(runId).catch(() => {}) // the run's own worktree stays: its MR is still open
    return done
  }

  /** Would removing this worktree lose work: uncommitted files, or a HEAD on no branch? One git cannot read counts too. */
  async holdsWork(runId, cwd) {
    const st = await this.statusOf(runId, cwd)
    return st.code !== 0 || porcelainDirty(st.stdout) || (await git(this.d.run, cwd, ['symbolic-ref', '-q', 'HEAD'])).code !== 0
  }

  /** Remove each task worktree of the run (forced; the node_modules links first, never followed). -> false when one is left (logged). */
  async dropTaskWorktrees(runId) {
    let left = false
    for (const t of this.d.store.get(runId)?.tasks ?? []) {
      const tw = t.worktree
      if (!tw?.path || tw.removed) continue
      const linked = this.linksLeft(runId, tw.path, this.d.store.get(runId).repo)
      if (linked) {
        left = true
        this.log({ id: runId }, `kept the worktree of ${t.id} (${tw.path}): a linked node_modules there could not be removed: ${linked}`)
        continue
      }
      // a repair that could not commit its work (or never got to): forced removal would lose it
      if (tw.unsaved && existsSync(tw.path) && await this.holdsWork(runId, tw.path)) {
        left = true
        this.log({ id: runId }, `kept the worktree of ${t.id} (${tw.path}): a repair left work there that is not committed; commit or discard it, then ardhan clean`)
        continue
      }
      const tr = await git(this.d.run, this.d.store.get(runId).repo, ['worktree', 'remove', '--force', tw.path])
      if (existsSync(tw.path)) {
        left = true
        this.log({ id: runId }, `could not remove the worktree of ${t.id} (${tw.path}): ${tr.stderr.trim().slice(0, 200)}`)
      } else this.d.store.update(runId, (x) => { const e = x.tasks.find((y) => y.id === t.id); if (e?.worktree) e.worktree.removed = true })
    }
    return !left
  }

  /**
   * The removal at the end of the run: the task worktrees only. With Orca on, their tabs are closed and their cards completed first
   * (a failure is the hook's one note, never a reason to keep a worktree); the run's own worktree, tabs and card are left alone: its
   * MR is still open, and this may be running inside that worktree's needs-you chat. -> false when a task worktree is left.
   */
  async removeTaskWorktrees(runId) {
    const run = this.d.store.get(runId)
    if (!run?.tasks?.some((t) => t.worktree?.path && !t.worktree.removed)) return true
    try { await this.d.orca?.closeTasks?.(run) } catch { /* Orca never keeps a worktree */ }
    return this.dropTaskWorktrees(runId)
  }

  /**
   * Delete a run's worktree (the branch stays) and its task worktrees. The node_modules links are removed first, never followed.
   * `safe`: only the run's own worktree, and without force (git refuses a tree with changes): for a worktree that may hold work.
   * With Orca on, the run's Orca tabs are closed first (awaited; a failure is the hook's one note, never a reason to keep the
   * worktree).
   */
  async removeWorktree(runId, { safe = false } = {}) {
    const run = this.d.store.get(runId)
    const wt = run?.worktree
    if (!wt?.path || wt.removed || this.active.has(runId)) return false
    if (!safe && !(await this.dropTaskWorktrees(runId))) return false // keep the run's worktree; a later call retries the tasks left
    try { await this.d.orca?.close?.(this.d.store.get(runId)) } catch { /* Orca never keeps a worktree */ }
    const linked = this.linksLeft(runId, wt.path, run.repo)
    if (linked) {
      this.log({ id: runId }, `kept the worktree ${wt.path}: a linked node_modules there could not be removed: ${linked}`)
      try { await this.d.orca?.kept?.(this.d.store.get(runId), 'worktree kept: a linked node_modules could not be removed') } catch { /* Orca never keeps a worktree */ }
      return false
    }
    if (safe) await this.dropInstalledDeps(runId, wt.path) // only freeBranchHolder asks for a safe removal, after its checks
    const r = await git(this.d.run, run.repo, ['worktree', 'remove', ...(safe ? [] : ['--force']), wt.path])
    // git cannot delete deep node_modules paths on Windows ("Filename too long"); node can. The links are gone, so
    // this only ever deletes the worktree's own files.
    const stillLinked = this.linksLeft(runId, wt.path, run.repo)
    if (!safe && r.code !== 0 && existsSync(wt.path) && !stillLinked && /ardhan(-wt|[\\/]worktrees)/.test(wt.path)) {
      try { rmSync(wt.path, { recursive: true, force: true, maxRetries: 3 }) } catch { /* reported below */ }
    }
    if (existsSync(wt.path)) {
      // the tabs are closed and the card completed: with the worktree kept, the card says so again
      try { await this.d.orca?.kept?.(this.d.store.get(runId), `worktree kept: could not remove (${r.stderr.trim().slice(0, 200) || `exit ${r.code}`})`) } catch { /* Orca never keeps a worktree */ }
      return false
    }
    await git(this.d.run, run.repo, ['worktree', 'prune'])
    this.d.store.update(runId, (x) => { x.worktree.removed = true })
    this.log({ id: runId }, `worktree removed (branch ${wt.branch} kept)`)
    return true
  }

  /**
   * A done run that shipped an MR (`ship`, `mr`): is its MR open, or not readable? The forge is read every time: a recorded
   * `mrClosed` is not trusted, because a closed MR can be opened again. A merged or closed MR is recorded (`mrClosed`) and the answer
   * is false; an open one drops a stale record. Cancelled and blocked runs, and done runs with no MR, are false.
   */
  async mrStillOpen(run) {
    if (run.stage !== 'done' || !run.ship || !run.mr) return false
    const state = await this.mrState(run)
    if (state === 'merged' || state === 'closed') {
      this.d.store.update(run.id, (x) => { x.mrClosed = { state, at: Date.now() } })
      return false
    }
    if (state === 'opened' && run.mrClosed) this.d.store.update(run.id, (x) => { delete x.mrClosed })
    return true
  }

  /**
   * `ardhan clean` and the tool's `clean`: settle the runs whose MR was merged or closed, remove the worktrees of finished
   * runs (done, cancelled, blocked; not running here, no live executor elsewhere), delete the remote and local branch of each
   * finished run whose own MR was merged (`deleteMergedBranch`), clean the review worktrees. `repo`: one repository only.
   * → the lines to show the user.
   */
  async cleanFinished({ repo } = {}) {
    await this.settleWaitingRuns({ repo }) // a run whose MR was merged or closed is done: its worktree goes too
    const finished = (r) => r && ['done', 'cancelled', 'blocked'].includes(r.stage) && !this.active.has(r.id) && !(alive(r.executor?.pid) && !r.executor.endedAt)
    // shortcut: the newest 200 runs only, older finished runs keep their worktree and branch; raise when that bites
    const runs = () => this.d.store.list(200).filter((x) => (!repo || x.repo === repo) && finished(x))
    const lines = []
    for (const x of runs().filter((y) => y.worktree && !y.worktree.removed)) {
      // a shipped run keeps its worktree (a review may still ask for changes) until its MR is merged or closed
      const open = await this.mrStillOpen(x) // the forge read can take a while, so it runs before the lock
      // the run may have resumed meanwhile (another process): under the run's lock, what is on disk now decides, not the snapshot
      const release = this.d.store.lock(x.id)
      try {
        const cur = this.d.store.get(x.id)
        if (!finished(cur) || cur.stage !== x.stage || !cur.worktree || cur.worktree.removed) { lines.push(`kept ${x.worktree.path}: the run changed while it was checked`); continue }
        if (open) lines.push(`kept ${x.worktree.path}: MR still open or not readable (${x.mr.url})`)
        else lines.push(`${(await this.removeWorktree(x.id)) ? 'removed' : 'kept (could not remove)'} ${x.worktree.path}`)
      } finally { release() }
    }
    for (const x of runs()) {
      lines.push(...await this.deleteMergedBranch(x.id))
    }
    for (const { id, error } of this.cleanAudits({ repo })) lines.push(error ?? `removed the work folder of audit ${id}`)
    // the worktrees and containers a crashed or ended review left behind
    for (const c of await this.cleanReviews({ repo })) lines.push(`removed ${c.removed} review worktree(s) of ${c.id}${c.left ? `, ${c.left} kept (could not remove)` : ''}${c.docker === false ? '; its containers were not removed: docker did not answer (the next clean tries again)' : ''}`)
    return lines
  }

  /**
   * Delete the remote branch of a finished run whose own MR the forge reports as merged, then its local branch and task
   * branches. Only a branch Ardhan made: the run has an MR it opened (not adopted, not a continued run), the MR reads back as
   * merged from a branch of origin (no fork) named like the run branch, which is neither the MR's target nor origin's default
   * branch, and origin's tip of it is the MR's head (a push after the merge keeps it). The push is leased on that head. A
   * branch already gone from origin is recorded without a push. A local branch with a commit the MR head lacks (never
   * published) stays, with a line. Returns the lines to show ([] for a silent refusal). Never throws; one forge read per call.
   * shortcut: a worktree that could not be removed keeps its local branch, and the record stops the next clean from retrying it.
   */
  async deleteMergedBranch(runId) {
    const run = this.d.store.get(runId)
    const branch = run?.worktree?.branch
    if (!run?.mr?.forge || run.mr.adopted || run.continues || run.remoteBranchDeleted || ['review', 'resolve'].includes(run.kind) || !safeRef(branch)) return []
    if (this.active.has(runId) || (alive(run.executor?.pid) && !run.executor.endedAt)) return []
    const iid = parseMrRef(run.mr.url).iid
    if (!iid) return []
    const g = (args, opts) => git(this.d.run, run.repo, args, opts)
    try {
      const mr = await readMr(this.d.run, run.mr.forge, { cwd: run.repo, iid })
      if (!mr.ok || mr.state !== 'merged' || mr.fork || mr.sourceBranch !== branch || !mr.headSha || mr.targetBranch === branch) return []
      const def = (await g(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '')
      if (branch === def || (!def && ['main', 'master'].includes(branch))) return []
      const ls = await g(['ls-remote', 'origin', `refs/heads/${branch}`])
      if (ls.code !== 0) return [`kept remote branch ${branch}: cannot read origin: ${ls.stderr.trim().slice(-300)}`]
      const tip = ls.stdout.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === `refs/heads/${branch}`)?.[0]
      if (tip && tip !== mr.headSha) return [] // pushed to after the merge
      if (tip) {
        const del = await g(['push', 'origin', '--delete', `--force-with-lease=refs/heads/${branch}:${mr.headSha}`, branch], { timeoutMs: 120_000 })
        if (del.code !== 0) return [`kept remote branch ${branch}: ${(del.stderr || del.stdout).trim().slice(-300) || `exit ${del.code}`}`]
      }
      this.d.store.update(runId, (x) => { x.remoteBranchDeleted = { branch, sha: mr.headSha, at: Date.now() } })
      // the local branches, unless a worktree still holds them (git would refuse too)
      const held = new Set((await g(['worktree', 'list', '--porcelain'])).stdout.split('\n').filter((l) => l.startsWith('branch ')).map((l) => l.slice(7).trim().replace(/^refs\/heads\//, '')))
      const gone = []
      const lines = [tip ? `deleted remote branch ${branch} (MR !${iid} merged)` : `remote branch ${branch} was already gone (MR !${iid} merged)`]
      for (const b of [branch, ...(run.tasks ?? []).map((t) => t.worktree?.branch)]) {
        if (!safeRef(b) || held.has(b)) continue
        // -D drops commits nobody published (the worktree and its reflog are gone): only a branch the MR head contains goes
        if ((await g(['merge-base', '--is-ancestor', b, mr.headSha])).code !== 0) lines.push(`kept local branch ${b}: has commits not in the MR`)
        else if ((await g(['branch', '-D', b])).code === 0) gone.push(b)
      }
      if (gone.length) this.log({ id: runId }, `local branch ${gone.join(', ')} deleted`)
      return lines
    } catch (e) {
      return [`kept remote branch ${branch}: ${String(e?.message ?? e).slice(0, 300)}`]
    }
  }

  // ---------------------------------------------------------------- review of an MR (somebody else's change)
  /**
   * `ardhan review`: a run of kind 'review'. Reads the MR, its earlier notes, the ticket and the paired MRs, makes detached
   * worktrees (MR head, merge base, a writable probe at the head, each paired MR's head), runs the project's checks on the
   * head and on the base and compares them per test, lets the reviewer (route `reviewer`, effort high) probe the code in the
   * probe worktree, adds the cross-check's findings for a risky or big diff, saves the draft (review.js saveReview) and ends
   * in stage `ready`. Nothing is written to the forge: `ardhan review-post` does that, after the user's yes. Every worktree
   * and every container named `ardhan-review-<run>*` is removed at the end, also when a step fails or the run is stopped.
   */
  async review(runId, parent) {
    const controller = new AbortController()
    this.active.set(runId, controller)
    const { signal } = controller
    try {
      this.d.store.update(runId, (x) => { x.execStartedAt ??= Date.now(); delete x.paused })
      this.stage(runId, 'review')
      await this.cleanReviews() // what a crashed review left behind
      const read = await this.step(runId, 'read', 'Read MR, notes, ticket, pairs', () => this.reviewRead(runId))
      const { run, forge, mr, ci, notes, ticket, pairs, previous } = read
      const cfg = { ...RUN_DEFAULTS, ...projectConfig(run.repo) }
      // The security checks run on the fresh probe, before any install or project code: an install script or a `lint --fix`
      // there can rewrite what would be scanned.
      const scan = ({ probe, mergeBase }) => this.step(runId, 'checks-security', 'Security checks', async () => {
        try {
          // their own list of the changed paths: one that is short would silently drop files from the checks
          const files = (await gitText(this.d.run, probe.path, 'diff', ['--name-only', '--no-renames', '-z', mergeBase, 'HEAD'])).split('\0').filter(Boolean)
          const added = await addedLines(this.d.run, probe.path, mergeBase)
          const found = { ...(await securityHits({ run: this.d.run, cwd: probe.path, base: mergeBase, added, files })), added }
          // where the lines of the earlier round's head are now: its findings keep their ids by it
          const was = previous?.mr?.headSha
          if (SHA_RE.test(was ?? '')) {
            try { found.moved = lineMap(await gitText(this.d.run, probe.path, 'diff', [...DIFF_FLAGS, '--no-renames', was, 'HEAD'])) }
            catch (error) { this.log(run, `earlier head ${was.slice(0, 10)} could not be compared (${redact(String(error?.message ?? error)).value}): security findings keep their ids by line order`) }
          }
          return found
        } catch (error) {
          const why = redact(String(error?.message ?? error)).value
          return { ok: false, error: why, hits: [], notes: [`security checks: not checked (${why})`] }
        }
      })
      const t = await this.step(runId, 'worktrees', 'Worktrees + deps', () => this.reviewTrees(runId, { forge, mr, pairs, signal, scan }))
      const { mergeBase } = t
      const live = () => { if (signal.aborted) throw new Error('stopped by you') } // a stop ends the review between steps too
      live()

      // the project's checks, on the base and on the head, compared per test; {files} checks get the changed files that exist on that side
      let execution = { rows: [ciRow(ci)] }
      const checksOn = (path) => detectChecks(path, projectConfig(run.repo)).checks
      const filesOn = (path) => Object.keys(t.files).filter((f) => existsSync(join(path, f)))
      const headChecks = checksOn(t.head.path)
      if (headChecks.length) {
        const baseRes = await this.step(runId, 'checks-base', 'Checks on the merge base', () => runChecks(this.d.run, t.base.path, checksOn(t.base.path), { files: filesOn(t.base.path), signal }))
        live()
        const headRes = await this.step(runId, 'checks-head', 'Checks on the MR head', () => runChecks(this.d.run, t.head.path, headChecks, { files: filesOn(t.head.path), signal }))
        live()
        execution = { rows: [ciRow(ci), ...compareChecks(baseRes.results, headRes.results)] }
      } else this.log(run, 'no checks found for this project: the review runs without a check comparison')
      const newFailures = execution.rows.reduce((n, r) => n + r.new.length, 0)
      if (newFailures) this.log(run, `${newFailures} failure(s) are new on the MR head`)
      const before = { head: await fingerprint(this.d.run, t.head.path), base: await fingerprint(this.d.run, t.base.path) }

      // the reviewer, in the probe worktree (it may run the tests and the app there); a cross-check for a risky or big diff
      const sec = t.security
      const lv = levelOf(t.files, { riskyPaths: cfg.riskyPaths || undefined, added: sec.added })
      const risky = lv.risky.length > 0
      const promptInput = { mr, notes, ticket, pairs: t.pairDiffs, previous: previous?.result, execution, mergeBase, files: Object.keys(t.files), run: runId }
      const prompt = mrReviewPrompt({ ...promptInput, skills: this.skillsFor(run, 'mr-reviewer', { risky, paths: Object.keys(t.files), tree: t.head.path }) })
      const reviewing = this.step(runId, 'review', 'Review', () => this.agent(runId, 'reviewer', 'reviewer', { parent, cwd: t.probe.path, prompt, schema: MR_REVIEW_SCHEMA, signal, readOnly: false }))
      // a security reviewer that fails is a "Not checked" line, never the end of the review
      const securing = risky && this.step(runId, 'review-security', 'Security review', () => this.agent(runId, 'security-reviewer', 'security_reviewer', { parent, cwd: t.head.path, prompt: mrReviewPrompt({ ...promptInput, readOnly: true, focus: 'security', skills: this.skillsFor(run, 'security-reviewer', { tree: t.head.path }) }), schema: MR_REVIEW_SCHEMA, signal }))
        .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))
      let crossing
      const level = Math.max(lv.level, hasTests(headChecks) ? lv.level : 2)
      if (wantsCrossCheck(cfg.crossCheck, { level, lines: lv.lines ?? 0, risky: lv.risky.length > 0 })) {
        const pick = crossCheckRoute(this.d.roles(), await this.d.usage?.('codex'), cfg.gptMaxUsedPercent)
        this.log(run, `cross-check: ${pick.route?.model} (${pick.reason})`)
        crossing = this.step(runId, 'cross-check', 'Cross-check', () => this.agent(runId, 'cross-check', pick.route, { parent, cwd: t.head.path, prompt: mrReviewPrompt({ ...promptInput, readOnly: true, skills: this.skillsFor(run, 'mr-reviewer', { risky, paths: Object.keys(t.files), tree: t.head.path }) }), schema: MR_REVIEW_SCHEMA, signal }))
      }
      const [review, ...second] = await Promise.all([reviewing, securing, crossing])
      // an answer of the wrong shape counts as none: merging it would end the review and lose the other findings
      const [security, cross] = second.map((r) => (r?.ok && r.structured && !mergeable(r.structured) ? { ok: false, error: 'its answer is not a review' } : r))
      live()
      if (!review.ok || !review.structured) throw new Error(`the reviewer did not answer: ${review.error ?? 'no structured result'}`)
      // the head and the base are what the checks and the findings point at: they must not have changed
      const guard = await this.step(runId, 'guard', 'Head and base unchanged', async () => {
        const moved = []
        for (const [name, tree, fp] of [['MR head', t.head, before.head], ['merge base', t.base, before.base]]) if ((await fingerprint(this.d.run, tree.path)) !== fp) moved.push(name)
        return moved.length ? { ok: false, error: `the reviewer or its helper changed the ${moved.join(' and ')} worktree` } : { ok: true }
      })
      if (!guard.ok) throw new Error(guard.error)
      if (cross && !(cross.ok && cross.structured)) this.log(run, `cross-check did not answer (${cross.error}); the Claude review stands`)
      const silent = security && !(security.ok && security.structured) ? [`security review: not checked (the reviewer gave no answer: ${redact(String(security.error ?? 'no structured result')).value})`] : []
      // the order matters: of two reports of one problem, the earlier in this merge stays
      const main = carryOutOfScope(review.structured, previous?.result) // an earlier out_of_scope id stays out of scope
      const earlier = [...(previous?.result?.findings ?? []), ...(previous?.result?.prior ?? [])].map((x) => x.id)
      let merged = mergeFixed(main, { hits: sec.hits, notes: [...sec.notes, ...silent] }, previous?.result, sec.moved)
      if (security?.ok && security.structured) merged = mergeCross(merged, security.structured, { earlier, label: 'Security review', sameLine: true, notChecked: true })
      if (cross?.ok && cross.structured) merged = mergeCross(merged, cross.structured, { earlier })
      const result = reconcilePrior(merged)

      // the draft
      const round = (previous?.round ?? 0) + 1
      const rendered = renderReview(result, { round, execution, run: runId })
      const tooLong = reviewTooLong(forge, rendered)
      if (tooLong) throw new Error(tooLong) // a draft that could not be posted whole is never shown
      const saved = saveReview(runId, { runId, round, forge, mr: { iid: mr.iid, title: mr.title, webUrl: mr.webUrl, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch, headSha: mr.headSha, baseSha: mr.baseSha, startSha: mr.startSha }, result, execution, rendered })
      const summary = { verdict: result.verdict, counts: countsOf(result), round, sha256: saved.sha256, headSha: mr.headSha }
      await this.reviewCleanup(runId) // before READY: a finished review leaves nothing behind
      this.d.store.update(runId, (x) => { x.review = summary })
      const done = this.stage(runId, 'ready', { ready: { head: mr.headSha, at: Date.now() }, outcome: 'READY', reviewPreparedAt: Date.now(), reviewShownAt: undefined, reviewShownSha256: undefined }) // the draft is saved: one yes naming the run posts it (hook rule b); a yes given for an earlier round's draft does not cover it
      this.log(done, `REVIEW READY: ${headline(summary)} — ardhan review-preview ${runId}`)
      this.notify(done, endMessage(done))
      return this.d.store.get(runId)
    } catch (error) {
      if (signal.aborted) return this.stop(runId, 'cancelled', 'stopped by you')
      return this.stop(runId, 'error', String(error?.message ?? error))
    } finally {
      await this.reviewCleanup(runId)
      this.active.delete(runId)
    }
  }

  /** Read the MR, its notes, the ticket of its description, the paired MRs and the last review of it → { ok, run, forge, mr, ci, notes, ticket, pairs, previous }. */
  async reviewRead(runId) {
    const run = this.d.store.get(runId)
    const remote = await this.remoteOf(run)
    const forge = run.reviewOf.forge ?? remote?.forge // a full URL names its forge (a self-hosted GitLab's host says nothing); a bare ref reads it from origin and the project settings
    if (!forge) throw new Error('origin is not on a known code host (GitLab, GitHub); a self-hosted GitLab needs "forge": "gitlab" in the project settings')
    const cfg = projectConfig(run.repo)
    if (cfg.error) throw new Error(`project settings: ${cfg.error}`)
    const iid = run.reviewOf.iid
    const mr = await readMr(this.d.run, forge, { cwd: run.repo, iid })
    if (!mr.ok) throw new Error(`could not read MR !${iid}: ${mr.error}`)
    if (mr.state !== 'opened') throw new Error(`MR !${iid} is ${mr.state}: only an open MR is reviewed`)
    if (!SHA_RE.test(mr.headSha ?? '')) throw new Error(`MR !${iid} has no usable head commit (${JSON.stringify(mr.headSha)})`)
    const ci = await readCiStatus(this.d.run, forge, { cwd: run.repo, mr }) // never throws; a missing or unreadable status is 'none' or 'unknown'
    const disc = await readDiscussions(this.d.run, forge, { cwd: run.repo, iid })
    if (!disc.ok) throw new Error(`could not read the notes of MR !${iid}: ${disc.error}`) // a review without the earlier rounds would repeat them
    this.d.store.update(runId, (x) => { x.mr = { url: mr.webUrl, forge, iid }; x.goal = `Review !${iid}: ${mr.title}`.slice(0, 200) })

    const origin = (await git(this.d.run, run.repo, ['remote', 'get-url', 'origin'])).stdout.trim()
    let ticket = null
    const ref = ticketRefOf(mr.description, { remote: origin, tracker: cfg.tracker })
    if (ref) {
      const tk = await readTicket(ref, { run: this.d.run, remote: origin, tracker: cfg.tracker, cwd: run.repo })
      if (tk.error) this.log(run, `ticket ${ref} not read: ${String(tk.error).slice(0, 200)}`)
      else ticket = tk
    }

    // paired MRs of the same ticket in the folders beside this one, and the ones given with --with DIR!N
    const pairs = []
    const addPair = async (dir, n, why) => {
      if (pairs.some((p) => p.dir === dir && p.iid === n)) return
      const originOf = (await git(this.d.run, dir, ['remote', 'get-url', 'origin'])).stdout.trim()
      const pm = await readMr(this.d.run, forgeOf(originOf) ?? forge, { cwd: dir, iid: n })
      if (!pm.ok || pm.state !== 'opened' || !SHA_RE.test(pm.headSha ?? '')) return this.log(run, `paired MR ${basename(dir)}!${n} not used (${why}): ${pm.ok ? pm.state : pm.error}`)
      pairs.push({ dir, forge: forgeOf(originOf) ?? forge, ...pm })
    }
    try { for (const p of await findPairedMrs(this.d.run, { repo: run.repo, mr, forge })) await addPair(p.dir, p.iid, 'same ticket') } catch (e) { this.log(run, `paired MRs not searched: ${String(e?.message ?? e).slice(0, 200)}`) }
    for (const w of run.reviewOf.with ?? []) await addPair(w.dir, w.iid, '--with')
    if (pairs.length) this.log(run, `paired MRs: ${pairs.map((p) => `${basename(p.dir)}!${p.iid}`).join(', ')}`)

    // the newest finished review of this MR (same host, project and number) is the earlier round, whichever clone it ran from
    const key = mrKey(mr.webUrl)
    const last = key && this.d.store.list(Infinity).find((x) => x.kind === 'review' && x.id !== runId && x.review?.sha256 && mrKey(x.mr?.url) === key)
    const previous = last ? loadReview(last.id) : null
    return { ok: true, run: this.d.store.get(runId), forge, mr, ci, notes: disc.notes, ticket, pairs, previous }
  }

  /**
   * Make the commits of an MR available in `dir` and find its merge base → { head, base, tip } (full shas; `tip` is the target
   * branch's tip, '' when it could not be fetched). The head comes from the forge's MR ref, else the source branch, else the sha
   * itself; the base from the target branch's tip.
   */
  async reviewCommits(dir, forge, mr, signal) {
    const g = (args) => git(this.d.run, dir, args, { timeoutMs: 180_000, signal })
    const has = async (sha) => Boolean(sha) && SHA_RE.test(sha) && (await g(['cat-file', '-e', `${sha}^{commit}`])).code === 0
    for (const ref of [forge === 'gitlab' ? `refs/merge-requests/${mr.iid}/head` : `refs/pull/${mr.iid}/head`, mr.sourceBranch, mr.headSha]) {
      if (await has(mr.headSha)) break
      if (safeRef(ref) || ref === mr.headSha) await g(['fetch', 'origin', ref])
    }
    if (!(await has(mr.headSha))) throw new Error(`commit ${mr.headSha} of MR !${mr.iid} is not in ${dir} and could not be fetched (a fork's branch is not on origin)`)
    let tip = ''
    if (safeRef(mr.targetBranch) && (await g(['fetch', 'origin', mr.targetBranch])).code === 0) tip = (await g(['rev-parse', 'FETCH_HEAD'])).stdout.trim()
    if (!tip && safeRef(mr.targetBranch)) tip = (await g(['rev-parse', '--verify', '-q', `refs/remotes/origin/${mr.targetBranch}^{commit}`])).stdout.trim()
    let base = tip ? (await g(['merge-base', mr.headSha, tip])).stdout.trim() : ''
    if (!base && (await has(mr.baseSha))) base = mr.baseSha
    if (!base) throw new Error(`no merge base of MR !${mr.iid} with ${mr.targetBranch}`)
    return { head: mr.headSha, base, tip }
  }

  /** The review's worktrees (all detached, under the Ardhan worktree root) with their dependencies; the changed files; the paired MRs' diffs; `t.security` = `scan(t)`, run before the first install. Every path is recorded on the run (`reviewWorktrees`) before git makes it, so a crash leaves a list for `cleanReviews`. */
  async reviewTrees(runId, { forge, mr, pairs, signal, scan }) {
    const run = this.d.store.get(runId)
    const add = async (repo, name, sha) => {
      const root = join(ardhanHome(), 'worktrees', basename(repo))
      mkdirSync(root, { recursive: true })
      const path = join(root, `review-${runId}-${name}`)
      this.d.store.update(runId, (x) => { (x.reviewWorktrees ??= []).push({ repo, path }) })
      const r = await git(this.d.run, repo, ['worktree', 'add', '--detach', path, sha], { signal })
      if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim().slice(0, 300)}`)
      return { path }
    }
    const { head: headSha, base: mergeBase } = await this.reviewCommits(run.repo, forge, mr, signal)
    const t = { head: await add(run.repo, 'head', headSha), base: await add(run.repo, 'base', mergeBase), probe: await add(run.repo, 'probe', headSha), mergeBase, pairDiffs: [] }
    t.security = await scan(t)
    for (const w of [t.head, t.base, t.probe]) await this.prepareDeps(runId, w, { link: false, signal }) // each its own install: the probe writes, the head and base are compared
    const gd = (await git(this.d.run, t.probe.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
    this.d.store.update(runId, (x) => { x.gitDir = gd || undefined; x.reviewBase = mergeBase })
    this.log(run, `worktrees: head ${headSha.slice(0, 10)}, merge base ${mergeBase.slice(0, 10)}, probe${pairs.length ? `, ${pairs.length} paired` : ''}`)
    // the changed files with their line counts (levelOf); -z keeps odd file names exact
    const stat = await gitText(this.d.run, t.head.path, 'diff', ['--numstat', '-z', '--no-renames', mergeBase, 'HEAD'])
    t.files = {}
    for (const part of stat.split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(part)
      if (m) t.files[m[3]] = (Number(m[1]) || 0) + (Number(m[2]) || 0)
    }
    for (const p of pairs) {
      const c = await this.reviewCommits(p.dir, p.forge, p, signal).catch((e) => { this.log(run, `paired MR ${basename(p.dir)}!${p.iid} not used: ${String(e?.message ?? e).slice(0, 200)}`); return null })
      if (!c) continue
      const w = await add(p.dir, `pair-${t.pairDiffs.length + 1}`, c.head)
      t.pairDiffs.push({ ref: `${basename(p.dir)}!${p.iid}`, title: p.title, diff: (await git(this.d.run, w.path, ['diff', c.base, 'HEAD'])).stdout })
    }
    return t
  }

  /**
   * Remove every worktree recorded on a review (`reviewWorktrees`) and every container whose name starts with `ardhan-review-<run>`.
   * A worktree that could not be removed stays on the list for the next try. Idempotent; never throws.
   * → { removed, left } (worktrees) and `docker`: false when docker did not answer, so the containers were not removed.
   */
  async reviewCleanup(runId) {
    const mine = join(ardhanHome(), 'worktrees')
    const left = []
    const trees = this.d.store.get(runId)?.reviewWorktrees ?? []
    for (const tree of trees) {
      const { repo, path } = tree
      try {
        const linked = this.linksLeft(runId, path, repo)
        if (linked) { left.push(tree); this.log({ id: runId }, `could not remove the review worktree ${path}: a linked node_modules there could not be removed: ${linked}`); continue } // never followed into the main checkout's packages
        await git(this.d.run, repo, ['worktree', 'remove', '--force', path])
        if (existsSync(path) && path.startsWith(mine)) rmSync(path, { recursive: true, force: true, maxRetries: 3 })
        await git(this.d.run, repo, ['worktree', 'prune'])
        if (existsSync(path)) { left.push(tree); this.log({ id: runId }, `could not remove the review worktree ${path}`) }
      } catch (e) { left.push(tree); try { this.log({ id: runId }, `could not remove the review worktree ${path}: ${String(e?.message ?? e).slice(0, 200)}`) } catch { /* cleanup never throws */ } }
    }
    // containers first: the list is the only record `cleanReviews` has, so it is cleared only after docker answered
    let docker = true
    try {
      const prefix = `ardhan-review-${runId}`
      const ps = await this.d.run(['docker', 'ps', '-a', '--filter', `name=${prefix}`, '--format', '{{.Names}}'], { timeoutMs: 30_000 })
      if (ps.code === 127) { /* docker is not installed: no container to remove */ } else if (ps.code !== 0) docker = false // the daemon did not answer: try again next time
      else {
        const names = ps.stdout.split('\n').map((s) => s.trim()).filter((n) => n.startsWith(prefix))
        if (names.length) {
          const rm = await this.d.run(['docker', 'rm', '-f', '-v', ...names], { timeoutMs: 60_000 })
          if (rm.code === 0) this.log({ id: runId }, `removed container(s): ${names.join(', ')}`)
          else docker = false
        }
      }
    } catch { docker = false }
    try { this.d.store.update(runId, (x) => { if (x.reviewWorktrees) x.reviewWorktrees = docker ? left : [...left, ...trees.filter((t) => !left.includes(t))] }) } catch { /* the run is gone */ }
    return { removed: trees.length - left.length, left: left.length, docker }
  }

  /**
   * Run `reviewCleanup` for every review or resolve run that is no longer running (no live executor pid, or it ended; not active
   * in this process) and still has recorded worktrees: what a crash left. A resolve that waits for the user's yes to push (stage
   * ready) keeps its worktree: the push comes from it. `repo`: only the runs of that repo. → [{ id, removed, left, docker }]. Never throws.
   */
  async cleanReviews({ repo } = {}) {
    const out = []
    for (const x of this.d.store.list(Infinity)) {
      const n = x.reviewWorktrees?.length
      if (!['review', 'resolve'].includes(x.kind) || (x.kind === 'resolve' && x.stage === 'ready') || !n || (repo && x.repo !== repo) || this.active.has(x.id) || (alive(x.executor?.pid) && !x.executor.endedAt)) continue
      const r = await this.reviewCleanup(x.id)
      out.push({ id: x.id, removed: r.removed, left: r.left, docker: r.docker })
    }
    return out
  }

  // ---------------------------------------------------------------- the on-demand codebase audit (audit.js)
  /**
   * One audit: a throwaway clone of the base branch, the `auditor` agent in it, its report copied to `<home>/audits/`. The work
   * folder is gone before the run's outcome is stored, however the audit ends. Nothing is committed, pushed or posted.
   */
  async audit(runId) {
    const controller = new AbortController()
    this.active.set(runId, controller)
    const { signal } = controller
    try {
      this.d.store.update(runId, (x) => { x.execStartedAt ??= Date.now(); delete x.paused })
      this.stage(runId, 'review')
      let end, left
      try { end = await this.auditReport(runId, signal) } catch (error) { end = { reason: 'error', detail: String(error?.message ?? error) } } finally { left = this.auditCleanup(runId) }
      // a clone left behind is never `done` or `paused`: the run blocks, so nothing resumes over it (a stop says it itself)
      if (left.error) {
        const ended = end.paused ? 'It also hit a usage limit.' : end.reason ? `It had also ended with ${end.reason}: ${end.detail}` : `The report is saved: ${end.report}`
        end = { reason: 'cleanup_failed', detail: `${left.error}. Remove it, or run ardhan clean. ${ended}` }
      }
      if (signal.aborted) return await this.stop(runId, 'cancelled', 'stopped by you')
      if (end.paused) return await this.pause(runId, end.paused.provider, end.paused.error, end.paused.quota?.resetAt)
      if (end.reason) return await this.stop(runId, end.reason, end.detail)
      const done = this.stage(runId, 'done', { outcome: 'DONE', audit: { ...this.d.store.get(runId).audit, ...end } })
      this.log(done, `AUDIT DONE: ${auditHeadline(end)} — ${end.report}`)
      this.notify(done, endMessage(done))
      return this.d.store.get(runId)
    } finally {
      this.active.delete(runId)
    }
  }

  /** Clone, ask, read the report → { report, verdict, counts } | { paused: <agent result> } | { reason, detail }. */
  async auditReport(runId, signal) {
    const route = this.d.roles().reviewer
    if (route && !route.error && route.provider !== 'claude') return { reason: 'no_claude_model', detail: `the reviewer role runs on ${route.provider}: an audit needs a Claude model for it (roles.reviewer)` }
    const { work, clone, docs, tmp } = await this.step(runId, 'clone', 'Clone the base branch', () => this.auditClone(runId, signal))
    const before = await readReports(clone)
    const res = await this.step(runId, 'audit', 'Audit the codebase', () => this.agent(runId, 'auditor', 'reviewer', {
      prompt: auditPrompt(docs), cwd: clone, addDirs: [work], signal, env: { TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp }, // the skill's snapshot goes with the folder
    }))
    if (!res.ok && (res.quota || isUsageLimit(res.error))) return { paused: res }
    if (!res.ok) return { reason: res.mismatch ? 'model_mismatch' : 'audit_failed', detail: res.error }
    const written = [...await readReports(clone)].filter(([name, text]) => before.get(name) !== text)
    if (!written.length) return { reason: 'no_report', detail: `the audit wrote no new report in docs/review/. It said: ${String(res.text ?? '').slice(-300)}` }
    for (const [name, text] of written.reverse()) {
      const found = parseReport(text)
      if (!found) continue
      const dir = join(resolve(ardhanHome()), 'audits')
      mkdirSync(dir, { recursive: true })
      const report = join(dir, `${runId}.md`)
      atomicWrite(report, text)
      this.d.store.update(runId, (x) => { x.audit.report = report }) // the views name it even when the run does not end done
      return { report, ...found }
    }
    return { reason: 'bad_report', detail: `the report docs/review/${written[0][0]} has no verdict or no severity counts` }
  }

  /**
   * `<work>/repo`: a new repository holding the remote tip of the base branch, fetched from the user's repo, so no remote and
   * no untracked file is ever in it. `<work>/docs`: the run's documents in their order. A failed fetch throws: never an old commit.
   */
  async auditClone(runId, signal) {
    const run = this.d.store.get(runId)
    const config = projectConfig(run.repo)
    if (config.error) throw new Error(`project settings: ${config.error}`)
    const must = async (cwd, args, what) => {
      if (signal.aborted) throw new Error('stopped by you')
      // no LFS smudge: the clone has no remote and no LFS objects to smudge from
      const r = await git(this.d.run, cwd, args, { timeoutMs: 120_000, signal, env: { ...NO_GIT_SELECTORS, GIT_LFS_SKIP_SMUDGE: '1' } })
      if (r.code !== 0) throw new Error(`${what} failed: ${r.stderr.trim().slice(-300)}`)
      return r.stdout.trim()
    }
    const base = config.base?.replace(/^origin\/(?=.)/, '')
      || /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(await must(run.repo, ['ls-remote', '--symref', 'origin', 'HEAD'], 'reading the default branch of origin'))?.[1]
    if (!base) throw new Error('origin names no default branch: set "base" in the project settings')
    checkBranchName(base, 'the project config')
    const tracking = `refs/remotes/origin/${base}`
    await must(run.repo, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:${tracking}`], `git fetch origin ${base}`)
    const sha = await must(run.repo, ['rev-parse', '--verify', `${tracking}^{commit}`], `reading ${tracking}`)
    const left = this.auditCleanup(runId) // an earlier attempt's folder is gone before its record is replaced
    if (left.error) throw new Error(left.error)
    const root = join(resolve(ardhanHome()), 'worktrees') // under worktrees/: the stop hook leaves it alone
    mkdirSync(root, { recursive: true })
    // a new directory every time, never one that exists (a repo's worktree folder may carry any name); recorded before
    // anything goes in, so `stop` and `clean` find it
    const work = mkdtempSync(join(root, `audit-${runId}-`))
    this.d.store.update(runId, (x) => { x.audit.work = work; x.audit.workId = dirId(work); x.base = base })
    const [clone, docDir, tmp] = ['repo', 'docs', 'tmp'].map((d) => join(work, d))
    for (const dir of [clone, docDir, tmp]) mkdirSync(dir)
    await must(clone, ['init', '-q'], 'git init')
    // checkout writes into the worktree git resolves, not into cwd (a template's `core.worktree` can move it)
    const own = [join(clone, '.git'), clone].map((p) => realpathSync(p)).join('\n')
    const found = await must(clone, ['rev-parse', '--absolute-git-dir', '--show-toplevel'], 'reading the work clone')
    if (found.split('\n').map((p) => realpathSync(p)).join('\n') !== own) throw new Error(`the work clone ${clone} is not its own repository (git resolves it to ${found.replace('\n', ', worktree ')}): nothing was checked out`)
    await must(clone, ['fetch', '-q', '--no-tags', '--update-shallow', run.repo, tracking], 'copying the base branch into the work clone')
    await must(clone, ['checkout', '-q', '-B', base, sha], 'git checkout')
    const docs = (run.audit.docs ?? []).map((path, i) => {
      const copy = join(docDir, `${String(i + 1).padStart(2, '0')}-${basename(path)}`)
      copyFileSync(path, copy)
      return copy
    })
    return { work, clone, docs, tmp }
  }

  /**
   * Remove the work folder of an audit run; never throws. Only the directory this run made (its recorded device and inode) is
   * removed. → { removed }, with `error` when something is still at that path.
   */
  auditCleanup(runId) {
    const { work, workId } = this.d.store.get(runId)?.audit ?? {}
    if (!work) return { removed: false }
    let error
    try {
      if (dirId(work) === workId) {
        rmSync(work, { recursive: true, force: true, maxRetries: 3 })
        return { removed: true }
      }
      error = `${work} is not the folder this audit made: left as it is`
    } catch (e) {
      if (e.code === 'ENOENT' && !existsSync(work)) return { removed: false }
      error = `could not remove the audit folder ${work}: ${String(e?.message ?? e).slice(0, 200)}`
    }
    this.log({ id: runId }, error)
    return { removed: false, error }
  }

  /** `auditCleanup` for every audit no executor works on: what a crash left. The reports stay. → { id, error? } per folder. */
  cleanAudits({ repo } = {}) {
    const found = []
    for (const r of this.d.store.list(Infinity)) {
      if (r.kind !== 'audit' || (repo && r.repo !== repo) || !r.audit?.work) continue
      // the executor's lock, then a fresh read (as settleWaitingRuns): a resume since the list was read keeps its clone
      let lock
      try { lock = takeLock(r.id) } catch { continue }
      try {
        const x = this.d.store.get(r.id)
        if (this.active.has(r.id) || (alive(x.executor?.pid) && !x.executor.endedAt)) continue
        const { removed, error } = this.auditCleanup(r.id)
        if (removed || error) found.push({ id: r.id, error })
      } finally { releaseLock(lock) }
    }
    return found
  }

  // ---------------------------------------------------------------- resolve the merge conflicts of an MR (the user's own)
  /**
   * The files that conflict when the target branch of `mr` is merged into its head → { head, tip, tree, files } ([] when it
   * merges cleanly; `tree` is git's merge result, conflict markers included). Fetches both commits into `repo`; no checkout changes.
   */
  async conflictsOf(repo, forge, mr, signal) {
    const { head, tip } = await this.reviewCommits(repo, forge, mr, signal)
    if (!tip) throw new Error(`the target branch ${mr.targetBranch} of MR !${mr.iid} could not be fetched`)
    const r = await git(this.d.run, repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', head, tip], { signal })
    if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-tree failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`)
    const [tree, ...rest] = r.stdout.split('\n').map((l) => l.trim())
    return { head, tip, tree, files: r.code === 1 ? [...new Set(rest.filter(Boolean))] : [] }
  }

  /**
   * `ardhan resolve`: a run of kind 'resolve' for one open MR of the user. Merges the target branch into the MR head in a
   * detached worktree, lets the implementer resolve the conflicts (it may not commit), refuses a result with conflict markers
   * left, commits the merge and runs the project's fast checks. A check that fails after the merge but on neither side before it
   * stops the run in stage `ready` (nothing pushed; `ardhan resolve-push` after the user's yes). Otherwise the merge is pushed to
   * the MR branch at once (the user's own `/ardhan resolve` is the go) and the run ends `done`. The worktree is removed at the end,
   * except while the run waits in `ready`.
   */
  async resolve(runId, parent) {
    const controller = new AbortController()
    this.active.set(runId, controller)
    const { signal } = controller
    try {
      this.d.store.update(runId, (x) => { x.execStartedAt ??= Date.now() })
      this.stage(runId, 'implement')
      await this.cleanReviews() // what a crashed review or resolve left behind
      const run = this.d.store.get(runId)
      const remote = await this.remoteOf(run) // the real push url, read before an agent runs
      const forge = run.resolveOf.forge ?? remote?.forge
      if (!forge) throw new Error('origin is not on a known code host (GitLab, GitHub); a self-hosted GitLab needs "forge": "gitlab" in the project settings')
      const iid = run.resolveOf.iid
      const mr = await this.step(runId, 'read', 'Read the MR', async () => {
        const m = await readMr(this.d.run, forge, { cwd: run.repo, iid })
        if (!m.ok) throw new Error(`could not read MR !${iid}: ${m.error}`)
        if (m.state !== 'opened') throw new Error(`MR !${iid} is ${m.state}: only an open MR is resolved`)
        if (m.fork) throw new Error(`MR !${iid} comes from a fork: its branch is not on origin, so Ardhan cannot push to it`)
        if (!SHA_RE.test(m.headSha ?? '')) throw new Error(`MR !${iid} has no usable head commit (${JSON.stringify(m.headSha)})`)
        if (![m.sourceBranch, m.targetBranch].every(safeRef)) throw new Error(`MR !${iid} has a branch name Ardhan does not pass to git: ${JSON.stringify([m.sourceBranch, m.targetBranch])}`)
        return m
      })
      this.d.store.update(runId, (x) => { x.mr = { url: mr.webUrl, forge, iid }; x.goal = `Resolve the conflicts of !${iid}: ${mr.title}`.slice(0, 200) })
      const c = await this.step(runId, 'conflicts', `Find the conflicts with ${mr.targetBranch}`, () => this.conflictsOf(run.repo, forge, mr, signal))
      if (!c.files.length) {
        const done = this.stage(runId, 'done', { outcome: 'DONE', resolve: { sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch, files: [], nothing: true } })
        this.log(done, `no conflicts: ${mr.targetBranch} merges cleanly into ${mr.sourceBranch}; nothing to do`)
        return done
      }

      // the merge, in a detached worktree of the MR head (the user's checkout may have the branch checked out)
      const root = join(ardhanHome(), 'worktrees', basename(run.repo))
      mkdirSync(root, { recursive: true })
      const path = join(root, `resolve-${runId}`)
      this.d.store.update(runId, (x) => { (x.reviewWorktrees ??= []).push({ repo: run.repo, path }) }) // recorded first: a crash leaves it for cleanReviews
      const added = await git(this.d.run, run.repo, ['worktree', 'add', '--detach', path, c.head], { signal })
      if (added.code !== 0) throw new Error(`git worktree add failed: ${added.stderr.trim().slice(0, 300)}`)
      const gd = (await git(this.d.run, path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
      this.d.store.update(runId, (x) => { x.gitDir = gd || undefined })
      const g = (args, opts) => git(this.d.run, path, args, { signal, ...opts })
      const env = await this.identity(runId)
      await g(['merge', '--no-ff', '--no-commit', c.tip], { env }) // stops on the conflicts (exit 1)
      const files = [...new Set((await g(['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean))]
      if (!files.length) throw new Error('git merge did not stop on the conflicts git merge-tree reported')
      this.log(run, `merging ${mr.targetBranch} into ${mr.sourceBranch}: ${files.length} conflicted file(s): ${files.join(', ')}`)

      const res = await this.step(runId, 'resolve', 'Resolve the conflicts', () => this.agent(runId, 'implementer', 'implementer', { parent, cwd: path, prompt: resolvePrompt({ mr, files, target: mr.targetBranch, skills: this.skillsFor(run, 'resolver') }), signal }))
      if (!res.ok) throw new Error(`the resolver failed: ${res.error ?? 'no answer'}`)
      const said = String(res.text ?? '').trim()
      if (/^BLOCKED:/i.test(said)) return this.stop(runId, 'needs_info', said.replace(/^BLOCKED:\s*/i, ''))
      const guard = await this.step(runId, 'guard', 'No conflict marker left', async () => {
        if ((await head(this.d.run, path)) !== c.head) return { ok: false, error: 'the resolver moved HEAD (it may not commit or reset)' }
        if ((await g(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code !== 0) return { ok: false, error: 'the merge is no longer in progress (the resolver aborted it)' }
        await g(['add', '-A'])
        const left = leftoverMarkers(Object.fromEntries(files.filter((f) => existsSync(join(path, f))).map((f) => [f, readFileSync(join(path, f), 'utf8')])))
        return left.length ? { ok: false, error: `conflict markers are left in ${left.join(', ')}` } : { ok: true }
      })
      if (!guard.ok) throw new Error(guard.error)
      await this.prepareDeps(runId, { path }, { signal }) // a commit hook or the checks may need them
      const msg = `Merge branch '${mr.targetBranch}' into ${mr.sourceBranch}\n\nConflicts resolved by Ardhan run ${runId}:\n${files.map((f) => `- ${f}`).join('\n')}`
      const commit = await g(['commit', '-q', '--no-gpg-sign', '-m', msg], { env })
      if (commit.code !== 0) throw new Error(`the merge commit failed: ${(commit.stderr || commit.stdout).trim().slice(-300)}`)
      const merged = await head(this.d.run, path)
      const extra = (await g(['diff', '--name-only', c.tree, 'HEAD'])).stdout.split('\n').filter((f) => f && !files.includes(f))
      const diff = (await g(['show', '--remerge-diff', '--format=', 'HEAD'])).stdout
      this.d.store.update(runId, (x) => { x.resolve = { sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch, files, extra, mrHead: c.head, mergeHead: merged, worktree: path, summary: clip(said, 2000), diff: clip(diff, 12_000) } })
      this.log(run, `merge committed at ${merged.slice(0, 10)}${extra.length ? `; the resolver also changed ${extra.join(', ')}` : ''}`)

      // the checks; a failure counts only when it is new against both sides of the merge
      this.stage(runId, 'checks')
      const checks = detectChecks(path, projectConfig(run.repo)).checks.filter((ch) => ch.stage !== 'full')
      let failing = []
      if (!checks.length) this.log(run, 'no checks found for this project: the merge goes up without checks')
      else {
        const changed = (await g(['diff', '--name-only', c.head, 'HEAD'])).stdout.split('\n').filter(Boolean)
        // every check runs to its own result (no stopOnConfigError); package folders get the one real install a run's checks get
        const results = await this.step(runId, 'checks', 'Checks on the merge', () => this.checksOnRealDeps(runId, { path }, checks, { files: changed, signal, stopOnConfigError: false, foldersOnly: true }, () => this.stage(runId, 'checks'), () => signal.throwIfAborted()))
        this.d.store.update(runId, (x) => { for (const r of results) x.checks[r.name] = { status: r.status, ms: r.ms } })
        const bad = results.filter((r) => r.status === 'FAIL' || r.status === 'ERROR')
        if (bad.length) {
          const opts = { signal, cacheDir: join(ardhanHome(), 'baseline'), onNote: (t) => this.log({ id: runId }, t) }
          const [onTarget, onMr] = await this.step(runId, 'baseline', 'The same checks before the merge', async () => [await baseFailuresAt(this.d.run, run.repo, c.tip, checks, opts), await baseFailuresAt(this.d.run, run.repo, c.head, checks, opts)])
          failing = bad.filter((r) => checkItems([r], onTarget).items.length && checkItems([r], onMr).items.length).map((r) => ({ name: r.name, status: r.status, failures: r.failures ?? [] }))
          const old = bad.filter((r) => !failing.some((f) => f.name === r.name)).map((r) => r.name)
          if (old.length) this.log(run, `already failing before the merge (ignored): ${old.join(', ')}`)
          const skipped = preexistingHint(bad, bad.map((r) => r.name), run.repo, this.installHintOf(runId, path))
          if (skipped) this.log(run, `check ${skipped}`)
        }
      }
      if (failing.length) {
        this.d.store.update(runId, (x) => { x.resolve.failing = failing })
        const waiting = this.stage(runId, 'ready', { ready: { head: merged, at: Date.now() }, outcome: 'READY' })
        this.log(waiting, `RESOLVED, NOT PUSHED: ${failing.map((f) => f.name).join(', ')} fail after the merge — ardhan resolve-preview ${runId}`)
        this.notify(waiting, endMessage(waiting))
        return this.d.store.get(runId)
      }
      return await this.resolvePush(runId)
    } catch (error) {
      if (signal.aborted) return this.stop(runId, 'cancelled', 'stopped by you')
      return this.stop(runId, 'error', String(error?.message ?? error))
    } finally {
      if (this.d.store.get(runId)?.stage !== 'ready') await this.reviewCleanup(runId)
      this.active.delete(runId)
    }
  }

  /**
   * Push a resolve run's merge commit to the MR branch, only when that branch is still at the head the merge was made on
   * (`--force-with-lease` with that sha: a branch that moved, or one that is not on origin, refuses the push). `head`: the merge
   * commit the user saw (resolve-preview); checked when given. → the run, stage `done`; throws when nothing was pushed.
   */
  async resolvePush(runId, { head: want, quote } = {}) {
    const run = this.d.store.get(runId)
    if (run?.kind !== 'resolve') throw new Error(`run ${runId} is not a resolve run`)
    const r = run.resolve
    if (!r?.worktree || !existsSync(r.worktree)) throw new Error(`the merge of run ${runId} is gone (its worktree was removed): run ardhan resolve again`)
    const now = await head(this.d.run, r.worktree)
    if (now !== r.mergeHead || (want && !r.mergeHead.startsWith(want))) throw new Error('the merge changed after it was checked: run ardhan resolve again')
    const remote = await this.remoteOf(run)
    if (!remote) throw new Error('no git remote "origin": nothing to push to')
    const b = r.sourceBranch
    if (!safeRef(b)) throw new Error(`bad branch name ${JSON.stringify(b)}`)
    const unsafe = await pushBlocker(this.d.run, r.worktree, [r.mrHead], run.repo)
    if (unsafe) throw new Error(`nothing was pushed to ${b}: ${unsafe}`)
    const push = await git(this.d.run, r.worktree, ['-c', `remote.origin.pushurl=${remote.push}`, 'push', `--force-with-lease=refs/heads/${b}:${r.mrHead}`, 'origin', `HEAD:refs/heads/${b}`], { timeoutMs: 180_000 })
    if (push.code !== 0) throw new Error(`git push failed, nothing was pushed (${b} may have moved since the merge: run ardhan resolve again): ${push.stderr.trim().slice(-300)}`)
    const done = this.stage(runId, 'done', { outcome: 'DONE', resolve: { ...r, pushed: { head: now, at: Date.now(), ...(quote && { quote }) } } })
    this.log(done, `pushed the merge to ${b}: ${run.mr?.url ?? b}`)
    this.notify(done, endMessage(done))
    await this.reviewCleanup(runId)
    return this.d.store.get(runId)
  }
}
