// What changed, how big it is, and which checks prove it. Rules that are easy to get wrong:
// - build files like requirements.txt / CMakeLists.txt are code, not docs (a .txt is not always a doc)
// - a project whose test check has another name ("test", "vitest") still counts as having unit tests
// - a stop with failing checks that is repeated without edits is NOT let through as "unchanged"
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandArgv } from './proc.js'
import { ardhanHome, atomicWrite } from './store.js'

/** Folders agent tools write into a repo: never the change. */
export const AGENT_DIRS = /^\.(serena|claude|agents|foreman|ardhan|codex|cursor|dsh)\//
/** Build and dependency files that look like docs but change behaviour. */
const BUILD_TEXT = /(^|\/)(requirements[\w.-]*\.txt|constraints[\w.-]*\.txt|CMakeLists\.txt|[\w.-]*\.cmake)$/i
/** Files whose change never needs a check: prose and images. */
const DOCS = /\.(md|mdx|markdown|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico|pdf)$|(^|\/)(LICENSE|CHANGELOG|AUTHORS)[^/]*$/i
export const DEFAULT_RISKY = '(^|/)(auth\\w*|security|permissions?|migrations?|payments?|billing|secrets?|crypto|supabase/migrations|routes?|api|controllers?|handlers?|middleware|webhooks?|uploads?|sessions?|tokens?|jwt|oauth\\w*|rls|polic(?:y|ies))(/|[._-])'
  + '|\\.sql$|(^|/)(package(-lock)?\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock|requirements[\\w.-]*\\.txt|pyproject\\.toml|poetry\\.lock|Pipfile(\\.lock)?|go\\.(mod|sum)|Cargo\\.(toml|lock)|composer\\.(json|lock)|Gemfile(\\.lock)?|[\\w.-]*\\.csproj)$'
  + '|(^|/)(\\.github/workflows/|\\.gitlab-ci\\.yml$|Dockerfile[\\w.-]*$|docker-compose[\\w.-]*$|\\.env[\\w.-]*$)'
/** A test, spec or fixture file: the added-line checks leave it alone. */
export const TEST_FILE = /(^|\/)(tests?|__tests__|fixtures)\/|\.(test|spec)\.[\w.]+$|_test\.go$/i
// A call whose first argument is not a plain string literal (a template with ${} is not plain).
const NONLIT = "(?!(?:'[^']*'|\"[^\"]*\"|`[^`$]*`)\\s*[,)])[^\\s)]"
// Text built into a string: a template hole, or a quote followed by `+`.
const BUILT = "(?:\\$\\{|['\"`]\\s*\\+)"
// A bare name, or one reached through a global object (`window.fetch`, `globalThis.eval`), and its opening bracket.
const GLOBAL = '(?:(?<![\\w.])|\\b(?:window|globalThis|self|global)\\s*\\??\\.\\s*)'
const CALL = '\\s*(?:\\?\\.\\s*)?\\(\\s*'
/** Added lines that make a file risky even when its path is not: raw SQL, shell, eval, outbound URLs, raw HTML, cookies, jwt. */
export const RISKY_CODE = new RegExp([
  // shortcut: bounded windows keep this linear on huge lines; an interpolation >200 chars from its keyword is missed, widen if that bites
  `\\b(?:select\\b[^;\\n]{0,200}?\\bfrom|insert\\s+into|delete\\s+from|update\\s+[\\w."]+\\s+set)\\b[^\\n]{0,200}${BUILT}`,
  `\\bselect\\b[^;\\n]{0,200}?${BUILT}[^;\\n]{0,200}?\\bfrom\\b`, // the columns are built: `SELECT ${cols} FROM`
  `\\bupdate\\s*(?:["\`]?\\$\\{|['"\`]\\s*\\+)[^;\\n]{0,80}?\\bset\\b`, // the table is built
  `(?:(?:child_process|childProcess|cp)\\s*\\??\\.\\s*|(?<![\\w.]))(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)${CALL}${NONLIT}`,
  `${GLOBAL}eval${CALL}|\\bnew\\s+Function\\s*\\(`,
  `${GLOBAL}fetch${CALL}${NONLIT}`,
  `\\baxios(?:\\s*\\??\\.\\s*(?:get|post|put|patch|delete|request))?${CALL}${NONLIT}`,
  `\\bhttps?\\s*\\??\\.\\s*(?:get|request)${CALL}${NONLIT}`,
  'dangerouslySetInnerHTML|\\bv-html\\b|\\binnerHTML\\s*\\+?=(?!=)',
  '\\bjwt\\s*\\??\\.\\s*(?:sign|verify|decode)\\b|\\bjsonwebtoken\\b|\\bcookies?\\s*\\??\\.\\s*set\\b|\\bres\\s*\\.\\s*cookie\\s*\\(|\\bset-cookie\\b|\\bdocument\\s*\\.\\s*cookie\\b',
].join('|'), 'i')

export function isDoc(path) {
  return DOCS.test(path) && !BUILD_TEXT.test(path)
}

/**
 * The level of a real change. 0 = nothing to check, 1 = run checks, 2 = checks + independent review.
 * @param {Record<string, number>} files path → changed lines
 * @param {{bigDiffLines?: number, riskyPaths?: string, commitsMade?: boolean, added?: Record<string, (string|{text: string})[]>}} opts
 * `added`: path → added lines (strings, or `addedLines` entries). With it, a non-test code file whose added lines match
 * RISKY_CODE is risky too, even when the project set its own `riskyPaths`. Without it only the path counts.
 */
export function levelOf(files, { bigDiffLines = 150, riskyPaths = DEFAULT_RISKY, commitsMade = false, added } = {}) {
  const code = Object.keys(files).filter((f) => !isDoc(f) && !AGENT_DIRS.test(f))
  if (!code.length) return { level: 0, reason: Object.keys(files).length ? 'docs only' : 'no change', code, risky: [] }
  const re = new RegExp(riskyPaths, 'i')
  const risky = code.filter((f) => re.test(f) || (added && !TEST_FILE.test(f) && (added[f] || []).some((l) => RISKY_CODE.test(l?.text ?? l))))
  const lines = code.reduce((n, f) => n + (files[f] || 0), 0)
  if (risky.length) return { level: 2, reason: `risky path ${risky[0]}`, code, risky, lines }
  if (lines >= bigDiffLines) return { level: 2, reason: `big change (${lines} lines)`, code, risky, lines }
  if (commitsMade) return { level: 2, reason: 'commits made', code, risky, lines }
  return { level: 1, reason: `${code.length} code file(s), ${lines} lines`, code, risky, lines }
}

/**
 * A check: { name, command, stage: 'fast'|'full', files?: true when it takes {files}, related?: a command that runs
 * only the tests related to the changed files ({files}); during repair rounds it replaces `command`, and `command`
 * (the whole suite) runs once, as final evidence }.
 */
function check(name, command, stage = 'fast', related) {
  return { name, command, stage, files: /\{files(_abs)?\}/.test(command), ...(related ? { related } : {}) }
}

/** The checks one round runs: fast ones, each on its related-tests command when it has one. */
export function roundChecks(checks) {
  return checks.filter((c) => c.stage !== 'full').map((c) => (c.related ? { ...c, command: c.related, files: true, selector: 'related' } : c))
}

/** The checks that only the final candidate runs: the `full` stage, and the whole suite of every related check. */
export function finalChecks(checks) {
  return checks.filter((c) => c.stage === 'full' || c.related).map(({ related, ...c }) => ({ ...c, selector: 'full' }))
}

/**
 * Detect checks from build files. A project config (`.ardhan/project.json` "checks") always wins.
 * Node scripts are run through the package manager the lockfile names.
 * @param {string} repo the checkout the files are read from
 * @param {object} [cfg] the project's settings; pass `projectConfig(<the project's repo>)` when `repo` is a worktree
 * (the home file is keyed by the repo folder name, which a worktree path does not carry)
 * @returns {{checks: ReturnType<typeof check>[], source: string}}
 */
export function detectChecks(repo, cfg = projectConfig(repo)) {
  if (cfg.checks && Object.keys(cfg.checks).length) {
    const checks = Object.entries(cfg.checks).map(([name, v]) =>
      typeof v === 'string' ? check(name, v) : check(name, v.command, v.stage || 'fast', v.related))
    return { checks, source: '.ardhan/project.json' }
  }
  const out = []
  const pkgPath = join(repo, 'package.json')
  if (existsSync(pkgPath)) {
    let scripts = {}
    try { scripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts || {} } catch { /* unreadable: no node checks */ }
    const pm = existsSync(join(repo, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(repo, 'yarn.lock')) ? 'yarn' : 'npm'
    const run = (s) => (pm === 'npm' ? `npm run ${s} --silent` : `${pm} run ${s}`)
    if (scripts.typecheck) out.push(check('typecheck', run('typecheck')))
    if (scripts.lint) out.push(check('lint', run('lint')))
    const unit = ['unit', 'test:unit', 'test'].find((s) => scripts[s] && !/no test specified/.test(scripts[s]))
    if (unit) out.push(check('unit', run(unit), 'fast', relatedFor(scripts[unit], pm)))
    if (scripts.build) out.push(check('build', run('build'), 'full'))
    if (out.length) return { checks: out, source: 'package.json scripts' }
  }
  if (existsSync(join(repo, 'go.mod'))) return { checks: [check('vet', 'go vet ./...'), check('unit', 'go test ./...')], source: 'go.mod' }
  if (existsSync(join(repo, 'Cargo.toml'))) return { checks: [check('typecheck', 'cargo check -q'), check('unit', 'cargo test -q')], source: 'Cargo.toml' }
  if (existsSync(join(repo, 'pyproject.toml')) || existsSync(join(repo, 'pytest.ini'))) return { checks: [check('unit', 'python -m pytest -q')], source: 'pytest' }
  if (existsSync(join(repo, 'pom.xml'))) return { checks: [check('unit', 'mvn -q test -DskipTests=false')], source: 'pom.xml' }
  if (existsSync(join(repo, 'build.gradle')) || existsSync(join(repo, 'build.gradle.kts'))) return { checks: [check('unit', 'gradle test')], source: 'gradle' }
  return { checks: [], source: 'none' }
}

/** True when `dir` is a pnpm or yarn/npm JS workspace (its packages need their own installed node_modules). */
export function jsWorkspace(dir) {
  if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return true
  try {
    const ws = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).workspaces
    return Array.isArray(ws) ? ws.length > 0 : Boolean(ws?.packages?.length)
  } catch { return false } // no or unreadable package.json: not a workspace
}

/** Per-repo memory in `<ardhanHome()>/repo-prefs.json` (e.g. "this repo needs a real install in worktrees"). */
export const repoPrefsPath = () => join(ardhanHome(), 'repo-prefs.json')
export function repoPrefs(repo) {
  try { return JSON.parse(readFileSync(repoPrefsPath(), 'utf8'))[repo] ?? {} } catch { return {} }
}

/**
 * Does `command` name the package folder `folder` as a whole word or path: `cd web`, `--prefix=web`, `./web/tsconfig.json`?
 * Not `webpack`, and for `web` not `apps/web`.
 */
export function namesFolder(command, folder) {
  const path = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![^\\s'"\`=(;&|<>,:])(?:\\./)?${path}(?![^\\s'"\`=);&|<>,:/])`).test(String(command ?? '').replace(/\\/g, '/'))
}

/**
 * The lockfile install command (argv) for `dir`: pnpm, then yarn, then `npm ci`; wrapped in `cmd` on win32.
 * Install scripts are off (`--ignore-scripts`; yarn berry, which has `.yarnrc.yml`: `--mode=skip-build`) unless the home
 * settings file of `repo` (the project's own folder; `dir` is usually a worktree) says `"installScripts": true`.
 */
export function installCommand(dir, { repo, platform = process.platform } = {}) {
  const off = !homeInstallScripts(repo)
  const berry = existsSync(join(dir, '.yarnrc.yml'))
  const lock = existsSync(join(dir, 'pnpm-lock.yaml')) ? ['pnpm', 'install', '--frozen-lockfile', ...(off ? ['--ignore-scripts'] : [])]
    : existsSync(join(dir, 'yarn.lock')) ? ['yarn', 'install', '--frozen-lockfile', ...(off ? [berry ? '--mode=skip-build' : '--ignore-scripts'] : [])]
      : ['npm', 'ci', '--no-audit', '--no-fund', ...(off ? ['--ignore-scripts'] : [])]
  return platform === 'win32' ? ['cmd', '/d', '/s', '/c', ...lock] : lock
}

/**
 * Does the home settings file of `repo` turn install scripts on? Read from that file alone: the repo's own
 * `.ardhan/project.json` is the code under test and must not switch them on. Missing, broken or no `repo`: off.
 */
export const homeInstallScripts = (repo) => homeSettings(repo).installScripts === true

/** The push-guard hits (`<commit>:<file>:<line>`) the home settings file of `repo` clears; read from that file alone. */
export function homePushAllow(repo) {
  const list = homeSettings(repo).pushAllow
  return new Set(Array.isArray(list) ? list : [])
}

function homeSettings(repo) {
  if (!repo) return {}
  try { return JSON.parse(readFileSync(homeProjectFile(repo), 'utf8')) ?? {} } catch { return {} }
}

/**
 * The env of an install: lifecycle scripts stay off whatever flag the repo's files picked. A `.yarnrc.yml` alone picks berry's
 * `--mode=skip-build`, which yarn 1 ignores without a word: `YARN_IGNORE_SCRIPTS` stops it. Berry rejects that unknown name
 * unless strict settings are off.
 */
export function installEnv(repo) {
  if (homeInstallScripts(repo)) return {}
  return { npm_config_ignore_scripts: 'true', YARN_IGNORE_SCRIPTS: 'true', YARN_ENABLE_SCRIPTS: 'false', YARN_ENABLE_STRICT_SETTINGS: 'false' }
}

/** Install or check output that a skipped install script explains (prisma client, a native binding, sharp, esbuild, node-gyp). */
const SKIPPED_SCRIPT = /@prisma\/client did not initialize|prisma generate|Cannot find module '[^']*\.node'|Could not locate the bindings file|\.node: cannot open shared object|Could not load the "sharp" module|Cannot find module 'sharp'|installed esbuild for another platform|esbuild[^\n]*(?:postinstall|binary)|\bnode-gyp\b|gyp ERR!/i

/** The line that names the fix when `output` shows a skipped install script; '' when it does not. Call it only when scripts were skipped. */
export function skippedScriptHint(output, repo) {
  if (!SKIPPED_SCRIPT.test(String(output ?? ''))) return ''
  return `install scripts are off: set "installScripts": true in ~/.ardhan/projects/${repo ? basename(repo) : '<repo>'}.json and rerun`
}

/** A related-tests command for a node test script: Vitest and Jest can select the tests that import the changed files. */
export function relatedFor(script, pm = 'npm') {
  const x = pm === 'npm' ? 'npx' : `${pm} exec`
  if (/\bvitest\b/.test(script || '')) return `${x} vitest related --run --passWithNoTests {files}`
  if (/\bjest\b/.test(script || '')) return `${x} jest --findRelatedTests --passWithNoTests {files}`
  return undefined
}

/** The runner an argv starts: `jest` or `vitest` called directly, through node, `npx`/`pnpx` or `pnpm|yarn exec`. Null for anything else (`node --test x.jest.mjs`, `echo jest`). */
function runnerOf(argv) {
  const at = /^(?:node|npx|pnpx)$/.test(argv[0]) ? 1 : /^(?:pnpm|yarn)$/.test(argv[0]) && argv[1] === 'exec' ? 2 : 0
  return /^(jest|vitest)$/.exec(String(argv[at] ?? '').split(/[\\/]/).pop().replace(/\.[cm]?js$/, ''))?.[1] ?? null
}

/**
 * `check` narrowed to run only the tests `names` (as failureNames prints them) once: ` -t "<re>"`, `<re>` an anchored alternation of
 * the escaped full names (Jest: titles joined by a space; Vitest: the same without the file). Jest and Vitest only, called directly or
 * through an `npm|pnpm|yarn run <script>` whose last command is the runner. The script is read from `manifest` (the text of a
 * package.json: pass the one of the commit the command will run on), else from package.json in `repo`. npm gets ` -- ` before the
 * option unless the command already forwards arguments after one. Null when it cannot be done safely: another runner, a script or
 * command the runner is not clearly the end of, one that already has a name filter or a `--`, a `--filter`/turbo command, a command that
 * takes {files}, no name, more than 50, or on win32 a shim (`cmd /c` would re-read `%` and `^` in the pattern): the caller keeps today's behaviour.
 * shortcut: a script that runs another script, or sets variables before the runner, is null; upgrade when one shows up.
 * @returns {{name: string, command: string, stage: 'fast'} | null}
 */
export function onlyTests(check, names, repo, { manifest, platform = process.platform } = {}) {
  const command = String(check?.command ?? '')
  if (!names?.length || names.length > 50 || /\{files(_abs)?\}/.test(command)) return null
  const argv = commandArgv(command, 'linux') // split only: the win32 wrapper is judged here
  if (platform === 'win32' && /^(npm|pnpm|yarn|npx|pnpx)$/i.test(argv[0] || '')) return null
  const viaPm = /^(npm|pnpm|yarn)$/.test(argv[0]) && argv[1] !== 'exec'
  let body = command
  if (viaPm) {
    let script
    try { script = JSON.parse(manifest ?? readFileSync(join(repo, 'package.json'), 'utf8')).scripts?.[argv[1] === 'run' ? argv[2] : argv[1]] } catch { /* no readable package.json: not a script */ }
    if (typeof script !== 'string') return null
    body = script
  }
  if (/--filter\b|\bturbo\b/.test(`${command} ${body}`)) return null
  const last = body.split(/&&|\|\||[;|]/).pop().trim()
  if (/[<>`$()\\&]/.test(last)) return null // a redirect, a substitution or a background job: the end of the script is not read
  const runnerArgv = viaPm ? commandArgv(last, 'linux') : argv
  const runner = runnerOf(runnerArgv)
  if (!runner || runnerArgv.includes('--') || [...argv, ...runnerArgv].some((a) => /^(-t|--testNamePattern)(=|$)/.test(a))) return null
  const full = names.map((n) => {
    const parts = runner === 'vitest' ? n.split(' > ') : n.split(' › ')
    return (runner === 'vitest' && parts.length > 1 ? parts.slice(1) : parts).join(' ')
  })
  // a `"` cannot be quoted inside the argv string: it matches any character
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/"/g, '.')
  const re = `^(${[...new Set(full)].map(esc).join('|')})$`
  // npm forwards what follows its first ` -- ` (a second one would reach the runner as an end-of-options mark): reuse it
  return { name: check.name, command: `${command}${viaPm && argv[0] === 'npm' && !argv.includes('--') ? ' --' : ''} -t "${re}"`, stage: 'fast' }
}

/** True when some check runs tests (any name: unit, test, pytest...). Never only the literal name "unit". */
export function hasTests(checks) {
  return checks.some((c) => /unit|test|spec|pytest|vitest|jest/i.test(`${c.name} ${c.command}`))
}

/** The project's settings file outside the repo: `<ardhanHome()>/projects/<repo folder name>.json`. */
export const homeProjectFile = (repo) => join(ardhanHome(), 'projects', `${basename(repo)}.json`)

/** The tester's app map of the repo, outside the repo: `<ardhanHome()>/projects/<repo folder name>.app-map.md`. */
export const appMapFile = (repo) => join(ardhanHome(), 'projects', `${basename(repo)}.app-map.md`)

/**
 * Project settings (both files optional): `<ardhanHome()>/projects/<repo folder name>.json`, then `<repo>/.ardhan/project.json`.
 * Keys: { checks, riskyPaths, bigDiffLines, maxRounds, roles, loop: false, base, tracker, forge, mr, installScripts, pushAllow }. A key in the home file wins
 * (`installScripts` and `pushAllow` are read from the home file alone, see homeInstallScripts and homePushAllow);
 * the `mr` block merges key by key, so a home `mr.reviewer` does not hide the repo's `mr.labels` and `mr.title`.
 * `forge`: 'gitlab' | 'github' for an origin whose host name does not say which (a self-hosted GitLab).
 */
export function projectConfig(repo) {
  const home = homeProjectFile(repo)
  const files = [['.ardhan/project.json', join(repo, '.ardhan', 'project.json')], [home, home]] // applied in order: the home file overrides
  const obj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  let cfg = {}
  for (const [label, p] of files) {
    if (!existsSync(p)) continue
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      cfg = { ...cfg, ...j, ...(obj(cfg.mr) && obj(j?.mr) && { mr: { ...cfg.mr, ...j.mr } }) }
    } catch (e) { return { error: `${label}: ${e.message}` } }
  }
  return cfg
}

/**
 * Save `mr.reviewer` in the home settings file, keeping its other keys and `mr` keys; the repo's `.ardhan/project.json` is never
 * written. A file that is not a JSON object (broken, or an array) throws and is left as it is. → the file's path.
 */
export function saveMrReviewer(repo, login) {
  const file = homeProjectFile(repo)
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) throw new Error(`${file} is not a JSON object`)
  if (cur.mr?.reviewer === login) return file // already there: the file is not rewritten
  mkdirSync(dirname(file), { recursive: true })
  atomicWrite(file, `${JSON.stringify({ ...cur, mr: { ...(cur.mr && typeof cur.mr === 'object' && !Array.isArray(cur.mr) ? cur.mr : {}), reviewer: login } }, null, 2)}\n`)
  return file
}

/** Last lines of output, for a repair message. */
export function tail(text, n = 40) {
  const lines = String(text || '').trimEnd().split(/\r?\n/)
  return lines.slice(-n).join('\n')
}

/**
 * Names of the individual failures in a check's output (vitest/jest "FAIL file > test", "× test", pytest
 * "FAILED path::test", go "--- FAIL: Test", tsc "file(l,c): error TSxxxx", eslint "file:line:col error rule").
 * Empty when the output names none (then the whole check is compared by fingerprint).
 * @returns {Set<string>}
 */
export function failureNames(output) {
  const names = new Set()
  const text = String(output || '').replace(/\x1b\[[0-9;]*m/g, '')
  for (const line of text.split(/\r?\n/)) {
    let m
    if ((m = /^\s*FAIL\s+(\S.*?\s>\s.*?)\s*$/.exec(line))) names.add(m[1])
    else if ((m = /^FAILED\s+(\S+::\S+)/.exec(line))) names.add(m[1])
    else if ((m = /^\s*--- FAIL: (\S+)/.exec(line))) names.add(m[1])
    else if ((m = /^(\S+?)\(\d+,\d+\): error (TS\d+)/.exec(line))) names.add(`${m[1]} ${m[2]}`)
    else if ((m = /^(\S+?):\d+:\d+: error (TS\d+)/.exec(line))) names.add(`${m[1]} ${m[2]}`)
    // node --test (spec reporter: "✖ name (1.2ms)"; TAP: "not ok 1 - name") and Jest ("● Suite › test")
    else if ((m = /^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?m?s\)\s*$/.exec(line))) names.add(m[1])
    else if ((m = /^\s*not ok \d+ - (.+?)\s*(?:#.*)?$/.exec(line))) names.add(m[1])
    else if ((m = /^\s*● (.+›.+)$/.exec(line))) names.add(m[1].trim())
  }
  return names
}

/**
 * A test file as the check printed it → a path relative to `repo`; null when it is not a plain path inside the repo.
 * A relative path is relative to `cwd`, the folder the reporter ran in (default `repo`; null = not known: the path is unknown).
 */
function repoPath(file, repo, cwd = repo) {
  let f = file
  try { if (f.startsWith('file://')) f = fileURLToPath(f) } catch { return null }
  f = f.replace(/\\/g, '/')
  if (isAbsolute(f) || /^[a-z]:\//i.test(f)) {
    if (!repo) return null
    f = relative(repo, f).replace(/\\/g, '/')
  } else {
    if (cwd === null) return null
    if (repo && cwd && cwd !== repo) f = posix.join(relative(repo, cwd).replace(/\\/g, '/'), f)
  }
  f = posix.normalize(f)
  // a path in the repo may hold any character a filename can (accents, parentheses); only control characters mean the line was not a path
  return f === '.' || f === '..' || f.startsWith('../') || isAbsolute(f) || /^[a-z]:\//i.test(f) || /[\x00-\x1f\x7f]/.test(f) ? null : f
}

/**
 * The file of each failing test, keyed by the same name `failureNames` gives: node --test (the `test at <file>:<line>:<col>`
 * line before each `✖ name (…)` of its summary), vitest (`FAIL  <file> > name`) and pytest (`FAILED <file>::name`). A name
 * whose file is not readable, is outside `repo`, carries a vitest project label, or shows up in two files (or in one whose location cannot be read) is left out
 * (the caller treats it as unknown).
 * @param {string} output
 * @param {string} [repo] the folder the check ran in; an absolute path is made relative to it
 * @param {string|null} [cwd] the folder the reporter printed relative paths from (default `repo`); null when not known
 * @returns {Map<string, string>}
 */
export function failureFiles(output, repo, cwd = repo) {
  const files = new Map()
  const clash = new Set()
  const put = (name, file) => {
    if (clash.has(name)) return
    const f = file && repoPath(file, repo, cwd)
    if (!f || (files.has(name) && files.get(name) !== f)) { files.delete(name); clash.add(name) } else files.set(name, f)
  }
  let at = null // the file of the `test at` line just above
  for (const line of String(output || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    let m
    if ((m = /^\s*test at (.+?):\d+:\d+\s*$/.exec(line))) { at = m[1]; continue }
    const file = at
    at = null
    // a vitest project label ("|web| src/x.test.ts"): the path is relative to that project's root, which the output does not name → unknown
    if ((m = /^\s*FAIL\s+(\S.*?\s>\s.*?)\s*$/.exec(line))) put(m[1], /^\|[^|]+\|\s/.test(m[1]) ? null : m[1].split(' > ')[0])
    else if ((m = /^FAILED\s+(\S+::\S+)/.exec(line))) put(m[1], m[1].split('::')[0])
    else if (file && (m = /^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?m?s\)\s*$/.exec(line))) put(m[1], file)
  }
  return files
}

/** A stable fingerprint of a failure: same failure later → same fingerprint (digits and paths normalised). */
export function failureFingerprint(name, output) {
  const norm = tail(output, 12).toLowerCase()
    .replace(/[a-z]:\\[^\s:]+|\/[^\s:]+/gi, '<path>')
    .replace(/\d+(\.\d+)?(ms|s)?/g, '#')
    .replace(/\s+/g, ' ')
    .slice(-300)
  return `${name}:${norm}`
}
