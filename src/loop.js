// The automatic loop: when an agent turn is about to end, decide whether its change needs checks, run them, and
// either let the turn close or steer the failures back so the same agent repairs them. Pure decisions live in
// decide(); the plugin (index.js) does the I/O.
import { levelOf, detectChecks, projectConfig, hasTests, jsWorkspace, installCommand, installEnv, homeInstallScripts, skippedScriptHint, namesFolder, tail } from './checks.js'
import { runChecks, checkItems, baseRecord, isHarnessFailure, ranNoTest } from './runner.js'
import { changedSince, fingerprint, baseline as takeBaseline, linkedPart, depFolders, linkFolderDeps, unlinkDepLinks, installBlocker, ownFolder } from './repo.js'
import { git, commandArgv } from './proc.js'
import { mkdirSync, mkdtempSync, existsSync, readFileSync, copyFileSync, symlinkSync, lstatSync, realpathSync } from 'node:fs'
import { join, dirname, isAbsolute, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { atomicWrite } from './store.js'
import { redact } from './proof-report.js'
import { removeTree } from './temp.js'

// What a dependency folder was installed from: when these files are the same in two trees, one tree's node_modules or venv serves the other.
const DEP_INPUTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'requirements.txt', 'requirements-dev.txt', 'pyproject.toml', 'poetry.lock', 'Pipfile.lock', 'uv.lock', 'setup.py', 'setup.cfg']
const sameDeps = (a, b) => DEP_INPUTS.every((f) => {
  const read = (d) => { try { return readFileSync(join(d, f)) } catch { return null } }
  const [x, y] = [read(a), read(b)]
  return x === null || y === null ? x === y : x.equals(y)
})

/**
 * Run `work(dir)` in a temporary detached worktree of `commit`, so the user's tree is untouched. A JS workspace gets a real lockfile
 * install there (its packages need their own node_modules); any other repo links its node_modules/.venv. With `exactDeps` a link is made
 * only when the dependency inputs (package.json, lockfiles, …) are the same as in `repo`: a JS base whose differ is installed from its
 * own lockfile, a Python one cannot be, so it is an error. Without a root package.json, the package folders the configured checks name
 * are linked or installed by the run worktree's rule (repo.js); `work(dir, failed)` gets those that got nothing ([{folder, error,
 * reason, hint}]) and answers `{ value }` or `{ error }`. Returns that, or `{ error }` (and
 * `reason`: the same in words that hold no command output, safe to store and publish) when the checkout could not be made or was
 * disturbed while `work` ran (another process or a cleanup may have removed or moved the folder: then the result is not about `commit`).
 * The checkout is in a folder of its own in the temp folder, always removed; what a killed process leaves there is pruned (temp.js).
 */
async function withCheckout(run, repo, commit, { key, timeoutMs, signal, exactDeps = false, onNote = () => {} }, work) {
  let box
  try { box = mkdtempSync(join(tmpdir(), 'ardhan-base-')) } catch (e) {
    const reason = `no folder for the base checkout (${e.code ?? 'error'})`
    return { error: reason, reason }
  }
  const wt = join(box, `wt-${key}-${process.pid}-${randomBytes(4).toString('hex')}`)
  let linked = false
  try {
    const add = await git(run, repo, ['worktree', 'add', '--detach', '--force', wt, commit])
    if (add.code !== 0) return { error: `git worktree add failed: ${tail(add.stderr, 5)}`, reason: 'git worktree add failed' }
    const mismatch = exactDeps && !sameDeps(repo, wt)
    const workspace = jsWorkspace(wt)
    // exactDeps: a JS base whose dependencies are not the checkout's installs its own
    const install = workspace || (mismatch && existsSync(join(repo, 'node_modules')) && existsSync(join(wt, 'package.json')))
    const installIn = async (dir, folder = '') => {
      const argv = installCommand(dir, { repo })
      const inst = await run(argv, { cwd: dir, timeoutMs, signal, scrub: true, env: installEnv(repo) })
      if (inst.code === 0) return null
      const hint = homeInstallScripts(repo) ? '' : skippedScriptHint(`${inst.stdout}\n${inst.stderr}`, repo)
      const reason = `${folder && `${folder}: `}\`${argv.join(' ')}\` failed (exit ${inst.code})`
      return { error: `${reason}: ${tail(inst.stderr, 10)}${hint && `\n${hint}`}`, reason, hint }
    }
    if (install) {
      const failed = await installIn(wt)
      if (failed) return failed
    }
    for (const dep of install ? ['.venv', 'venv'] : ['node_modules', '.venv', 'venv']) {
      if (existsSync(join(repo, dep)) && !existsSync(join(wt, dep))) {
        if (mismatch && dep !== 'node_modules') return { error: `the base's dependency files differ from the checkout's: its ${dep} cannot be reused`, reason: `the base's dependency files differ from the checkout's: its ${dep} cannot be reused` }
        try { symlinkSync(join(repo, dep), join(wt, dep), 'junction') } catch { /* no link: the work may error */ }
      }
    }
    // not part of the root's install and links above: here a failed folder costs only the checks that name it
    const failed = []
    if (!existsSync(join(wt, 'package.json'))) {
      const { folders, error } = await depFolders(run, wt, detectChecks(wt, projectConfig(repo)).checks)
      if (error) return { error, reason: 'the package folders of the base could not be listed' }
      for (const folder of folders) {
        const dir = join(wt, folder)
        if (ownFolder(wt, folder)) { // asked again: an earlier folder's install may have replaced this one
          if (existsSync(join(dir, 'node_modules'))) continue
          linked = true
          if (await linkFolderDeps(run, repo, wt, folder)) continue
        }
        const why = installBlocker(wt, folder)
        const bad = why ? { error: `${folder}: not installed, ${why}`, reason: `${folder}: not installed, ${why}` } : await installIn(dir, folder)
        if (bad) failed.push({ folder, ...bad })
      }
    }
    const out = await work(wt, failed)
    if (out.error) return out
    if (!existsSync(wt) || (await git(run, wt, ['rev-parse', 'HEAD'])).stdout.trim() !== commit) return { error: 'the baseline tree was disturbed while the checks ran' }
    return out
  } finally {
    // git follows a junction on Windows: the links go first, and nothing is removed while one may be left.
    // A removal that rejects must neither keep the folder nor replace the error of the work
    const left = []
    if (unlinkDepLinks(wt, { repo, ...(linked && { all: true }), onFail: (path, why) => left.push(`${path} (${why})`) })) {
      await git(run, repo, ['worktree', 'remove', '--force', wt]).catch(() => {})
      // a dependency junction that git left is unlinked, never followed; a folder that stays does not change the result
      await removeTree(box).catch(() => {})
    } else onNote(`the base checkout is kept: ${left[0]}`)
  }
}

// A base result made with install scripts off says nothing about one with them on: the cache keys tell the two apart.
const scriptsKey = (repo) => (homeInstallScripts(repo) ? '\0scripts' : '')

/**
 * Which checks already fail on `commit`, per test (cached on disk per repo+commit+checks). Runs the checks in a
 * temporary detached worktree of that commit (withCheckout).
 * Returns {} when it cannot tell (then every failure counts, which is the safe side) and says why through `onNote`.
 */
export async function baseFailuresAt(run, repo, commit, checks, { cacheDir, timeoutMs = 900_000, signal, onNote = () => {} } = {}) {
  const list = checks.filter((c) => c.stage !== 'full' && !c.files)
  if (!commit || !list.length) return {}
  const key = createHash('sha256').update(`v4\0${repo}\0${commit}\0${list.map((c) => c.command).join('\0')}${scriptsKey(repo)}`).digest('hex').slice(0, 24) // v4: package folders get dependencies
  const dir = cacheDir || join(tmpdir(), 'ardhan-baseline')
  const file = join(dir, `${key}.json`)
  if (existsSync(file)) { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { /* recompute */ } }
  let partial = false
  const out = await withCheckout(run, repo, commit, { key, timeoutMs, signal, onNote }, async (wt, failed) => {
    // a check that names a folder with no dependencies is not compared (its failures count); the others are
    const able = list.filter((c) => !failed.some((f) => namesFolder(c.command, f.folder)))
    partial = failed.length > 0
    if (partial && !able.length) return { error: failed[0].error }
    for (const f of failed) onNote(`baseline without ${f.folder}: ${f.error}`)
    const { results } = await runChecks(run, wt, able, { timeoutMs, signal })
    const broken = results.find((r) => r.status === 'ERROR')
    return broken ? { error: `check \`${broken.name}\` returned ERROR` } : { value: baseRecord(results) } // the base could not be checked: do not trust it
  })
  if (out.error) { onNote(`baseline could not run: ${out.error}`); return {} }
  if (partial) return out.value // not cached: the install may succeed next time
  mkdirSync(dir, { recursive: true })
  atomicWrite(file, JSON.stringify(out.value))
  return out.value
}

const sha10 = (s) => String(s).slice(0, 10)
/** One bounded line, with what looks like a credential taken out: the form of a reason that is stored, shown to a reviewer and published. */
const oneLine = (s) => redact(String(s).replace(/\s+/g, ' ').trim()).value.slice(0, 200)

/** HEAD and the tracked changes of a worktree: the same before and after a command means the command left the tested tree as it was. */
const treeState = async (run, cwd) => `${(await git(run, cwd, ['rev-parse', 'HEAD'])).stdout.trim()}\0${(await git(run, cwd, ['status', '--porcelain', '--untracked-files=no'])).stdout}`

/**
 * The regression gate of a bug fix: the spec's one test command must FAIL on `baseCommit` for a real reason and PASS on the head
 * worktree. On base it runs in a checkout (withCheckout) with only `files` copied in from the head commit; that result is cached in
 * `cacheDir` per repo + commit + command + the files' contents, so the same test on the same base runs there once. When the base
 * checkout is usable both sides run, so both codes are recorded; then one repair item is chosen (base first).
 * The files must be regular files committed at the head (their blobs are the ones copied and run). The base must stay as its commit
 * (no tracked file changes by setup or by the command, beyond the copied files); the head must not change while its test runs.
 * Returns `{ head, ok, baseCode?, headCode?, reason?, items }`:
 *   ok true: fails on base, passes on head.
 *   ok false: `items` is one repair item the agent can act on (fp `repro:base` or `repro:head`): passes on base, a harness failure
 *     on base (not a real RED), fails on head (or no test passed there), or a test file that is not committed at head.
 *   ok null: the base could not be checked or the head moved (`reason` says why, in one safe line; `onNote` too): no item, the agent
 *     cannot fix that.
 */
export async function regressionGate(run, repo, { worktree, baseCommit, files, command, cacheDir, timeoutMs = 900_000, signal, onNote = () => {} }) {
  const head = (await git(run, worktree, ['rev-parse', 'HEAD'])).stdout.trim()
  const [b10, h10] = [sha10(baseCommit), sha10(head)]
  const refuse = (fp, reason, advice, output, extra = {}) => ({ head, ...extra, ok: false, reason, items: [{ fp, text: `Regression test \`${command}\`: ${reason}. ${advice}${output ? `\n\`\`\`\n${tail(output, 20)}\n\`\`\`` : ''}` }] })
  // `hint` is the engine's own text: it goes after the cut, so the remedy is never lost
  const unchecked = (reason, extra = {}, hint = '') => { reason = `${oneLine(reason)}${hint && `; ${hint}`}`; onNote(`regression test not checked on base: ${reason}`); return { head, ...extra, ok: null, reason, items: [] } }
  const hash = createHash('sha256').update(`rg5\0${repo}\0${baseCommit}\0${command}${scriptsKey(repo)}`)
  const parts = {}
  for (const f of files) {
    parts[f] = f.split(/[\\/]/)
    if (isAbsolute(f) || parts[f].includes('..')) return unchecked(`the test file path ${JSON.stringify(f)} leaves the repo`)
    if (parts[f].some((p) => p.toLowerCase() === '.git')) return unchecked(`the test file path ${JSON.stringify(f)} is inside git metadata`)
    // a head file must be a regular file of the commit, as the worktree has it: what is copied to the base and run on head is that blob
    const tree = (await git(run, worktree, ['ls-tree', '-z', head, '--', f])).stdout.replace(/\0$/, '')
    const [meta, name] = tree.split('\t')
    const [mode, type, blob] = (meta ?? '').split(' ')
    const bad = (why) => refuse('repro:head', `the test file ${f} ${why} at head ${h10}`, 'Write it as a regular file and commit it (git add -f when it is ignored): the engine copies it to the base to see it fail there.')
    if (!tree || name !== f.replace(/^\.\//, '')) return bad('is not committed')
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) return bad('is not a regular file')
    if (linkedPart(worktree, parts[f])) return bad('is behind a link or is not a regular file')
    if ((await git(run, worktree, ['hash-object', '--', f])).stdout.trim() !== blob) return bad('differs from its committed content')
    hash.update(`\0${f}\0${blob}`)
  }
  const key = hash.digest('hex').slice(0, 24)
  const named = [...files, ...command.split(/\s+/)] // what the command or the spec calls a file: a failed test with such a name is a file that did not load
  const dir = cacheDir || join(tmpdir(), 'ardhan-baseline')
  const file = join(dir, `${key}.json`)
  // one command run: its own deadline (a runner that ignores the SIGTERM of a plain timeout is ended, with its process tree, by the abort)
  const exec = async (cwd) => {
    const deadline = AbortSignal.timeout(timeoutMs)
    // npm_config_loglevel: a run started as `npm run test --silent` hands its silence on to the command, and npm then prints no error at all (an empty failure reads as a RED)
    const r = await run(commandArgv(command), { cwd, env: { npm_config_loglevel: 'notice' }, timeoutMs: timeoutMs + 30_000, signal: signal ? AbortSignal.any([signal, deadline]) : deadline, scrub: true })
    if (signal?.aborted) return { stopped: true }
    const timedOut = deadline.aborted || r.timedOut
    return { code: timedOut ? 124 : r.code, output: `${r.stdout}\n${r.stderr}${timedOut ? `\ntimed out after ${timeoutMs} ms` : ''}`.trim().slice(-200_000) }
  }
  let base
  if (existsSync(file)) { try { base = JSON.parse(readFileSync(file, 'utf8')) } catch { /* recompute */ } }
  if (!base) {
    const out = await withCheckout(run, repo, baseCommit, { key, timeoutMs, signal, exactDeps: true, onNote }, async (wt, failed) => {
      if (failed.length) return failed[0]
      const state = async () => (await git(run, wt, ['status', '--porcelain', '--untracked-files=no'])).stdout
      if (await state()) return { error: 'setting up the base changed tracked files: it is no longer the base commit' }
      for (const f of files) {
        if (linkedPart(wt, parts[f])) return { error: `the base has a link or a non-file at ${linkedPart(wt, parts[f])}: the test file cannot be copied there safely` }
      }
      try {
        for (const f of files) { mkdirSync(dirname(join(wt, f)), { recursive: true }); copyFileSync(join(worktree, f), join(wt, f)) }
      } catch (e) { return { error: `could not copy the test files to the base checkout (${e?.code ?? 'error'})` } }
      const before = await state() // only the copied files differ from the commit now
      // the checkout path (long under a long TMPDIR) would push the module name out of the 200-char reason: show repo-relative paths
      const roots = [...new Set([wt, realpathSync(wt)])].map((p) => p + sep)
      const r = await exec(wt)
      if (r.stopped) return { error: 'stopped' }
      if ((await state()) !== before) return { error: 'the test command changed tracked files of the base: it is no longer the base commit' }
      return { value: { ...r, output: roots.reduce((o, p) => o.replaceAll(p, ''), r.output) } }
    })
    if (out.error) return unchecked(out.reason ?? out.error, {}, out.hint)
    base = out.value
    // only a real RED or a pass says something about the commit: a harness or tooling result (missing deps, timeout, exit 127) is run again next time
    if (base.code === 0 || !isHarnessFailure(base.output, base.code, named)) { mkdirSync(dir, { recursive: true }); atomicWrite(file, JSON.stringify(base)) }
  }
  const result = { head, baseCode: base.code }
  // the head side runs whatever the base said: both codes are recorded
  const state = await treeState(run, worktree)
  const h = await exec(worktree)
  if (h.stopped) return unchecked('stopped', result)
  if (await treeState(run, worktree) !== state) return unchecked(`the head changed while its test ran (it was ${h10})`, { ...result, headCode: h.code })
  result.headCode = h.code
  const none = h.code === 0 && ranNoTest(h.output)
  if (base.code === 0) return refuse('repro:base', `passes on base ${b10}: it does not reproduce the bug`, 'Make the test fail on the base for the bug itself (assert the right behaviour the bug breaks), and still pass with the fix.', base.output, result)
  const harness = isHarnessFailure(base.output, base.code, named)
  if (harness) return refuse('repro:base', `not reproduced on base ${b10}: ${oneLine(harness)}`, 'On the base the test runs with only the test files named in the spec copied in from head, so it must load there: import only code that exists on the base. It must fail by an assertion about the bug, not because it cannot load, compile or run.', base.output, result)
  if (h.code !== 0 || none) return refuse('repro:head', h.code !== 0 ? `fails on head ${h10}` : `ran no passing test on head ${h10} (${none})`, 'Fix the code so the test passes (do not weaken the test, do not skip it).', h.output, result)
  return { ...result, ok: true, items: [] }
}

export const LOOP_DEFAULTS = Object.freeze({ maxRounds: 3, bigDiffLines: 150, checkTimeoutMs: 900_000 })

/**
 * Per-session state (kept in memory by the plugin, keyed by session id):
 * { repo, base: {baseHead, fp, pre}, rounds, lastFp, lastResult: 'pass'|'fail'|'unverified'|null, lastItems }
 */

/**
 * Decide what a stop means before running anything.
 * A stop on the same tree that last FAILED is not "unchanged → let through"; the user is told.
 * @returns {{action: 'skip'|'check'|'repeat-fail', reason: string}}
 */
export function decideStop(state, fp) {
  if (!state?.base) return { action: 'skip', reason: 'first seen: recording a starting point' }
  if (fp === state.base.fp) return { action: 'skip', reason: 'nothing changed during this prompt' }
  if (fp === state.lastFp) {
    if (state.lastResult === 'fail') return { action: 'repeat-fail', reason: 'stopped again with the same failing code' }
    return { action: 'skip', reason: 'unchanged since the last check' }
  }
  return { action: 'check', reason: 'code changed' }
}

/** The message steered back to the agent for a repair round. */
export function repairMessage(items, round, maxRounds, level) {
  const body = items.map((it, i) => `${i + 1}. ${it.text}`).join('\n')
  return `[ardhan] I checked this change (level ${level}) and found problems — repair round ${round} of ${maxRounds}. `
    + `Fix them, then finish again:\n${body}\n\n`
    + 'Do not skip, weaken or delete tests to make a check pass. If a failure is truly not caused by this change '
    + '(it also fails without it), say so plainly in your reply instead of changing code for it.'
}

/**
 * Evaluate one stop. Returns the outcome; the caller steers when outcome.steer is set.
 * @param {object} p
 * @param {Function} p.run command runner
 * @param {string} p.repo
 * @param {object} p.state session loop state (mutated)
 * @param {Function} [p.onEvent] live-view events
 * @param {Function} [p.review] async (ctx) => {items: [], summary} optional independent review at level 2
 * @param {AbortSignal} [p.signal]
 */
export async function evaluateStop({ run, repo, state, onEvent = () => {}, review, signal, compress }) {
  const cfg = { ...LOOP_DEFAULTS, ...projectConfig(repo) }
  if (cfg.loop === false) return { outcome: 'off' }
  const fp = await fingerprint(run, repo)
  const d = decideStop(state, fp)
  if (d.action === 'skip') {
    if (!state.base) state.base = await takeBaseline(run, repo)
    return { outcome: 'skip', reason: d.reason }
  }
  if (d.action === 'repeat-fail') {
    // Tell the agent once; do not loop forever on an agent that refuses to edit.
    if (state.repeatNotified === fp) return { outcome: 'gave-up', reason: d.reason }
    state.repeatNotified = fp
    return { outcome: 'blocked', steer: `[ardhan] The checks still fail on this exact code (nothing was edited since). `
      + 'Either fix the failures listed earlier, or tell the user clearly that the change is NOT passing and why. '
      + 'Do not report it as done.', items: state.lastItems ?? [] }
  }
  const files = await changedSince(run, repo, state.base.baseHead, state.base.pre)
  const lv = levelOf(files, { bigDiffLines: cfg.bigDiffLines, riskyPaths: cfg.riskyPaths || undefined })
  state.lastFp = fp
  if (lv.level === 0) { state.lastResult = 'pass'; return { outcome: 'skip', reason: lv.reason, level: 0 } }
  const { checks, source } = detectChecks(repo)
  onEvent({ type: 'loop-start', repo, level: lv.level, reason: lv.reason, files: lv.code, checks: checks.map((c) => c.name) })
  const fast = checks.filter((c) => c.stage !== 'full')
  const { results } = await runChecks(run, repo, fast, { files: lv.code, timeoutMs: cfg.checkTimeoutMs, signal, onEvent, compress })
  // Checks that fail: compare with the base commit so pre-existing failures never block (computed once per base).
  if (results.some((r) => r.status === 'FAIL') && state.baseFailuresFor !== state.base.baseHead) {
    onEvent({ type: 'note', text: 'some checks fail: checking whether they already failed before this change' })
    state.baseFailures = await baseFailuresAt(run, repo, state.base.baseHead, fast, { timeoutMs: cfg.checkTimeoutMs, signal, cacheDir: cfg.cacheDir, onNote: (text) => onEvent({ type: 'note', text }) })
    state.baseFailuresFor = state.base.baseHead
  }
  const { items, preexisting } = checkItems(results, state.baseFailures || {})
  if (preexisting.length) onEvent({ type: 'note', text: `already failing before this change (ignored): ${preexisting.join(', ')}` })
  let level = lv.level
  let reviewNote = ''
  if (!checks.length || !hasTests(checks)) {
    level = Math.max(level, 2) // nothing (or no tests) proves the change: an independent review must look
    reviewNote = checks.length ? 'no test check found' : 'no checks found (add .ardhan/project.json "checks")'
  }
  if (!items.length && level >= 2 && review) {
    const r = await review({ repo, base: state.base.baseHead, files: lv.code, level, signal })
    if (r.error) {
      state.lastResult = 'unverified'
      onEvent({ type: 'loop-end', result: 'unverified', reason: r.error })
      return { outcome: 'unverified', steer: `[ardhan] The checks passed but the independent review could not run (${r.error.slice(0, 200)}). `
        + 'Tell the user this change is UNVERIFIED; do not report it as done or reviewed.', level, results }
    }
    items.push(...(r.items || []))
  }
  if (!items.length) {
    state.rounds = 0
    state.lastResult = 'pass'
    onEvent({ type: 'loop-end', result: 'pass', level })
    return { outcome: 'pass', level, results, source, note: reviewNote }
  }
  state.rounds = (state.rounds || 0) + 1
  state.lastResult = 'fail'
  state.lastItems = items
  const max = cfg.maxRounds
  if (state.rounds > max) {
    onEvent({ type: 'loop-end', result: 'gave-up', level })
    return { outcome: 'gave-up', level, results, items, steer: `[ardhan] Still failing after ${max} repair round(s). Stop here and tell the user `
      + `exactly what still fails: ${items.map((i) => i.text.split('\n')[0]).join('; ').slice(0, 400)}` }
  }
  onEvent({ type: 'loop-end', result: 'repair', level, round: state.rounds })
  return { outcome: 'repair', level, results, items, steer: repairMessage(items, state.rounds, max, level) }
}
