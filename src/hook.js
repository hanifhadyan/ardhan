// Host hooks: the one protocol Hermes shell/plugin hooks, Claude Code hooks and Codex hooks share (JSON payload on
// stdin, `{"decision": "block", "reason": "..."}` on stdout). `ardhan hook <prompt|tool|stop>` calls these handlers.
//   onPrompt  records the human's last message (text + time) for the session; a Hermes gateway notice is not one.
//             A message that names Ardhan gets a line that sends the chat agent to the `ardhan` skill
//   onTool    refuses `ardhan approve` / `ship` / `review-post` / `resolve-push` / `proof` unless that last message is a yes given after the
//             spec (its first line) / push preview / review draft / waiting merge / proof file was shown (`ship` and `review-post`
//             also pass on one yes that names the run's id, sent after the engine prepared the preview or draft; for `review-post`
//             a message that says to post counts as the yes), `ardhan run` / `ticket` unless the
//             session has a user message (or --no-auto), and `ardhan resolve` (it pushes merges) unless the user asked to resolve;
//             `ardhan self-fix` always (only Ardhan starts it)
//   onStop    the automatic check at the end of an agent turn (same loop as the DeepSeek Harness plugin)
// Each handler takes (payload, { host, home }) and returns the JSON to print, or null for "say nothing".
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { atomicWrite, Store } from './store.js'
import { firstLine, isApproval, isGatewayNotice, isNamedYes, noteOf } from './approval.js'
import { evaluateStop } from './loop.js'
import { nodeRunner } from './proc.js'
import { toplevel, baseline } from './repo.js'

const SHELL_TOOLS = new Set(['terminal', 'bash', 'shell'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const INTERPRETERS = /^(?:python[\d.]*|perl|ruby|php|node|nodejs|deno|bun)$/ // run code from -c/-e text, a pipe or a heredoc
const PREFIXES = new Set(['env', 'sudo', 'command', 'exec', 'time', 'nohup', 'nice', 'xargs', 'timeout', 'setsid', 'stdbuf', 'doas', 'flock', 'ionice', 'taskset', 'unbuffer', 'watch', 'npx', 'find', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{'])
const PASS_THROUGH = new Set(['env', 'nohup', 'nice', 'timeout', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']) // prefixes that run the rest unchanged
// `ardhan` as a word of its own: not `.ardhan/` (a path), not `agent-ardhan`, but `/usr/bin/ardhan` and `bin/ardhan.mjs`
const ARDHAN_WORD = /(?<![\w.-])ardhan(?:\.mjs)?(?=[\s'"]|$)/g
// In text the parser cannot read, these count anywhere after `ardhan` on its line; `run`, `ticket`, `audit`, `resolve` and
// `resume` only as the command itself: `ardhan plan \"npm run x\"` is a plan
const ANYWHERE = /(?<![\w-])(approve|ship|review-post|resolve-push|self-fix|proof)(?![\w-])/
// `ui --until-stdin-ends` starts the board that takes decisions, and whoever starts it chooses its secret: never an agent
const DECIDING = /(?<![\w-])--until-stdin-ends(?![\w-])/
// interpreter code that loads the Orca worker gets a deciding board too, with a secret and a page of its own choosing
const WORKER = /hosts[\\/]+orca[\\/]+worker\.mjs/
const MAX_PROMPT = 2000 // stored prompt text: a yes is short (isApproval refuses over 400), the rest is not needed
/** The ardhan subcommands a tool call may run only after the user's own message allows it. */
const GUARDED_SUBS = new Set(['approve', 'ship', 'run', 'ticket', 'audit', 'resume', 'review-post', 'resolve', 'resolve-push', 'self-fix', 'proof'])
// Where the engine puts a run's worktree (engine.js worktree()): `<home>/worktrees/<repo>/…`, or `<repo>/.git/ardhan-wt/…`
// when the session is confined. The pattern also covers the default `~/.ardhan` and the old `~/.dsh/ardhan` homes.
const ARDHAN_WORKTREE = /[\\/]\.?ardhan[\\/]worktrees[\\/]|[\\/]ardhan-wt[\\/]/

/** Is `path` inside an Ardhan worktree: the patterns above, or anywhere under `<home>/worktrees` (a custom ARDHAN_HOME). */
function inWorktree(path, home) {
  if (ARDHAN_WORKTREE.test(path)) return true
  const roots = [join(home, 'worktrees')]
  try { roots.push(join(realpathSync(home), 'worktrees')) } catch { /* no home yet */ }
  return roots.some((root) => { const rel = relative(root, path); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) })
}

// The time the engine prepared what the user is asked to say yes to (ship preview, review draft): see onTool rule (b)
const PREPARED = { ship: 'shipPreparedAt', 'review-post': 'reviewPreparedAt' }

const fileOf = (home, dir, host, sessionId) =>
  join(home, dir, `${host}-${String(sessionId || 'default').replace(/[^\w.-]/g, '_')}.json`)

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true })
  atomicWrite(file, JSON.stringify(value))
}

/** The shell command of a tool call (string or argv array); '' for anything that is not a shell tool. */
function commandOf(payload) {
  if (!SHELL_TOOLS.has(String(payload?.tool_name ?? '').toLowerCase())) return ''
  const c = payload.tool_input?.command ?? payload.tool_input?.cmd
  // an argv array becomes shell text; a word with spaces or shell characters is quoted so it stays one word
  return Array.isArray(c) ? c.map((w) => (/[\s'"`$;&|()<>\\]/.test(String(w)) ? `'${String(w).replace(/'/g, `'\\''`)}'` : String(w))).join(' ') : String(c ?? '')
}

/**
 * Splits shell text into commands, each an array of its words with the quotes taken off. A quoted string stays one word
 * (`"ardhan ship"` is one word, not two); `$( )` and backtick bodies are commands of their own; the body of a heredoc with
 * a quoted delimiter is kept on its command as `.heredoc` (data, unless that command runs it); a command after a single `|`
 * has `.pipedFrom`, the command before it.
 * shortcut: not a full shell parser (no aliases, variables or unquoted heredocs); where unsure it keeps the words, so it blocks.
 */
function shellCommands(text) {
  const cmds = []
  let unsure = false // the text uses quoting this parser does not read (`$'…'`) or ends inside a quote: its words cannot be trusted
  const run = (start, close) => {
    let cmd = []
    cmds.push(cmd)
    let word = null // null: no word open; '' : an empty quoted word
    let q = null
    let depth = 0
    const heredocs = [] // `<<'E'` seen on this line, each with the command that wrote it; the bodies start at the next newline
    let i = start
    let target = false // a redirect was seen: the next word is its file, not an argument
    const endWord = () => { if (word !== null) { if (!target) cmd.push(word); target = false } word = null }
    const endCmd = () => { endWord(); if (cmd.length) cmds.push((cmd = [])) }
    const flush = () => { endWord(); return i } // a `$( )` or backtick body ends here: its last word counts
    for (; i < text.length; i++) {
      const c = text[i]
      if (q === "'") { if (c === "'") q = null; else word += c; continue }
      if (c === '\\') { if (text[i + 1] !== '\n') word = (word ?? '') + (text[i + 1] ?? ''); i++; continue }
      if (c === '`' && close === '`') return flush()
      if (c === '`' || (c === '$' && text[i + 1] === '(')) { i = run(i + (c === '`' ? 1 : 2), c === '`' ? '`' : ')'); word ??= ''; continue }
      if (c === '$' && text[i + 1] === "'") unsure = true
      if (q === '"') { if (c === '"') q = null; else word += c; continue }
      if (c === "'" || c === '"') { q = c; word ??= ''; continue }
      const hd = c === '<' && text[i + 1] === '<' && text[i + 2] !== '<' ? /^<<-?\s*(?:'([^']*)'|"([^"]*)")/.exec(text.slice(i)) : null
      // the body belongs to the command that wrote `<<`, not to the one open at the newline (`bash <<'E'; ardhan plan x`)
      if (hd) { endWord(); heredocs.push({ delim: hd[1] ?? hd[2], owner: cmd }); i += hd[0].length - 1; continue }
      if (c === '<' && text[i + 1] === '<') cmd.inlineInput = true // an unquoted here-document or a here-string: its text stays in the command, not on it
      if (c === '\n') {
        endCmd()
        for (const { delim, owner } of heredocs.splice(0)) { // in the order written: each takes the lines up to the one that holds its delimiter
          if (i >= text.length) break
          for (let k = i + 1; ; ) {
            const e = text.indexOf('\n', k)
            const line = text.slice(k, e < 0 ? undefined : e)
            if (e < 0 || line.trim() === delim) {
              owner.heredoc = (owner.heredoc ?? '') + text.slice(i + 1, line.trim() === delim ? k : text.length)
              i = e < 0 ? text.length : e
              break
            }
            k = e + 1
          }
        }
        continue
      }
      if (c === '#' && word === null) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue } // an unquoted `#` at a word start: a comment to the line end, as in a shell
      if (/\s/.test(c)) { endWord(); continue }
      if (c === ')' && close === ')' && !depth) return flush()
      if (c === '(') depth++
      if (c === ')') depth = Math.max(0, depth - 1)
      if (c === '<' || c === '>') { // `ardhan ship>out`, `2>&1`: a redirect ends the word; a bare fd number before it is not an argument
        if (word !== null && /^\d+$/.test(word)) word = null
        endWord()
        if (text[i + 1] === '&') i++
        target = true
        continue
      }
      if (';&|()'.includes(c)) {
        endWord()
        const prev = cmd
        endCmd()
        if (c === '|' && text[i + 1] !== '|' && text[i - 1] !== '|' && prev.length) cmd.pipedFrom = prev
        continue
      }
      word = (word ?? '') + c
    }
    endWord()
    if (q) unsure = true
    return i
  }
  run(0, null)
  return Object.assign(cmds.filter((c) => c.length), { unsure })
}

const baseName = (w) => String(w ?? '').split(/[\\/]/).at(-1)

/** `resume` is guarded only when it may start an audit: every audit's id starts `A-audit-`, and an unread id may be one. */
const guards = (sub, id) => GUARDED_SUBS.has(sub) && (sub !== 'resume' || (id !== undefined && !/^A-(?!audit-)[\w-]+$/.test(id)))

/**
 * The text match, for code the parser cannot read (`-c '…'`, text piped into a shell): every `ardhan …` in it.
 * `interpreted`: the text is an interpreter's code, where naming the Orca worker counts as the deciding board.
 */
function textCalls(text, interpreted = false) {
  if (interpreted && WORKER.test(text)) return [{ sub: 'ui' }]
  const flat = text.replace(/\\\r?\n/g, '') // a backslash-newline continues the line
  return [...flat.matchAll(ARDHAN_WORD)].flatMap((m) => {
    const line = flat.slice(m.index + m[0].length).split('\n')[0].replace(/^["']/, '') // the quote that closes `"ardhan"`
    if (DECIDING.test(line)) return [{ sub: 'ui' }]
    const words = /^\s*[;&|()]/.test(line) ? [] : (shellCommands(line)[0] ?? [])
    const at = commandAt(words)
    const named = /^[\w-]*/.exec(words[at] ?? '')[0] // `audit)"`: the word without the code around it
    const loose = GUARDED_SUBS.has(named) ? null : ANYWHERE.exec(line)
    const sub = loose?.[1] ?? named
    const id = sub === 'resume' ? positional(words.slice(at + 1))?.replace(/['")\]}]+$/, '') : undefined
    if (!guards(sub, id)) return []
    const after = line.slice(loose?.index ?? line.indexOf(sub)).split(/[;&|)`]/)[0]
    // noAuto stays false (fail closed): without the parsed words a `--no-auto` may be a comment or another flag's value
    return [{ sub, id: ['run', 'ticket', 'audit', 'resolve'].includes(sub) ? undefined : /\bA-[\w-]+/.exec(after)?.[0], noAuto: false }]
  })
}

/** What the text would run: the parsed commands, else (a parser miss on odd quoting) the text match. */
const callsIn = (text, depth) => { const c = guardedIn(text, depth + 1); return c.length ? c : textCalls(text) }

/**
 * Every `ardhan [--flag [value]]… approve|ship` (also `node …/ardhan.mjs approve`) that the command would run, as
 * `{sub, id}`. Only a command's executable counts (after env assignments and prefixes like `sudo`, `env`, `then`): a
 * quoted `"ardhan ship"` in an echo or a commit message is text, and so is `echo ardhan ship`. `ship-preview` is not a
 * match. Code that a shell, `eval` or an interpreter runs is looked into: its `-c`/`-e` argument, a heredoc body, and
 * the text piped into it.
 * shortcut: no `php -r`; reads the command text only; a determined agent can call the engine another way. It stops mistakes and prompt injection.
 */
function guardedIn(command, depth = 0, cmds = shellCommands(command)) {
  const calls = []
  if (depth > 5) return calls
  let open // the command being read: it is marked `parsed` once it gave a call, so guardedCalls scans only the others
  const close = () => { if (open && calls.length > open.n) open.words.parsed = true }
  for (const words of cmds) {
    close()
    open = { words, n: calls.length }
    let i = 0
    let prefixed = false
    while (i < words.length && (/^\w+=/.test(words[i]) || PREFIXES.has(baseName(words[i])))) { prefixed ||= !/^\w+=/.test(words[i]); i++ }
    // `sudo -u root ardhan …`: after a prefix, an option's value may come before the executable, so look for the first known one
    const known = (w) => /^(?:ardhan|ardhan\.mjs|eval|su|runuser)$/.test(baseName(w)) || SHELLS.has(baseName(w)) || INTERPRETERS.test(baseName(w))
    const skippedFrom = i
    if (prefixed) while (i < words.length && !known(words[i])) i++
    // a skipped word that holds a command (`env -S 'ardhan ship …' ardhan plan`) means the `ardhan` found later is not the executable
    const ambiguous = words.slice(skippedFrom, i).some((w) => /\s|\$|`|^-[a-zA-Z]*S|^--split/.test(w))
    // only a prefix that passes its arguments through unchanged (`timeout`, `env`, `nice`, `nohup`, a shell keyword) leaves
    // the goal as data. find -exec, xargs and watch (no -x) run their words through a shell again; sudo, exec, … are not trusted either (shortcut: fail closed, widen PASS_THROUGH if it blocks a real plan).
    const replays = words.slice(0, i).some((w) => PREFIXES.has(baseName(w)) && !PASS_THROUGH.has(baseName(w)))
    if (i >= words.length) continue
    let name = baseName(words[i])
    if (name === 'eval') { calls.push(...callsIn(words.slice(i + 1).join(' '), depth)); continue }
    if (name === 'su' || name === 'runuser') { // `su -c "cmd" user`, `su root -c cmd`: -c takes shell code like a shell's
      const c = words.findIndex((w, k) => k > i && /^-[a-zA-Z]*c$/.test(w))
      if (c > 0) calls.push(...callsIn(words[c + 1] ?? '', depth))
      continue
    }
    if (SHELLS.has(name) || INTERPRETERS.test(name)) {
      const shell = SHELLS.has(name)
      let j = i + 1
      let flagged = false
      for (; words[j]?.startsWith('-'); j++) { // any flags, then the code of -c / -e
        if (shell ? /^-[a-zA-Z]*c[a-zA-Z]*$/.test(words[j]) : /^(?:-[a-zA-Z]*[ceE]|-p|--eval|--print)$/.test(words[j])) { flagged = true; break }
        if (!shell && /^--(?:eval|print)=/.test(words[j]) && WORKER.test(words[j])) calls.push({ sub: 'ui' })
      }
      // `node -c file` checks the file's syntax and runs nothing, so its argument is not code
      if (flagged) { calls.push(...(shell ? callsIn(words[j + 1] ?? '', depth) : textCalls(words[j + 1] ?? '', !(name.startsWith('node') && words[j] === '-c')))); continue }
      if ((name === 'node' || name === 'nodejs' || name === 'bun' || name === 'deno') && baseName(words[j]) === 'ardhan.mjs') {
        i = j; name = 'ardhan.mjs' // `node …/ardhan.mjs approve`: a script file, so a pipe or heredoc is its data
      } else {
        // no code argument: a shell or interpreter reads its script from a heredoc or a pipe
        const from = words.pipedFrom
        const via = [words.heredoc, from && `${from.join(' ')}\n${from.heredoc ?? ''}`].filter(Boolean)
        for (const text of via) calls.push(...(shell ? callsIn(text, depth) : textCalls(text, true)))
        if (!shell && words.inlineInput && WORKER.test(command)) calls.push({ sub: 'ui' })
        continue
      }
    }
    if (name === 'ardhan' || name === 'ardhan.mjs') {
      const j = i + 1 + commandAt(words.slice(i + 1))
      // after a `--` every word is text, except for `ui`: it takes none, and a flag before the `--` may take it as its value
      const end = words[j] === 'ui' ? -1 : words.indexOf('--', i + 1)
      if (words.slice(i + 1, end < 0 ? words.length : end).some((w) => /^--until-stdin-ends(=|$)/.test(w))) { calls.push({ sub: 'ui' }); continue }
      const rest = words.slice(j + 1)
      const fed = words.slice(0, i).some((w) => baseName(w) === 'xargs') // the id may come from stdin: unread, like `$RUN`
      if (guards(words[j], positional(rest) ?? (fed ? '$stdin' : undefined))) calls.push({ sub: words[j], id: positional(rest), noAuto: noAutoOf(rest) })
      // another plain subcommand name (`plan "…ship…"`): its words, heredoc and pipe are data, not a call. A computed or
      // odd word (`--a.b`, `{}`), an unreadable parse, an ambiguous prefix or a find/xargs prefix stays with the text fallback.
      else if (/^[a-z][a-z-]*$/.test(words[j] ?? '') && !replays && !cmds.unsure && !ambiguous) words.plain = true
    }
  }
  close()
  return calls
}

/**
 * A command that only prints, reads or records data and never runs its arguments: `echo`, `printf`, `cat`, `grep` and
 * similar, git subcommands that do not run code (no `git -c`, no aliases), and `gh pr|issue` with nothing before it (their title and body are text). Its words may mention ardhan freely.
 */
const DATA_ONLY = new Set(['echo', 'printf', 'cat', 'cd', 'true', ':', 'grep', 'rg', 'ls', 'head', 'tail', 'wc'])
const GIT_DATA = new Set(['add', 'commit', 'tag', 'status', 'diff', 'log', 'show', 'stash', 'restore', 'checkout', 'switch', 'mv', 'rm', 'branch', 'fetch', 'push', 'reset', 'rev-parse', 'grep'])
function dataOnly(words) {
  let i = 0
  while (/^\w+=/.test(words[i] ?? '')) i++
  const name = baseName(words[i])
  return DATA_ONLY.has(name) || (name === 'git' && GIT_DATA.has(words[i + 1] ?? '')) || (words[0] === 'gh' && ['pr', 'issue'].includes(words[1]))
}

/**
 * Fail closed, one command at a time: the parsed calls; else, for each command that is not data only, any text in it
 * (its words, its heredoc, and what is piped into it) that reads `ardhan … approve|ship`. A wrapper the parser does not
 * know is blocked instead of chased one by one, while `git commit -m "…ardhan ship…"` next to `npm test` is not. An
 * `ardhan` command that guardedIn resolved to another subcommand (`ardhan plan "…ship…"`) is data too. The two are
 * combined per command: a parsed `ardhan run` never hides a wrapped `ship` beside it.
 */
const guardedCalls = (payload) => {
  const command = commandOf(payload)
  const cmds = shellCommands(command)
  const parsed = guardedIn(command, 0, cmds)
  if (!cmds.length) return textCalls(command)
  return [...parsed, ...cmds.filter((w) => !w.parsed && !dataOnly(w) && !w.plain).flatMap((w) => textCalls([w.join(' '), w.heredoc ?? '', w.pipedFrom?.join(' ') ?? '', w.pipedFrom?.heredoc ?? ''].join('\n')))]
}

/** The guarded subcommand (GUARDED_SUBS) this tool call runs, else null. The CLI fails closed on a crash only for these. */
export function guardedCommand(payload) {
  return guardedCalls(payload)[0]?.sub ?? null
}

// How the CLI's parseArgs reads words (it uses these two as well): which flags take the next word as their value
export const BOOL_FLAGS = new Set(['json', 'foreground', 'skip-plan', 'help', 'clear', 'dry-run', 'uninstall', 'no-auto', 'replace', 'no-reviewer', 'pause', 'until-stdin-ends', 'background'])
export const takesValue = (word) => word.startsWith('--') && !word.includes('=') && !BOOL_FLAGS.has(word.slice(2))
/** Where the first positional is (no flag, no flag's value): after `ardhan` the subcommand, after that the run id. */
function commandAt(words) {
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--') return i + 1 // a bare `--` ends the flags: the next word is a positional
    if (!words[i].startsWith('--')) return i
    if (takesValue(words[i])) i++
  }
  return words.length
}
const positional = (words) => words[commandAt(words)]

// Is --no-auto set the way parseArgs reads it: a standalone `--no-auto`, or `--no-auto=<non-empty>`; the last one wins.
// Another flag's value (`--note --no-auto`) is that flag's value, not this flag.
function noAutoOf(tokens) {
  let on = false
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '--') break // after a bare `--` every word is text (an answer such as "--no-auto is wrong")
    if (!tokens[i].startsWith('--')) continue
    const [k, v] = tokens[i].slice(2).split('=', 2)
    if (k === 'no-auto') on = v === undefined || v !== ''
    else if (takesValue(tokens[i])) i++
  }
  return on
}

/**
 * The human's message text of a prompt payload: Hermes `extra.user_message`, Claude Code and Codex `prompt`. Hermes sends a
 * list of content parts for an image or file turn: its text parts count, the rest does not. undefined = not a prompt payload.
 */
function promptText(payload) {
  const m = payload?.extra?.user_message ?? payload?.prompt
  if (m === undefined || m === null) return undefined
  if (typeof m === 'string') return m
  if (!Array.isArray(m)) return ''
  return m.map((p) => (typeof p === 'string' ? p : p?.type === 'text' || p?.type === 'input_text' ? String(p.text ?? '') : '')).filter(Boolean).join('\n')
}

// The user calls Ardhan by name in plain words. Not a path, a file or another name (`~/.ardhan`, `ardhan.mjs`, `ardhan-run-ops`),
// and not the typed `/ardhan`, which the host's own command handles.
const NAMES_ARDHAN = /(?<![\w./\\-])ardhan(?![\w/\\-]|\.\w)/i
const CALLED = '[ardhan] The user named Ardhan in this message. Load the `ardhan` skill now, before any other tool call, unless it is already loaded in this chat, and follow it. A code change they ask for here goes through `ardhan run`, a small one too; edit by hand only when they say so or Ardhan cannot run, and say that before the first edit. A question needs no run.'

/** The context line for a prompt that names Ardhan (Claude Code and Codex read this shape; the Hermes plugin unwraps it), else null. */
function calledHint(text) {
  // ARDHAN_ROLE: a run's own agent, whose brief starts with "You are Ardhan's ..."
  if (process.env.ARDHAN === 'off' || process.env.ARDHAN_ROLE || isGatewayNotice(text) || !NAMES_ARDHAN.test(text)) return null
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: CALLED } }
}

export async function onPrompt(payload, { host, home }) {
  const text = promptText(payload)
  if (text === undefined) return null
  // Every human turn replaces the record, a turn without text too: an earlier yes must not outlive a newer message.
  // A Hermes gateway notice is not a human turn: it must not replace the user's last words.
  if (!isGatewayNotice(text)) writeJson(fileOf(home, 'sessions', host, payload.session_id), { text: text.slice(0, MAX_PROMPT), at: Date.now() })
  const hint = calledHint(text)
  // Start point for this turn's automatic check; without it the first turn would only record one at its end.
  try {
    if (process.env.ARDHAN === 'off' || !payload.cwd || inWorktree(payload.cwd, home)) return hint
    const file = fileOf(home, 'loop', host, payload.session_id)
    const state = readJson(file) ?? {}
    if (state.base) return hint
    const run = nodeRunner()
    const repo = await toplevel(run, payload.cwd)
    if (!repo || inWorktree(repo, home)) return hint
    writeJson(file, { ...state, repo, base: await baseline(run, repo), rounds: 0 })
  } catch { /* the check records its own start point at the first stop */ }
  return hint
}

export async function onTool(payload, { host, home }) {
  const calls = guardedCalls(payload)
  if (!calls.length) return null
  // A preview run in the same command is shown only after this check: no yes can follow it. shortcut: plain text match, may over-block a quoted word.
  const text = commandOf(payload)
  const bundled = /(?<![\w-])ship-preview(?![\w-])/.test(text)
  const bundledReview = /(?<![\w-])review-preview(?![\w-])/.test(text) // the same for the review draft
  const bundledResolve = /(?<![\w-])resolve-preview(?![\w-])/.test(text) // and for a merge that waits for a push
  const bundledProof = /(?<![\w-])proof-preview(?![\w-])/.test(text) // and for the proof file
  const last = readJson(fileOf(home, 'sessions', host, payload.session_id))
  const store = new Store(home)
  // Every approve/ship in the command must pass on its own: a yes for one run is not a yes for another.
  const approved = []
  for (const { sub, id, noAuto } of calls) {
    // a self-fix approves and lands its own change: only Ardhan's executor starts it (self.js), never a chat agent
    if (sub === 'self-fix') return { decision: 'block', reason: '[ardhan] Not run: ardhan self-fix is started by Ardhan itself after a run ends. Use `ardhan self` to see Ardhan\'s own issues and fixes.' }
    if (sub === 'ui') return { decision: 'block', reason: '[ardhan] Not run: only the Orca plugin starts `ardhan ui --until-stdin-ends`, because whoever starts that board decides for the user on it. `ardhan ui` without the flag shows the board.' }
    if (sub === 'run' || sub === 'ticket') { // a spec with no open question starts without a yes: any user message in the session is the ask; --no-auto only plans
      if (noAuto || last?.text?.trim()) continue // a turn with no words (an image only) asks for nothing
      return { decision: 'block', reason: '[ardhan] Not run: ardhan run can start a run without a spec approval, so it needs a message from the user in this session (a plain request is enough). Add --no-auto (the spec then waits for their yes), or ask the user.' }
    }
    if (sub === 'audit' || sub === 'resume') { // a long, costly agent run the user asks for (a `resume` here may be an audit's)
      if (last?.text?.trim()) continue
      return { decision: 'block', reason: `[ardhan] Not run: ardhan ${sub}${sub === 'resume' ? ' of an audit' : ''} starts a long agent run over the whole codebase, so it needs a message from the user in this session (a plain request is enough). Ask the user.` }
    }
    if (sub === 'resolve') { // it pushes merge commits to the user's MR branches: only when the user's own last message asks to resolve
      if (last && /(?<![\w-])resolve(?![\w-])/i.test(last.text) && !/^\s*\/ardhan\s+(?!resolve\b)/i.test(last.text)) continue
      return { decision: 'block', reason: '[ardhan] Not run: ardhan resolve pushes merge commits to your MR branches, so it needs your own message asking for it (for example "/ardhan resolve"). Ask the user and wait for their own reply.' }
    }
    const what = { ship: 'shipped', 'review-post': 'posted', 'resolve-push': 'pushed', proof: 'attached' }[sub] ?? 'approved'
    const block = (reason) => ({ decision: 'block', reason: `[ardhan] Not ${what}: ${reason}. Ask the user and wait for their own reply.` })
    if (!last) return block('no message from you in this session')
    const run = id ? store.get(id) : store.list(50).find((r) => !['done', 'cancelled'].includes(r.stage) && !(sub === 'approve' && r.kind)) // approve: the CLI's own pick, an implementation run
    if (!run) return block(id ? `no run ${id}` : 'no active run')
    if (sub === 'ship' && bundled) return block('run ship-preview as its own command, show it to the user, and ship only after their yes')
    if (sub === 'review-post' && bundledReview) return block('run review-preview as its own command, show the draft to the user, and post only after their yes')
    if (sub === 'resolve-push' && bundledResolve) return block('run resolve-preview as its own command, show it to the user, and push only after their yes')
    if (sub === 'proof' && bundledProof) return block('run proof-preview as its own command, show it to the user, and attach the proof only after their yes')
    // Ship needs a yes after the push preview (set only by ship-preview), a review post after the draft (review-preview), a
    // resolve push after the waiting merge (resolve-preview), not after the spec.
    const SHOWN = { ship: ['shipShownAt', 'the push preview'], 'review-post': ['reviewShownAt', 'the review draft'], 'resolve-push': ['resolveShownAt', 'the merge that waits for a push'], proof: ['proofShownAt', 'the proof file'], approve: ['shownAt', 'the spec'] }
    // Rule (b), ship and review-post only: the engine prepared the preview/draft by itself (`<x>PreparedAt`, set again by every
    // later ship-preview, proof-report or READY), so one message after that which names this run's id and is a yes with the id
    // taken out (a run id may hold a deny word: `A-wait-1`) ships or posts it, with no `ship-preview` / `review-preview` of ours.
    const preparedAt = PREPARED[sub] && run[PREPARED[sub]]
    if (preparedAt && last.at > preparedAt && isNamedYes(last.text, run.id, { post: sub === 'review-post' })) continue
    const shownAt = run[SHOWN[sub][0]]
    if (!shownAt) return block(`I have not shown you ${SHOWN[sub][1]} yet`)
    if (!(last.at > shownAt)) return block('your last message was sent before I showed you this; please answer after reading it')
    // a spec's yes is the first line: more lines may follow ("I approve the spec 1 and 2\nfor spec 3, …"); the other steps judge it all
    if (!isApproval(sub === 'approve' ? firstLine(last.text) : last.text, { post: sub === 'review-post' })) return block(`your last message ("${last.text.slice(0, 80)}") is not a clear yes`)
    if (sub === 'approve') approved.push(run.id)
  }
  // The spec's approval carries the user's own words, taken from the message the hook just checked: the CLI uses these and
  // not a --quote the agent typed, so the note the implementer reads is never an agent's text.
  for (const id of approved) store.update(id, (r) => { r.approvalFrom = { quote: firstLine(last.text), note: noteOf(last.text) } })
  return null
}

export async function onStop(payload, { host, home }) {
  if (process.env.ARDHAN === 'off') return null
  if (payload?.stop_hook_active || Number(payload?.extra?.attempt) >= 3) return null // the host's own retry flag: let the turn end
  const cwd = payload?.cwd
  if (!cwd || inWorktree(cwd, home)) return null // a run's own worktree: the run checks it
  const run = nodeRunner()
  const repo = await toplevel(run, cwd)
  if (!repo || inWorktree(repo, home)) return null
  const file = fileOf(home, 'loop', host, payload.session_id)
  const state = readJson(file) ?? {}
  if (state.repo !== repo) Object.assign(state, { repo, base: undefined, rounds: 0 })
  const r = await evaluateStop({ run, repo, state })
  if (['pass', 'skip', 'gave-up'].includes(r.outcome)) state.base = await baseline(run, repo) // the next prompt starts here
  writeJson(file, state)
  return r.steer ? { decision: 'block', reason: r.steer } : null
}
