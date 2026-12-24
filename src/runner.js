// Run a list of checks on a repo. Fast checks run in parallel; a failure that also fails on the base commit is
// pre-existing and does not block (proved by rerunning that check on a clean worktree of the base, cached per base).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { commandArgv } from './proc.js'
import { tail, failureFingerprint, failureNames, failureFiles, jsWorkspace } from './checks.js'

/** Output that means the check did not really run: never counted as pre-existing. */
// Only the check command itself failing to start counts (its first lines), not a test that prints such a message.
export const TOOLING = /^(timed out after|could not start |'[^']+' is not recognized as an internal or external command|\S+: (command )?not found$|sh: \d+: \S+: not found)/m

/** True when the output says the check never really ran (looks only at the first 3 lines and the last line). */
export function isTooling(output, code) {
  if (code === 127 || code === 124) return true
  const lines = String(output || '').trim().split(/\r?\n/)
  return TOOLING.test([...lines.slice(0, 3), lines.at(-1)].join('\n'))
}

// A failure that is no test result: the test file could not load or compile, the command could not run, or no test ran.
// Node, Jest/Vitest, Go, pytest, TypeScript, npm/pnpm/yarn.
// shortcut: a fixed list; another runner's harness error reads as a real failure until a pattern is added here.
const HARNESS = [
  ['missing script', /Missing script|ERR_PNPM_NO_SCRIPT|Command "[^"]*" not found|could not determine executable to run|Unknown command/],
  ['module or import not found', /Cannot find module|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Failed to resolve (?:import|entry)|ModuleNotFoundError|ImportError|cannot find package|no required module provides/],
  ['missing export', /does not provide an export named|has no exported member|is not exported by|Attempted import error/],
  ['syntax or compile error', /SyntaxError|\berror TS\d+:|\[(?:build|setup) failed\]|^\s*\S+\.go:\d+:\d+: |compilation failed|compile error/],
  ['no test ran', /No test files found|No tests found|no tests ran|collected 0 items|ERROR collecting|file or directory not found|Could not find '|\[no test files\]|no tests to run|^\s*(?:ℹ|#) tests 0\s*$/],
]

// Node --test (spec or TAP): the error text under each failed test. Harness failure when every one is an import or missing-export
// error and none is an assertion (a dynamic import of a module the base lacks is no reproduction). Null otherwise: a real RED.
// shortcut: Node only; Jest, pytest and Go keep a test that ran and failed as a RED, upgrade when their block format is parsed too.
const BODY_HARNESS = HARNESS.filter(([label]) => label === 'module or import not found' || label === 'missing export')
const ASSERTION = /AssertionError|expected|toBe|assert/i
function bodyHarness(text) {
  const blocks = []
  let cur = null
  for (const l of text.split(/\r?\n/)) {
    if (/^\s*(?:✖ .+? \([\d.]+m?s\)|not ok \d+ - .+?)\s*$/.test(l)) { cur = []; blocks.push(cur) } else if (/^(?:ℹ|#) |^\s*ok \d+|^✖ failing tests:|^\s*test at /.test(l)) cur = null
    else if (cur) cur.push(l)
  }
  // a parent suite's own failure (`failureType: 'subtestsFailed'`) only counts its failed children: no error of its own
  const errors = blocks.map((b) => b.join('\n')).filter((t) => t.trim() && !/failureType: 'subtestsFailed'/.test(t))
  if (!errors.length || errors.some((t) => ASSERTION.test(t))) return null
  const hits = errors.map((t) => BODY_HARNESS.find(([, re]) => re.test(t)))
  if (!hits.every(Boolean)) return null
  const line = errors[0].split('\n').find((l) => hits[0][1].test(l))
  return `${hits[0][0]}: ${line.trim().slice(0, 200)}`
}

/**
 * What a known runner's own summary says: `{ passed, failed, loadOnly, bodyHarness? }`, or null for output of no runner we know. Node --test
 * (spec or TAP: a file that cannot load fails as a "test" named after the file: `loadOnly`), Jest, Vitest, pytest, Go.
 */
function counts(text, named = []) {
  const num = (re, s = text) => +(re.exec(s)?.[1] ?? 0)
  if (/^\s*(?:ℹ|#) tests \d+\s*$/m.test(text)) {
    const names = [...text.matchAll(/^\s*(?:✖ (.+?) \([\d.]+m?s\)|not ok \d+ - (.+?))\s*$/gm)].map((m) => m[1] ?? m[2])
    // a failed name is a file only when it has no space and is a path: it has a `/`, or the command or the spec's files name it (a title that ends in `.js` is a test)
    const isFile = (n) => /\.[cm]?[jt]sx?$/.test(n) && !/\s/.test(n) && (n.includes('/') || named.some((t) => t === n || t.endsWith(`/${n}`)))
    return { passed: num(/^\s*(?:ℹ|#) pass (\d+)/m), failed: num(/^\s*(?:ℹ|#) fail (\d+)/m), loadOnly: names.length > 0 && names.every(isFile), bodyHarness: bodyHarness(text) }
  }
  const jest = /^\s*Tests:?\s+(.*)$/m.exec(text)?.[1] // Jest "Tests:  1 failed, 2 passed, 3 total", Vitest "Tests  1 failed | 2 passed (3)"
  if (jest !== undefined) return { passed: num(/(\d+) passed/, jest), failed: num(/(\d+) failed/, jest), loadOnly: false }
  const py = /(?:^|\n)=*\s*((?:\d+ [a-z]+(?:, )?)+|no tests ran)\s+in [\d.]+s/.exec(text)?.[1]
  if (py !== undefined) return { passed: num(/(\d+) passed/, py), failed: num(/(\d+) failed/, py), loadOnly: false }
  if (/^(?:--- (?:FAIL|PASS)|ok\s+\S+\s|FAIL\t)/m.test(text) || /^\?\s+\S+\s+\[no test files\]/m.test(text)) {
    return { passed: (text.match(/^ok\s+\S+\s+(?:[\d.]+s|\(cached\))(?![^\n]*\[no tests to run\])/gm) ?? []).length, failed: (text.match(/^--- FAIL/gm) ?? []).length, loadOnly: false }
  }
  return null
}

/** Why a passing (exit 0) test command still proved nothing: a known runner's summary shows no test passed (none ran, or all skipped). Null otherwise. */
export function ranNoTest(output) {
  const c = counts(String(output || ''))
  return c && c.passed === 0 ? 'no test passed (none ran, or all were skipped)' : null
}

/**
 * Why a failing test command is a harness failure (never a real RED), or null when its output reads as a test failing. Also the
 * tooling failures of isTooling (exit 127, timeout).
 * A known runner decides by its summary: a test that ran and failed is a real RED whatever it printed (a bug that throws a
 * SyntaxError or a module error inside the test is the bug itself); no test failed, or only the test file itself (it could not
 * load), is a harness failure. For any other output only the first lines are read, where a load or start failure prints.
 */
export function isHarnessFailure(output, code, named = []) {
  const text = String(output || '')
  if (isTooling(text, code)) return `the test command did not run (${code === 124 || /^timed out after/m.test(text) ? 'timed out' : code === 127 ? 'exit 127' : 'not found'})`
  const c = counts(text, named)
  if (c && c.failed > 0 && !c.loadOnly) return c.bodyHarness ?? null
  const lines = text.split(/\r?\n/)
  const scan = c ? lines : lines.filter((l) => l.trim()).slice(0, 8)
  for (const [label, re] of HARNESS) {
    const hits = scan.filter((l) => re.test(l))
    if (hits.length) return `${label}: ${(hits.find((l) => !/^\s*(?:at|throw) /.test(l)) ?? hits[0]).trim().slice(0, 200)}` // a stack frame is the last line to quote
  }
  return c ? (c.loadOnly ? 'the test file failed to load' : 'no test ran') : null
}

// A command that runs its tests from another folder: relative paths in its output are not repo-relative.
const MOVES = /(^|[\s;&|(])(cd|pushd)\s|--prefix\b|--cwd\b|--dir\b|--workspaces?\b|--filter\b|(^|\s)-[wC]\s/

/**
 * The folder a check's reporter prints relative paths from: `repo`, or null when the command (or the package.json script it
 * runs) changes folder, or when `repo` is a JS workspace (pnpm -F, yarn workspace, lerna run … run in a package folder and
 * cannot all be listed). shortcut: a script that runs another script that does is not followed, upgrade when one shows up.
 */
function reporterCwd(command, repo) {
  const m = /^(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:-]+)/.exec(command)
  let script = ''
  if (m) try { script = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).scripts?.[m[1]] ?? '' } catch {}
  return jsWorkspace(repo) || MOVES.test(`${command} ${script}`) ? null : repo
}

/**
 * Expand {files}/{files_abs} in a check command. A check that takes files but has none to take is skipped.
 * @returns {string|null}
 */
export function expand(command, files, repo) {
  if (!/\{files(_abs)?\}/.test(command)) return command
  const code = files.filter((f) => /\.(m?[jt]sx?|cjs|py|go|rs|java|kt|cs|rb|php|vue|svelte)$/i.test(f))
  if (!code.length) return null
  const q = (s) => (/\s/.test(s) ? `"${s}"` : s)
  return command
    .replace('{files_abs}', code.map((f) => q(`${repo}/${f}`)).join(' '))
    .replace('{files}', code.map(q).join(' '))
}

/**
 * A launch error that says the command itself is wrong (not found, not allowed, not executable): fix the entry or install the
 * program. Not a lack of resources (EMFILE, EAGAIN): the same command may start a moment later.
 */
export const isConfigError = (e) => /\b(ENOENT|EACCES|ENOEXEC)\b|not found|no such file/i.test(String(e ?? ''))

/**
 * Run checks. `onEvent({type, name, ...})` reports progress for the live view. With `stopOnConfigError` (the engine's repair checks,
 * which stop the run on it), a check whose command cannot start (`spawnError` of the runner, a config error) ends the batch: the
 * others are stopped, not waited for, and come back ERROR with `cancelled`. Without it every check runs to its own result (MR
 * reviews compare base and head per check: a sibling's missing tool must not hide a real regression).
 * @returns {Promise<{results: {name, status: 'PASS'|'FAIL'|'SKIP'|'ERROR', ms, output?, fp?, spawnError?}[]}>}
 */
export async function runChecks(run, repo, checks, { files = [], timeoutMs = 900_000, signal, onEvent = () => {}, stage, compress, stopOnConfigError = false } = {}) {
  const selected = checks.filter((c) => !stage || c.stage === stage)
  const batch = stopOnConfigError && selected.length > 1 ? new AbortController() : null // a lone check has no sibling to stop
  const sig = batch ? (signal ? AbortSignal.any([signal, batch.signal]) : batch.signal) : signal
  const results = await Promise.all(selected.map(async (c) => {
    const command = expand(c.command, files, repo)
    if (command === null) {
      onEvent({ type: 'check', name: c.name, status: 'SKIP' })
      return { name: c.name, status: 'SKIP', ms: 0 }
    }
    onEvent({ type: 'check', name: c.name, status: 'RUNNING' })
    const r = await run(commandArgv(command), { cwd: repo, timeoutMs, signal: sig, scrub: true })
    const output = `${r.stdout}\n${r.stderr}`.trim()
    if (isConfigError(r.spawnError)) batch?.abort()
    const cancelled = Boolean(batch?.signal.aborted) && !signal?.aborted && !isConfigError(r.spawnError) && r.code !== 0
    // Exit 127 of a command that did start is the child's own exit (a test, a script), not a failed launch (that is `spawnError`): it is
    // ERROR only when its output says a program was not found.
    const notFound = r.code === 127 && /not found|not recognized|no such file/i.test(output)
    const status = r.code === 0 ? 'PASS' : r.spawnError || cancelled || notFound || isTooling(output, r.code === 127 ? 1 : r.code) ? 'ERROR' : 'FAIL'
    const res = { name: c.name, status, ms: r.ms, command, ...(r.spawnError && { spawnError: r.spawnError }), ...(cancelled && { cancelled }) }
    if (status !== 'PASS') {
      Object.assign(res, { output: tail(output, 60), fullOutput: output.slice(-200_000), fp: failureFingerprint(c.name, output), failures: [...failureNames(output)], failureFiles: Object.fromEntries(failureFiles(output, repo, reporterCwd(command, repo))) })
      // A compact view for the repair prompt (rtk); fingerprints and names still come from the raw output.
      if (compress && status === 'FAIL') { const b = await compress(output).catch(() => null); if (b) res.brief = b }
    }
    onEvent({ type: 'check', name: c.name, status, ms: r.ms })
    return res
  }))
  return { results }
}

/**
 * Repair items for failed checks, skipping the ones that fail the same way on the base commit.
 * With `owns(file)` (a task's files) a new failure whose test file is read from the output and is not owned goes to `handed`
 * ([{file, name}], returned only then) instead of an item: the task cannot fix it, the integration round does. A failure
 * with no readable file (another runner, an ERROR status, no names) stays an item.
 */
export function checkItems(results, baseFailures = {}, { owns } = {}) {
  const items = []
  const preexisting = []
  const handed = []
  /**
   * The per-test item: only the failures this change caused and the owner can fix (and, when some were handed over, only their output).
   * `tests` (not `check`: that is the plain "check fails" item the base run proves) lets the engine run just those names on the base.
   */
  const testItem = (r, base, fresh, away) => {
    const notes = [...(base?.names.length ? [`${base.names.length} other failure(s) already fail on the base commit: leave those alone`] : []),
      ...(away ? [`${away} more fail in test files this task does not own: they are handed to the integration round, leave those alone`] : [])]
    // the raw tail also shows the handed failures: with some handed over, only the blocks of the owned ones are shown
    const shown = excerpt(r.fullOutput ?? r.output, fresh) || (away ? '' : tail(r.output, 30))
    return { fp: `check:${r.name}:${fresh.sort().join('|').slice(0, 300)}`, tests: { check: r.name, names: [...fresh] }, text: `Check \`${r.name}\` has ${fresh.length} NEW failure(s) this change caused${notes.map((n) => ` (${n})`).join('')}:\n${fresh.slice(0, 15).map((n) => `- ${n}`).join('\n')}${shown ? `\n\`\`\`\n${shown}\n\`\`\`` : ''}` }
  }
  for (const r of results) {
    if (r.status !== 'FAIL' && r.status !== 'ERROR') continue
    const base = normBase(baseFailures[r.name])
    if (r.status === 'FAIL' && base?.fp !== undefined && base.fp === r.fp) { preexisting.push(r.name); continue }
    // Per-test comparison: only failures that do not also fail on the base commit block.
    const fresh = r.status === 'FAIL' && r.failures?.length && (base?.names.length || owns) ? r.failures.filter((n) => !(base?.names ?? []).includes(n)) : null
    if (owns && fresh?.length) {
      const files = r.failureFiles ?? Object.fromEntries(failureFiles(r.fullOutput ?? r.output))
      const away = fresh.filter((n) => Object.hasOwn(files, n) && !owns(files[n]))
      if (away.length) {
        handed.push(...away.map((name) => ({ file: files[name], name })))
        const mine = fresh.filter((n) => !away.includes(n))
        if (mine.length) items.push(testItem(r, base, mine, away.length))
        continue
      }
    }
    if (fresh && base?.names.length) {
      if (!fresh.length) { preexisting.push(r.name); continue }
      items.push(testItem(r, base, fresh))
      continue
    }
    const again = base ? ' It also fails on the base commit: fix only what this change broke.' : ''
    const what = r.status === 'ERROR' ? 'could not run' : 'fails'
    // `check` only on a plain "this check fails" item: the engine can prove it by running that check on the base commit
    items.push({ fp: `check:${r.fp}`, ...(r.status === 'FAIL' && { check: r.name }), text: `Check \`${r.name}\` ${what} (\`${r.command ?? r.name}\`):${again}\n\`\`\`\n${r.brief ?? tail(r.output, 40)}\n\`\`\`` })
  }
  return owns ? { items, preexisting, handed } : { items, preexisting }
}

/**
 * Only the output blocks of the named failures (vitest/jest print one block per failure starting with "FAIL  <name>"
 * and ending at a ⎯⎯⎯ rule). Empty when none is found. Keeps repair prompts free of failures that are not this change's.
 */
export function excerpt(output, names, maxLines = 25) {
  const lines = String(output || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
  const out = []
  // node --test: a failure of its summary is "test at <file>:<l>:<c>" then "✖ name (…)" and its error, up to the next "test at"
  const node = (k) => /^\s*✖\s/.test(lines[k]) && /^\s*test at /.test(lines[k - 1] ?? '')
  for (const name of names.slice(0, 5)) {
    const i = lines.findIndex((l, k) => (/^\s*(FAIL|×|✗)\s/.test(l) || node(k)) && l.includes(name))
    if (i < 0) continue
    let j = i + 1
    while (j < lines.length && j - i < maxLines && !/^⎯{5,}|^\s*(FAIL|×|✗)\s|^\s*test at |^\s*ℹ /.test(lines[j])) j++
    out.push(lines.slice(node(i) ? i - 1 : i, j).join('\n').trimEnd())
  }
  return out.join('\n\n')
}

/** A base failure record: {fp, names}. Accepts the older bare-fingerprint form. */
function normBase(b) {
  if (!b) return null
  return typeof b === 'string' ? { fp: b, names: [] } : { fp: b.fp, names: b.names || [] }
}

/** Base failures from a results list (what baseline runs store). */
export function baseRecord(results) {
  const out = {}
  for (const r of results) if (r.status === 'FAIL') out[r.name] = { fp: r.fp, names: r.failures || [] }
  return out
}