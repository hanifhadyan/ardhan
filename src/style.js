// Token and scope savers, each optional and on by default:
//  - RTK (Rust Token Killer, the `rtk` CLI): compresses check output before it goes into a repair prompt, and the
//    agents are told to run their shell commands through it.
//  - Caveman (github.com/JuliusBrussee/caveman, MIT): terse agent replies, reviews and commit messages.
//  - Ponytail (github.com/DietrichGebert/ponytail, MIT): the smallest complete change; the reviewer flags overbuilding.
// Settings: plugin config `style` and `.ardhan/project.json` "style": { rtk: 'auto'|false, caveman: 'full'|'lite'|false, ponytail: bool }.

export const STYLE_DEFAULTS = Object.freeze({ rtk: 'auto', caveman: 'full', ponytail: true })

/** Merge settings; `rtkVersion` is what `rtk --version` printed (null when rtk is not installed). */
export function resolveStyle(rtkVersion, ...layers) {
  const s = Object.assign({}, STYLE_DEFAULTS, ...layers.map((l) => l || {}))
  return { rtk: s.rtk !== false && !!rtkVersion, rtkVersion: rtkVersion || null, caveman: s.caveman || false, ponytail: s.ponytail !== false }
}

/** Where installers put rtk, for when the server's PATH predates the install (PATH is read once at start). */
export function rtkCandidates(env = process.env, platform = process.platform) {
  const home = env.USERPROFILE || env.HOME || ''
  if (platform === 'win32') {
    return [
      env.LOCALAPPDATA && `${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links\\rtk.exe`,
      home && `${home}\\.local\\bin\\rtk.exe`,
      home && `${home}\\.cargo\\bin\\rtk.exe`,
      home && `${home}\\scoop\\shims\\rtk.exe`,
    ].filter(Boolean)
  }
  return ['/opt/homebrew/bin/rtk', '/usr/local/bin/rtk', home && `${home}/.local/bin/rtk`, home && `${home}/.cargo/bin/rtk`].filter(Boolean)
}

/**
 * Find rtk: PATH first, then the usual install folders. Returns { exe, version } or null (missing, or another tool
 * with the same name). The exe path is what every later rtk call must use.
 */
export async function detectRtk(run, candidates = rtkCandidates(), tried = []) {
  for (const exe of ['rtk', ...candidates]) {
    const r = await run([exe, '--version'], { timeoutMs: 8000 }).catch((e) => ({ code: -1, stdout: '', stderr: String(e?.message ?? e) }))
    tried.push(`${exe}: code ${r?.code} ${String(r?.stdout || r?.stderr || '').trim().slice(0, 120)}`)
    if (r && r.code === 0 && /^rtk \d/.test(r.stdout.trim())) return { exe, version: r.stdout.trim() }
  }
  return null
}

/** Which rtk filter fits this output (by what the output looks like, so any script name works). */
export function rtkFilter(output) {
  const s = String(output || '')
  if (/Test Files\s+\d|\bvitest\b/i.test(s)) return 'vitest'
  if (/error TS\d{3,5}/.test(s)) return 'tsc'
  if (/^=+ .*\b(passed|failed|error)\b.* =+$/m.test(s) || /^FAILED \S+::/m.test(s)) return 'pytest'
  if (/^(--- FAIL:|FAIL\t|ok \t)/m.test(s)) return 'go-test'
  if (/^test result: (ok|FAILED)/m.test(s)) return 'cargo-test'
  if (/: error: .*\[[\w-]+\]$/m.test(s) && /mypy/i.test(s)) return 'mypy'
  return null
}

/**
 * Compress a failing check's output with `rtk pipe`. Returns null when rtk has no filter for it or it did not
 * shrink the text (then the caller keeps the plain tail).
 */
export async function rtkCompress(run, output, exe = 'rtk') {
  const filter = rtkFilter(output)
  if (!filter) return null
  const r = await run([exe, 'pipe', '-f', filter], { stdin: String(output), timeoutMs: 20_000 }).catch(() => null)
  const text = r?.stdout?.trim()
  if (!text || text.length >= String(output).length) return null
  return { filter, text }
}

/** Rough tokens for a text (4 chars per token is close enough for a savings gauge). */
export const approxTokens = (s) => Math.round(String(s || '').length / 4)

// ------------------------------------------------------------------------------------------------ brief blocks

export function ponytailRules() {
  return `Ponytail rules (lazy senior dev: the smallest change that FULLY solves the task):
- First read the code you touch and list every place the change must reach: callers, tests, fixtures, config, exports.
- Take the first option that fully works: not needed → skip it (name it in your reply); already in this repo (helper, component, pattern) → reuse it the way nearby code does; standard library / platform → use it; an installed dependency → use it. Never add a dependency for a few lines.
- No abstraction, wrapper, option, config or "for later" code nobody asked for. Deletion beats addition. Keep the repo's layers and conventions.
- Bug fix: grep every caller of the function first, then fix the root cause once in the shared code.
- Lazy about the solution, never about finishing: update the callers, tests and fixtures your change breaks.
- New non-trivial logic (a branch, a parser, money, auth, security) gets one small test. A known limit gets a comment: \`shortcut: <limit>, <when to upgrade>\`.
- Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, anything the spec asks for.`
}

export function rtkRules() {
  return `Shell output costs tokens. \`rtk\` is installed: run commands through it when the output can be long:
\`rtk git status\` / \`rtk git diff\` / \`rtk git log\`, \`rtk vitest run <path>\`, \`rtk tsc\`, \`rtk lint\`, \`rtk npm run <script>\`,
\`rtk test <cmd>\` (failures only), \`rtk err <cmd>\` (errors only), \`rtk grep <pattern>\`, \`rtk read <file>\`. Use \`rtk proxy <cmd>\` when you need the raw output.`
}

export function cavemanReply(level = 'full') {
  if (!level) return ''
  const how = level === 'lite'
    ? 'No filler, pleasantries or hedging; keep full sentences.'
    : 'Caveman style: drop articles, filler, pleasantries and hedging; fragments are fine; short words.'
  return `Your final reply is read by a program and a busy human. ${how} Paths, symbols, commands and error text stay exact.`
}

export function commitRules() {
  return 'Commit message: Conventional Commits, `type(scope): imperative summary`, at most 50 characters (hard cap 72), no trailing period. Add a body only for a non-obvious why. No AI attribution.'
}
