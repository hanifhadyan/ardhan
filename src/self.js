// Self-improvement: Ardhan fixes its own code. The retro (engine.retro) files lessons about Ardhan itself under SELF
// (lessons.js). When one of them has come back in SELF_HITS different runs, `ardhan self-fix` (started by the executor
// that just finished, never by a chat agent) plans a run on Ardhan's own repository, approves it itself, runs the usual
// implement → checks → review → repair loop, and when it is READY lands it on the default branch with a fast-forward push.
// Off unless the user opts in with `"selfImprove": true` in config.json, because no human approves a fix. What keeps it safe:
//   - LOCKED files (the approval guards, this file, the test script) cannot be changed by a self-fix; tests cannot be
//     removed, skipped or reduced (guardDiff). A diff that breaks a rule is not landed.
//   - Its origin may be public: nothing leaves before it lands (engine.publish skips a self-fix), the issue is redacted before an
//     agent reads it, and every outgoing commit is searched for private names and credentials (private.js). No list of names, no self-fix.
//   - Only a fast-forward of the default branch, never a force push; one self-fix at a time; at most MAX_LANDS_PER_DAY.
//   - A self-fix run files no Ardhan lessons, so it never feeds itself. An issue that failed MAX_ATTEMPTS times is dropped.
//   - `ardhan self revert ID` undoes a landed fix with revert commits.
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { git, gitIdentity } from './proc.js'
import { pushBlocker } from './security-checks.js'
import { loadLessons, updateLesson, SELF } from './lessons.js'
import { privateBlocker, privatePattern, redactPrivate } from './private.js'

/** The checkout this code runs from: Ardhan's own repository. */
export const SELF_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SELF_HITS = 2
export const MAX_ATTEMPTS = 2
export const MAX_LANDS_PER_DAY = 3
const DAY = 24 * 3600_000
/** Paths a self-fix may never change: the human approval guards, the self-fix rules, what keeps private data in, and what runs the tests. */
export const LOCKED = ['src/approval.js', 'src/hook.js', 'src/self.js', 'src/private.js', 'src/security-checks.js', 'test/approval.test.mjs', 'test/hook.test.mjs', 'test/self.test.mjs', 'test/security-checks.test.mjs', 'test/publishable.test.mjs', 'package.json']
const TEST_FILE = /^test\/.*\.test\.mjs$/
const TEST_CALL = /^\s*(?:test|it)\s*\(/
const SKIPPED = /\b(?:test|it|describe)\.(?:skip|only|todo)\s*\(|[{,]\s*(?:skip|todo|only)\s*:\s*(?!false\b)/

/** Pure: the open issue to fix next, or null. `lessons`: loadLessons(SELF). Over the daily cap, none. */
export function nextIssue(lessons, now = Date.now()) {
  if (lessons.filter((l) => l.fix?.landedAt > now - DAY).length >= MAX_LANDS_PER_DAY) return null
  return lessons
    .filter((l) => (l.hits || 1) >= SELF_HITS && !l.fix?.landedAt && !l.fix?.gaveUp && (l.fix?.attempts ?? 0) < MAX_ATTEMPTS)
    .sort((a, b) => b.hits - a.hits || a.at - b.at)[0] ?? null
}

/**
 * The goal of a self-fix run: the issue (untrusted: a model wrote it from run facts), redacted by `pattern` (privatePattern), and the rules it
 * must keep. It names no run: a run id holds the name of its project or ticket.
 */
export function selfGoal(issue, pattern) {
  return `Fix this problem in Ardhan itself (this repository is Ardhan's own code). It came back in ${issue.hits} runs:

${redactPrivate(issue.text, pattern)}

Rules for this change:
- Find the root cause in Ardhan's code and fix it there, with a regression test in test/.
- Do not change these files: ${LOCKED.join(', ')}. A change to any of them is refused and never lands.
- This repository can be public. Never write the name of a project, client, person or host, a run id, a home path or a credential in code, tests, docs or commit messages; use placeholders (my-app, PROJ-12, ~). A commit that holds one never lands, also when a later commit removes it.
- Do not remove, skip or weaken any test. The full suite (npm run test) must pass.
- If the problem is not in Ardhan's code (for example it is the user's repository or a model's quirk), change nothing and say BLOCKED: with the reason.`
}

/** Can this diff land? { ok, reasons }. Changed files against LOCKED, deleted test files, fewer tests, skipped tests. */
export async function guardDiff(run, repo, base, head) {
  const reasons = []
  const names = (await git(run, repo, ['diff', '--name-status', '--no-renames', base, head])).stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t'))
  for (const [status, path] of names) {
    if (LOCKED.includes(path)) reasons.push(`changes the locked file ${path}`)
    if (status === 'D' && TEST_FILE.test(path)) reasons.push(`deletes the test file ${path}`)
  }
  const count = async (rev) => {
    const files = (await git(run, repo, ['ls-tree', '-r', '--name-only', rev, 'test'])).stdout.split('\n').filter((f) => TEST_FILE.test(f))
    let n = 0
    for (const f of files) n += (await git(run, repo, ['show', `${rev}:${f}`])).stdout.split('\n').filter((l) => TEST_CALL.test(l)).length
    return n
  }
  const [before, after] = [await count(base), await count(head)]
  if (after < before) reasons.push(`has fewer tests (${before} → ${after})`)
  const diff = (await git(run, repo, ['diff', '--no-renames', '-U0', base, head, '--', 'test'])).stdout
  if (diff.split('\n').some((l) => l.startsWith('+') && !l.startsWith('+++') && SKIPPED.test(l))) reasons.push('skips or focuses a test (.skip, .only, .todo, skip:)')
  return { ok: !reasons.length, reasons }
}

/**
 * Land a READY self-fix: guard the diff, fast-forward the default branch on origin to the verified head, then
 * fast-forward the local checkout when it is on that branch and clean. → { landed, reason? }. Never forces anything.
 * `h`: { run, store, engine }.
 */
export async function landFix(h, runId) {
  const r = h.store.get(runId)
  const wt = r.worktree
  const fail = (reason, count = true) => {
    updateLesson(SELF, r.self.issue, (l) => { l.fix = { ...l.fix, runId, failed: reason, at: Date.now(), attempts: (l.fix?.attempts ?? 0) + (count ? 1 : 0) } })
    h.engine.log(r, `self-fix not landed: ${reason}`)
    return { landed: false, reason }
  }
  if (r.stage !== 'ready') return fail(`the run ended ${r.outcome ?? r.stage}${r.blocked ? ` (${r.blocked.reason})` : ''}`)
  const headNow = (await git(h.run, wt.path, ['rev-parse', 'HEAD'])).stdout.trim()
  if (headNow !== r.ready.head) return fail('commits were added after the run was verified')
  const guard = await guardDiff(h.run, wt.path, wt.baseCommit, headNow)
  if (!guard.ok) return fail(`the change ${guard.reasons.join('; ')}`)
  const branch = await h.engine.baseBranch(r)
  const fetched = await git(h.run, r.repo, ['fetch', '--quiet', 'origin', branch], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: '0' } })
  if (fetched.code !== 0) return fail(`fetching origin/${branch} failed: ${fetched.stderr.trim().slice(-200)}`, false)
  const tip = (await git(h.run, r.repo, ['rev-parse', `origin/${branch}`])).stdout.trim()
  if ((await git(h.run, wt.path, ['merge-base', '--is-ancestor', tip, headNow])).code !== 0) return fail(`origin/${branch} moved since the run started; the issue is tried again by a later run`, false)
  let pattern
  try { pattern = privatePattern(h.store.list(Infinity)) } catch (e) { return fail(e.message, false) }
  const unsafe = await pushBlocker(h.run, wt.path, [], r.repo) ?? await privateBlocker(h.run, wt.path, pattern)
  if (unsafe) return fail(unsafe)
  const pushed = await git(h.run, wt.path, ['push', '--quiet', 'origin', `${headNow}:refs/heads/${branch}`], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: '0' } })
  if (pushed.code !== 0) return fail(`pushing to ${branch} failed: ${pushed.stderr.trim().slice(-200)}`, false)
  const local = await updateCheckout(h, r.repo, branch)
  const fix = { runId, base: wt.baseCommit, head: headNow, branch, landedAt: Date.now(), attempts: 0 }
  updateLesson(SELF, r.self.issue, (l) => { l.fix = fix })
  h.store.update(runId, (x) => { x.stage = 'done'; x.stageAt = Date.now(); x.ship = { approvedHead: headNow, quote: 'self-improve (automatic)', prUrl: x.mr?.url ?? null, at: Date.now() } })
  const done = h.store.get(runId)
  h.engine.log(done, `self-fix landed on ${branch} at ${headNow.slice(0, 10)}; ${local}`)
  h.engine.notify(done, `Ardhan fixed itself: ${r.spec?.title ?? r.goal.split('\n')[0]}\nLanded on ${branch} at ${headNow.slice(0, 10)} (${local}).\nUndo: ardhan self revert ${r.self.issue}`)
  await h.engine.removeWorktree(runId).catch(() => {})
  return { landed: true, head: headNow }
}

/** Fast-forward the local checkout to origin/<branch> when it is on that branch with a clean tree; → what happened. */
async function updateCheckout(h, repo, branch) {
  const on = (await git(h.run, repo, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim()
  if (on !== branch) return `the local checkout is on ${on || 'a detached HEAD'}, not updated`
  if ((await git(h.run, repo, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()) return 'the local checkout has uncommitted changes, not updated'
  await git(h.run, repo, ['fetch', '--quiet', 'origin', branch], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: '0' } })
  const ff = await git(h.run, repo, ['merge', '--ff-only', '--quiet', `origin/${branch}`])
  return ff.code === 0 ? 'the local checkout is updated' : `the local checkout could not fast-forward: ${ff.stderr.trim().slice(-120)}`
}

/** Undo a landed fix of issue `id`: revert commits on top of origin/<branch>, pushed as a fast-forward. → text for the user. */
export async function revertFix(h, id, { repo = SELF_REPO } = {}) {
  const issue = loadLessons(SELF).find((l) => l.id === id)
  if (!issue?.fix?.landedAt) throw new Error(`no landed self-fix for ${id} (ardhan self lists them)`)
  if (issue.fix.revertedAt) throw new Error(`the fix for ${id} was already reverted`)
  const { base, head, branch } = issue.fix
  const env = { GIT_TERMINAL_PROMPT: '0' }
  const ok = (r, what) => { if (r.code !== 0) throw new Error(`${what} failed: ${r.stderr.trim().slice(-300)}`); return r }
  ok(await git(h.run, repo, ['fetch', '--quiet', 'origin', branch], { timeoutMs: 120_000, env }), `fetching origin/${branch}`)
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-revert-'))
  try {
    ok(await git(h.run, repo, ['worktree', 'add', '--quiet', '--detach', dir, `origin/${branch}`]), 'making a worktree')
    ok(await git(h.run, dir, ['revert', '--no-edit', `${base}..${head}`], { env: await gitIdentity(h.run, repo) }), `reverting ${base.slice(0, 10)}..${head.slice(0, 10)}`)
    const tip = ok(await git(h.run, dir, ['rev-parse', 'HEAD']), 'reading the revert').stdout.trim()
    const unsafe = await pushBlocker(h.run, dir, [], repo)
    if (unsafe) throw new Error(unsafe)
    ok(await git(h.run, dir, ['push', '--quiet', 'origin', `${tip}:refs/heads/${branch}`], { timeoutMs: 120_000, env }), `pushing to ${branch}`)
    updateLesson(SELF, id, (l) => { l.fix = { ...l.fix, revertedAt: Date.now(), gaveUp: true } })
    return `Reverted the self-fix for ${id} on ${branch} (${tip.slice(0, 10)}); ${await updateCheckout(h, repo, branch)}. Ardhan will not try this issue again.`
  } finally {
    await git(h.run, repo, ['worktree', 'remove', '--force', dir]).catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
}

/** One line per Ardhan issue for `ardhan self`. */
export function selfView(lessons, now = Date.now()) {
  if (!lessons.length) return 'Ardhan has no lessons about itself yet.'
  const state = (l) => l.fix?.revertedAt ? 'reverted' : l.fix?.landedAt ? `fixed ${l.fix.head.slice(0, 10)}` : l.fix?.gaveUp || (l.fix?.attempts ?? 0) >= MAX_ATTEMPTS ? 'gave up' : l.fix?.failed ? `retry (${l.fix.failed.slice(0, 60)})` : (l.hits || 1) >= SELF_HITS ? 'next to fix' : `waits for ${SELF_HITS - (l.hits || 1)} more run(s)`
  return lessons.map((l) => `${l.id}  ${String(l.hits || 1).padStart(2)}  ${state(l).padEnd(22)}  ${l.text}`).join('\n') + `\n(${nextIssue(lessons, now) ? 'a self-fix starts after the next run' : 'nothing to fix now'})`
}
