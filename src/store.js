// Ardhan's durable state: one JSON file per run under <dshHome>/ardhan/runs, plus a bounded in-memory event feed
// for the live view. Writes are atomic (tmp + rename; a rename a Windows lock refuses is retried).
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'

export const STAGES = ['plan', 'approve', 'implement', 'checks', 'review', 'repair', 'ready', 'ship', 'done']

export function ardhanHome() {
  return process.env.ARDHAN_HOME || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ardhan')
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
// What Windows returns for a file another process has open: the executor, `follow`, a hook or a virus scanner. Waiting clears it.
const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES'])
/** What an `update` callback returns to leave the record as it is: no write. */
export const SKIP_SAVE = Symbol('skip save')

export function atomicWrite(path, data) {
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, data)
  // Retry a locked rename for 3.3 s in all (10 ms doubling to 1 s); any other error, or a lock that stays, throws the first error.
  for (let tries = 0; ; tries++) {
    try { return renameSync(tmp, path) } catch (e) {
      if (!LOCKED.has(e.code) || tries >= 9) { rmSync(tmp, { force: true }); throw e }
      sleepSync(Math.min(10 * 2 ** tries, 1000))
    }
  }
}

export class Store {
  constructor(root = ardhanHome()) {
    this.root = root
    this.runsDir = join(root, 'runs')
    mkdirSync(this.runsDir, { recursive: true })
    /** live feed: { seq, at, runId?, sessionId?, type, ... } */
    this.events = []
    this.seq = 0
    this.listeners = new Set()
    this.held = new Set() // run locks this process holds (see lock)
  }

  /**
   * A run id a human can type: `A-<name>` (name = ticket key or project, see runName), then `A-<name>-2`, `-3`, ...
   * The id is reserved by creating its file exclusively (content `null`, which get/list skip until the run is saved),
   * so two plans started at once never get the same id.
   */
  newRunId(name) {
    const base = `A-${String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'run'}`
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`
      try { writeFileSync(this.path(id), 'null', { flag: 'wx' }); return id } catch (e) { if (e.code !== 'EEXIST') throw e }
    }
  }

  path(id) {
    if (!/^A-[\w-]+$/.test(id)) throw new Error(`bad run id ${id}`)
    return join(this.runsDir, `${id}.json`)
  }

  get(id) {
    try { return JSON.parse(readFileSync(this.path(id), 'utf8')) } catch { return undefined }
  }

  save(run) {
    run.updatedAt = Date.now()
    atomicWrite(this.path(run.id), JSON.stringify(run, null, 2))
    this.emit({ type: 'run', runId: run.id, run: summary(run) })
    return run
  }

  /**
   * Read, change, save. The executor, `follow`, `stop` and the hooks are separate processes writing the same run file, so the
   * read-modify-write holds `<run>.json.lock` (taken with `wx`): without it a late write of one drops a field the other just saved.
   * When `fn` returns SKIP_SAVE nothing is written (no file, no `updatedAt`, no event) and the record as read comes back.
   */
  update(id, fn) {
    const release = this.lock(id)
    try {
      const run = this.get(id)
      if (!run) throw new Error(`no run ${id}`)
      if (fn(run) === SKIP_SAVE) return run
      return this.save(run)
    } finally { release() }
  }

  /** shortcut: gives up after 10 s and goes on unlocked (as before the lock), a lock older than 5 s is taken over; a lock service if updates ever take longer. */
  lock(id) {
    const file = `${this.path(id)}.lock`
    if (this.held.has(file)) return () => {} // an event listener updating the run from inside an update of it
    for (let waited = 0; ; waited += 2) {
      try { writeFileSync(file, String(process.pid), { flag: 'wx' }); this.held.add(file); return () => { this.held.delete(file); rmSync(file, { force: true }) } } catch (e) {
        if (e.code !== 'EEXIST') return () => {}
        try { if (Date.now() - statSync(file).mtimeMs > 5000) rmSync(file, { force: true }) } catch { /* released meanwhile */ }
        if (waited >= 10_000) return () => {}
        sleepSync(2)
      }
    }
  }

  list(limit = 30) {
    if (!existsSync(this.runsDir)) return []
    return readdirSync(this.runsDir).filter((f) => f.endsWith('.json'))
      .map((f) => { try { return JSON.parse(readFileSync(join(this.runsDir, f), 'utf8')) } catch { return null } })
      .filter(Boolean).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
  }

  /** The newest run of a session that is not finished. */
  activeFor(sessionId) {
    return this.list(50).find((r) => r.sessionId === sessionId && !['done', 'cancelled'].includes(r.stage))
  }

  emit(event) {
    const e = { seq: ++this.seq, at: Date.now(), ...event }
    this.events.push(e)
    if (this.events.length > 2000) this.events.splice(0, this.events.length - 2000)
    for (const l of this.listeners) { try { l(e) } catch { /* a listener never breaks the run */ } }
    return e
  }

  since(seq) { return this.events.filter((e) => e.seq > seq) }
}

/**
 * The spec's `## Acceptance criteria` list as [{id, text, status:'pending'}]; a line without an `ACn:` prefix is numbered by position.
 * `full`: the text is the criterion's whole text, its indented sub-bullet lines included (no 300 character cut), for a reader that judges it.
 */
export function parseCriteria(specText, { full = false } = {}) {
  const section = String(specText ?? '').split(/^## Acceptance criteria[^\n]*\n/m)[1]?.split(/^## /m)[0] ?? ''
  const out = []
  for (const line of section.split(/\r?\n/)) {
    const m = /^\s*[-*]\s*\[[ xX]\]\s*(?:(AC\d+)\s*[:.)-]\s*)?(\S.*)$/i.exec(line)
    if (m) out.push({ id: m[1]?.toUpperCase() ?? `AC${out.length + 1}`, text: full ? m[2].trim() : m[2].trim().slice(0, 300), status: 'pending' })
    else if (full && out.length && line.trim()) out[out.length - 1].text += `\n${line.trimEnd()}`
  }
  return out
}

/**
 * The fenced-block state after `line` (CommonMark): `fence` is the open marker (null outside a block); `marker` is true when the line
 * itself opens or closes one. A fence opens with 3+ backticks or tildes (a backtick fence's info text holds no backtick) and closes
 * only on a marker of the same character, at least as long, followed by nothing but blanks: "```js" inside a block is text.
 */
function fenceStep(line, fence) {
  const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!fence) return f && !(f[1][0] === '`' && f[2].includes('`')) ? { fence: f[1], marker: true } : { fence, marker: false }
  return f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim() ? { fence: null, marker: true } : { fence, marker: false }
}

// The section is exactly `## Real test`, outside code fences: `## Real test examples` or a fenced example is no test section.
// → { parts: the text cut into line, line break, line, …; at: the indexes in `parts` of the section's lines }
function realTestLines(specText) {
  const parts = String(specText ?? '').split(/(\r?\n)/)
  const at = []
  let fence = null
  let inside = false
  for (let i = 0; i < parts.length; i += 2) {
    const step = fenceStep(parts[i], fence)
    fence = step.fence
    if (step.marker || fence) continue
    if (/^## /.test(parts[i])) inside = /^## Real test\s*$/i.test(parts[i])
    else if (inside) at.push(i)
  }
  return { parts, at }
}

const REAL_TEST_CASE = /^\s*[-*]\s*(AC\d+)\s*·\s*(.+?)\s*·\s*input:\s*(.*?)\s*·\s*expected:\s*(\S.*)$/i

/**
 * The spec's `## Real test` cases, in order: `- AC1 · <surface> · input: … · expected: …` bullets under `### <flow>` headings
 * (a bullet before any heading is in the flow "Real test"). Each is { id: 'AC1', n, key: 'AC1#2', flow, surface, input, expected },
 * `n` counting the cases of that AC from 1, plus `viewport: { width, height }` when the surface holds a `<w>x<h>` size (the first one)
 * and `also: ['AC2']` when the case proves more criteria (see oneCriterionPerCase).
 * An indented line goes on the expected text; a bullet of another shape is no case (checkRealTestSection refuses it in a new spec).
 */
export function realTestCases(specText) {
  const { parts, at } = realTestLines(specText)
  const out = []
  const count = {}
  let flow = 'Real test'
  for (const line of at.map((i) => parts[i])) {
    const h = /^###\s+(\S.*?)\s*$/.exec(line)
    if (h) { flow = h[1]; continue }
    const m = REAL_TEST_CASE.exec(line)
    if (m) {
      const id = m[1].toUpperCase()
      count[id] = (count[id] ?? 0) + 1
      const size = /\b(\d{2,4})x(\d{2,4})\b/.exec(m[2])
      const also = /\(also proves (AC\d+(?:, AC\d+)*)\)$/.exec(m[4].trim())?.[1].split(', ')
      out.push({ id, n: count[id], key: `${id}#${count[id]}`, flow, surface: m[2], input: m[3], expected: m[4].trim(), ...(size && { viewport: { width: +size[1], height: +size[2] } }), ...(also && { also }) })
    } else if (/^\s+\S/.test(line) && out.length && !/^\s*[-*]\s/.test(line)) out.at(-1).expected += ` ${line.trim()}`
  }
  return out
}

/**
 * The spec text with each real-test bullet that names several criteria (`- AC5, AC7 · …`, `AC5/AC7`, `AC5 and AC7`, `AC5–AC7`) written
 * under the first one, with `(also proves AC7)` at the end of its expected text. Done where the spec is made, before the sha, and not in
 * realTestCases: a run already going keeps the case keys its proof is stored under.
 */
function oneCriterionPerCase(specText) {
  const { parts, at } = realTestLines(specText)
  for (const i of at) {
    const m = /^(\s*[-*]\s*)(AC\d+(?:\s*(?:[,/+&–—-]|and)\s*AC\d+)+)(\s*·.*\S)\s*$/i.exec(parts[i])
    if (!m) continue
    const ids = []
    for (const [, sep, digits] of m[2].matchAll(/([,/+&–—-]|and)?\s*AC(\d+)/gi)) {
      const from = /[–—-]/.test(sep ?? '') && +digits - ids.at(-1) < 50 ? ids.at(-1) + 1 : +digits // `AC5–AC7` names AC6 too
      for (let n = from; n <= +digits; n += 1) ids.push(n)
    }
    const [first, ...also] = [...new Set(ids)].map((n) => `AC${n}`)
    const line = `${m[1]}${first}${m[3]}`
    if (REAL_TEST_CASE.test(line)) parts[i] = also.length ? `${line} (also proves ${also.join(', ')})` : line
  }
  return parts.join('')
}

/** The lines of the spec's `## Regression test` section (exact heading, outside code fences); null without the section. */
function regressionLines(specText) {
  let fence = null
  let inside = false
  let lines = null
  for (const line of String(specText ?? '').split(/\r?\n/)) {
    const step = fenceStep(line, fence)
    fence = step.fence
    if (step.marker || fence) continue
    if (/^## /.test(line)) {
      inside = /^## Regression test\s*$/i.test(line)
      if (inside) lines ??= []
    } else if (inside) lines.push(line)
  }
  return lines
}
const regressionValues = (lines, key) => lines.filter((l) => new RegExp(`^\\s*[-*]\\s*${key}:`, 'i').test(l)).map((l) => l.replace(/^[^:]*:/, '').trim())
const unticked = (s) => s.replace(/^`(.+)`$/, '$1').trim()
const regressionFiles = (lines) => regressionValues(lines, 'Files').flatMap((v) => v.split(/\s*,\s*/)).map((f) => unticked(f.trim())).filter(Boolean)

/**
 * The spec's `## Regression test` section as `{ files, command }`, from its `- Files: a, b` and `- Command: <one command>` lines
 * (a bug fix's test, which the engine runs itself: loop.js regressionGate). null without the section. A section with no
 * command or no file reads as an empty `command` or `files`: checkRegressionSection refuses it at plan time.
 */
export function regressionTest(specText) {
  const lines = regressionLines(specText)
  if (!lines) return null
  return {
    files: regressionFiles(lines),
    command: regressionValues(lines, 'Command').map(unticked).find(Boolean) ?? '',
  }
}

/** The items of a spec section: one per bullet or numbered line (an indented line goes on the one before), a plain line is an item too; blank lines and a lone "none" are no item. */
function sectionItems(body) {
  const out = []
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*(?:[-*]|\d+[.)])\s+(\S.*)$/.exec(line)
    if (m) out.push({ lines: [line], text: m[1].trim() })
    else if (/^\s+\S/.test(line) && out.length) { out.at(-1).lines.push(line); out.at(-1).text += ` ${line.trim()}` }
    else if (line.trim()) out.push({ lines: [line], text: line.trim() })
  }
  return out.filter((it) => !/^\(?(?:none|n\/a|nil)\.?\)?$/i.test(it.text))
}

// A source is a file:line, a repo-relative path (a slash, a file name with an extension, or a well-known root file such as
// Dockerfile), `ticket`, `goal` (what the run's goal says in words, the user's DECIDED answers included) or a run id `A-…`. Absolute paths, `..`, `~` and URLs are not repo paths.
// shortcut: only the shape is checked, not that the file or line exists; check it against the repo if planners start faking sources.
const ROOT_FILES = new Set(['Dockerfile', 'Makefile', 'Jenkinsfile', 'Procfile', 'Gemfile', 'Rakefile', 'Vagrantfile', 'Brewfile', 'Justfile', 'LICENSE', 'CODEOWNERS'])
function repoPath(p, { line = false } = {}) {
  const segs = p.replace(/^\.\//, '').split('/')
  const dir = segs.length > 1 && segs.at(-1) === '' // `docs/`
  if (dir) segs.pop()
  if (!segs.length || !segs.every((s) => /^[\w@+.-]+$/.test(s) && s !== '.' && s !== '..')) return false
  if (segs.length > 1 || dir) return !(dir && line)
  return line || ROOT_FILES.has(segs[0]) || /^[\w@+-][\w@+.-]*\.\w+$|^\.[\w@+-][\w@+.-]*$/.test(segs[0])
}
const validSource = (s) => {
  if (/^(?:none|n\/a|nil|tbd|unknown)$/i.test(s)) return false
  if (/^(?:\.\/?|repo root)$/i.test(s)) return true // the repo root itself: a fact about what is or is not there
  const m = /^(.+):\d+(?:-\d+)?$/.exec(s)
  return m ? repoPath(m[1], { line: true }) : repoPath(s) || /^ticket(?:\s+(?:#\d+|comment(?:\s+#?\d+)?))?$/i.test(s) || /^goal$/i.test(s) || /^A-[\w-]+$/.test(s)
}

/** `{ text, source }` of an assumption line `<text> — source: <…>`; undefined when it has no source or one of another shape. */
function assumptionOf(line) {
  const m = /^(.+?)\s*(?:—|–|--?)\s*source:\s*(.*)$/i.exec(line)
  if (!m) return undefined
  const source = m[2].trim().replace(/(?<=[^.])\.$/, '').replaceAll('`', '') // a closing full stop, never one of `..`
  const each = source.split(/\s*[,;]\s*/).map((p) => p.replace(/^[(\[]+|[)\]]+$/g, '').trim())
  return each.every(validSource) ? { text: m[1].trim(), source } : undefined
}

/** The text cut into [preamble, `## ` section, …]; a `## ` line inside a fenced block (``` or ~~~) starts no section. Joined, the parts are the text. */
function sectionParts(text) {
  const parts = ['']
  let fence = null
  for (const line of text.split(/(?<=\n)/)) {
    const f = /^\s*(```+|~~~+)/.exec(line)?.[1]
    if (f && !fence) fence = f[0]
    else if (f && f[0] === fence) fence = null
    if (!fence && !f && /^## /.test(line)) parts.push('')
    parts[parts.length - 1] += line
  }
  return parts
}

/** Asked when a risky or larger plan decides no edge case. */
export const EDGE_CASES_QUESTION = 'The plan names no edge cases (a retry, an edit while saving, a limit). What must happen in them, or does none apply?'

/** Does the spec decide edge cases: a `## Edge cases` section with an item other than `none: <why>`? */
export const hasEdgeCases = (specText) => sectionParts(String(specText ?? '')).some((p) => /^## +Edge cases[ \t]*:?[ \t]*\n/i.test(p) && sectionItems(p.replace(/^[^\n]*\n/, '')).some((it) => !/^none\b/i.test(it.text)))

/**
 * The spec's `## Assumptions` and `## Open questions` sections. An assumption keeps its place only with a source
 * (`— source: <…>`, see assumptionOf); a line with none, or one of another shape, moves into Open questions and the text is
 * rewritten (so the caller hashes the rewritten text). Only the exact heading counts (`## Open questions policy` is another
 * section), never one inside a fenced block; a section written twice is read in full. The text also has one criterion per real-test
 * case (oneCriterionPerCase). `needEdgeCases`: a spec whose `## Edge cases` is missing or empty gets EDGE_CASES_QUESTION, so it waits for the
 * user instead of starting; `- none: <why>` is an answer.
 * Returns `{ text, assumptions: [{ text, source }], questions: [string] }`.
 */
export function specSections(specText, { needEdgeCases = false } = {}) {
  const text = oneCriterionPerCase(typeof specText === 'string' ? specText : '')
  const parts = sectionParts(text)
  const named = (name) => parts.flatMap((p, i) => (new RegExp(`^## +${name}[ \\t]*(?:\\([^)\\n]*\\))?[ \\t]*:?[ \\t]*(?:\\n|$)`, 'i').test(p) ? [i] : []))
  const body = (part) => part.replace(/^[^\n]*\n?/, '')
  const block = (head, lines) => `${head}\n${lines.join('\n')}\n\n`
  const head = (part) => part.split('\n')[0]
  const as = named('Assumptions')
  const qs = named('Open questions')
  const items = as.map((i) => sectionItems(body(parts[i])))
  const kept = items.map((list) => list.filter((it) => assumptionOf(it.text)))
  const moved = items.flat().filter((it) => !assumptionOf(it.text)).map((it) => `- Confirm or correct: ${it.text.replace(/\s*(?:—|–|--?)\s*source:.*$/i, '')}`) // the bad source tail is dropped: it reads as a question
  if (needEdgeCases && !text.includes(EDGE_CASES_QUESTION) && !named('Edge cases').some((i) => sectionItems(body(parts[i])).length)) moved.push(`- ${EDGE_CASES_QUESTION}`)
  if (!moved.length) {
    return { text, assumptions: kept.flat().map((it) => assumptionOf(it.text)), questions: qs.flatMap((i) => sectionItems(body(parts[i])).map((it) => it.text)) }
  }
  as.forEach((i, k) => { parts[i] = kept[k].length ? block(head(parts[i]), kept[k].flatMap((it) => it.lines)) : '' })
  if (qs.length) parts[qs[0]] = block(head(parts[qs[0]]), [...sectionItems(body(parts[qs[0]])).flatMap((it) => it.lines), ...moved])
  else { // right after Assumptions (or where it was), else at the end
    const at = as.length ? as[0] + 1 : parts.length
    if (parts[at - 1] && !parts[at - 1].endsWith('\n')) parts[at - 1] += '\n'
    parts.splice(at, 0, block('## Open questions', moved))
  }
  const out = parts.join('')
  return specSections(/\n\n$/.test(text) ? out : out.replace(/\n+$/, '\n'))
}

/** The optional `- <key>: <value>` line of the spec's `## Scope`, as written (one pair of backticks around it is dropped); undefined without one. */
const scopeLine = (specText, key) => {
  const section = String(specText ?? '').split(/^## Scope[^\n]*\n/m)[1]?.split(/^## /m)[0] ?? ''
  return new RegExp(`^- ${key}:[ \\t]*(\\S+)`, 'm').exec(section)?.[1]?.replace(/^`(.+)`$/, '$1')
}

/** The optional `- Base: <branch | !N>` line of the spec's `## Scope`: where the new branch starts and the MR target. */
export const parseBase = (specText) => scopeLine(specText, 'Base')

/** The optional `- Branch: <branch | !N>` line of the spec's `## Scope`: an existing MR branch to continue instead of a new one. */
export const parseBranch = (specText) => scopeLine(specText, 'Branch')

/**
 * A branch name that is safe in a git command and that git accepts: letters, digits, `.`, `_`, `/`, `-`; no leading `-`;
 * no `..`; no empty component (`//`, a leading or trailing `/`), no component that starts with `.` or ends with `.lock`; no trailing `.`.
 * The one rule for a branch name in the spec and in the engine's git calls.
 */
export const isBranchName = (name) => typeof name === 'string' && /^[A-Za-z0-9._/-]+$/.test(name) && !name.startsWith('-') && !name.includes('..') && !name.endsWith('.')
  && name.split('/').every((c) => c && !c.startsWith('.') && !c.endsWith('.lock'))

/**
 * Refuse a spec whose `- Base:` or `- Branch:` is neither a git branch name nor `!N`: throws one error that lists every
 * bad line. Run where the spec is made, so a bad ref never reaches approval. Whether the branch or MR exists is not checked here.
 */
export function checkSpecRefs(specText) {
  const problems = []
  for (const [key, value] of [['Base', parseBase(specText)], ['Branch', parseBranch(specText)]]) {
    if (value === undefined || /^!\d+$/.test(value) || isBranchName(value)) continue
    const hint = /^#\d+$/.test(value) ? `; write !${value.slice(1)}, not ${value}` : ''
    problems.push(`${key} ${JSON.stringify(value)}: use a branch name as it is on origin, or !N for an MR (!27 also for a GitHub PR)${hint}`)
  }
  if (problems.length) throw new Error(`the spec's Base or Branch is not a git ref:\n- ${problems.join('\n- ')}`)
}

/**
 * Refuse a spec whose `## Regression test` has no `- Command:`, no `- Files:`, or a file that is not a repo-relative path (absolute,
 * with `..`, a folder): throws one error that names every bad line. Run beside checkSpecRefs, so it never reaches approval.
 */
export function checkRegressionSection(specText) {
  const lines = regressionLines(specText)
  if (!lines) return
  const { files, command } = regressionTest(specText)
  const problems = []
  const commandLines = lines.filter((l) => /^\s*[-*]\s*Command:/i.test(l))
  if (!command) problems.push(commandLines.length ? `${JSON.stringify(commandLines[0].trim())}: the command is empty` : 'no "- Command: <one test command>" line')
  if (!files.length) problems.push('no "- Files: <test file, …>" line')
  for (const line of lines.filter((l) => /^\s*[-*]\s*Files:/i.test(l))) {
    for (const p of regressionFiles([line])) {
      if (!(repoPath(p) && !p.endsWith('/')) || p.split('/').some((c) => c.toLowerCase() === '.git')) problems.push(`${JSON.stringify(line.trim())}: ${JSON.stringify(p)} is not a file path inside the repo (no absolute path, no "..", no folder, no .git)`)
    }
  }
  if (problems.length) throw new Error(`the spec's "## Regression test" section is not usable:\n- ${problems.join('\n- ')}`)
}

/**
 * Refuse a spec whose `## Real test` has a list item that realTestCases does not read as a case (no AC id first, no `input:` or
 * `expected:`, a nested bullet): the tester would never see it, and the run could turn READY without it. A lone "none" is fine.
 */
export function checkRealTestSection(specText) {
  const { parts, at } = realTestLines(specText)
  const bad = at.map((i) => parts[i]).filter((l) => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(l) && !REAL_TEST_CASE.test(l) && !/^\s*[-*]\s+\(?(?:none|n\/a|nil)\.?\)?\s*$/i.test(l))
  if (bad.length) throw new Error(`the spec's "## Real test" section has ${bad.length} list item(s) the tester would never run. Write each case on one line as "- AC1 · <surface> · input: … · expected: …", and anything else without a bullet:\n- ${bad.map((l) => JSON.stringify(l.trim().slice(0, 100))).join('\n- ')}`)
}

/** The checks a spec must pass before it is shown for approval, wherever it comes from (the planner, a spec file): throws one error naming every bad line. */
export function checkSpec(specText) {
  checkSpecRefs(specText)
  checkRegressionSection(specText)
  checkRealTestSection(specText)
}

/**
 * What the engine found for a regression test (`run.regression`), in words: the end of the reviewer line and of the MR line. One bounded
 * line. With `head` (the commit the reader is about to see or ship) a verdict about another commit says so instead of vouching for it.
 */
export function regressionText(r, head) {
  const h10 = (c) => String(c).slice(0, 10)
  if (head && r.head && head !== r.head) return `not checked on this head ${h10(head)}: the test ran on ${h10(r.head)}`
  if (r.ok === true) return `fails on base ${h10(r.base)}, passes on head ${h10(r.head)}`
  const reason = String(r.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  return r.ok === null ? `not checked on base (${reason})` : reason
}

const TODO_STATUS = ['pending', 'in_progress', 'completed']
/** A todo_write call's arguments (JSON string or object) as [{content, status}], at most 50; [] on anything else. */
export function normalizeTodos(args) {
  try {
    const a = typeof args === 'string' ? JSON.parse(args) : args
    const list = Array.isArray(a) ? a : a?.todos
    if (!Array.isArray(list)) return []
    return list.filter((t) => typeof t?.content === 'string' && t.content.trim())
      .slice(0, 50).map((t) => ({ ...(t.id != null && { id: String(t.id).slice(0, 40) }), content: t.content.trim().slice(0, 300), status: TODO_STATUS.includes(t.status) ? t.status : 'pending' }))
  } catch { return [] }
}

/**
 * An agent's todo list after one more todo call: the new list, or with `merge` (Hermes `todo_list`) the old one with the items of the
 * same id changed and new ones added. A cancelled item leaves the list; a call that only reads, or a malformed one, changes nothing.
 */
export function mergeTodos(prev = [], input) {
  if (!Array.isArray(input?.todos)) return prev
  const sent = input.todos.filter((t) => t && typeof t === 'object')
  if (!input.merge) return normalizeTodos({ todos: sent.filter((t) => t.status !== 'cancelled') })
  const byId = new Map(prev.map((t, i) => [t.id ?? `#${i}`, t]))
  for (const t of sent) {
    if (t.id == null) continue
    const id = String(t.id).slice(0, 40)
    if (t.status === 'cancelled') byId.delete(id)
    else byId.set(id, { ...byId.get(id), ...t, id })
  }
  return normalizeTodos({ todos: [...byId.values()] })
}

/** The spec item a todo is about, from its text or its id: `AC1`, a real-test case `AC1#2`, a task's Done-when line `T1.2`; undefined for any other step. */
export const todoItem = (t) => /\b(?:AC\d+(?:#\d+)?|T\d+\.\d+)(?![\w#.]*\d)/i.exec(`${t?.content ?? ''} ${t?.id ?? ''}`)?.[0].toUpperCase()

/** Why a run is blocked, in words, by `blocked.reason`. */
export const BLOCKED = {
  needs_info: 'it needs an answer from you', time_budget: 'it ran out of time', repair_limit: 'the repairs did not fix it',
  repeated_failure: 'the same problem kept coming back', no_progress: 'the repairs changed nothing', disputed: 'the repairer says the finding is wrong', no_change: 'nothing was changed',
  audit_failed: 'the audit did not finish', no_report: 'the audit wrote no report', bad_report: 'the audit report cannot be read', no_claude_model: 'no Claude model for the audit',
  task_blocked: 'a part of the work could not finish', unverified: 'a reviewer did not answer', cleanup_failed: 'the clean-up failed',
  agent_failed: 'an agent failed', agent_stalled: 'an agent stalled', model_mismatch: 'the wrong model answered',
  base_failure: 'a check fails on the base commit too', check_config: 'a check cannot start', proof_unavailable: 'the real-test proof report could not be written', partial_work: 'the work of the stopped round is still uncommitted',
  repair_base_changed: 'the work changed while the repairers were busy, so not all of their work was merged',
  repair_unsaved: 'a repairer’s work could not be committed; it stays in its worktree',
  head_moved: 'the branch moved after it was checked',
}

/** Why a run is paused, in words. `until`: the reset time of a usage limit, as the view writes it. */
export const pauseText = (run, until = '') => ({ remote_diverged: run.paused?.detail, interrupted: 'its engine ended without a result (a crash or a restart)', user: 'paused by you' })[run.paused?.reason] ?? `${run.paused?.provider} usage limit${until}`

/**
 * What a human does about a `remote_diverged` pause, in the words every view shares. A pause for a rewound adopted branch
 * (`paused.rewound`) says to drop the commits or push them; any other says to merge or rebase. `where`: how the worktree
 * reads in the view, `resume`: the resume command as that view names it.
 */
export function divergedAdvice(run, { rewound = run.paused?.rewound, where = run.worktree?.path ?? 'the run worktree', resume = '/ardhan resume' } = {}) {
  return rewound ? `drop the commits locally in ${where} or push them yourself, then ${resume}` : `merge or rebase in ${where}, then ${resume}`
}

const PIPELINE = [['implement', 'Implement'], ['checks', 'Checks'], ['review', 'Review'], ['ready', 'Ready']]
/** The pipeline steps after the current one while the run is active; empty once it is ready, shipped or stopped. */
export function upcomingSteps(run) {
  if (run?.kind === 'audit') return [] // not the pipeline of a change
  const i = { plan: -1, approve: -1, implement: 0, repair: 0, checks: 1, review: 2 }[run?.stage]
  return i === undefined ? [] : PIPELINE.slice(i + 1).map(([key, label]) => ({ key, label }))
}

/** What the live view needs about a run (no spec text). */
export function summary(run) {
  const { spec, history, ...rest } = run
  return { ...rest, specTitle: spec?.title, rounds: history?.length ?? 0, upcoming: upcomingSteps(run) }
}

// words shaped like a ticket key that are not one
const NOT_A_KEY = /^(utf|sha|iso|rfc|http|tls|ssl|aes|rsa|cve|md|es|ac\d+)-/i

/**
 * The readable part of a new run id: the ticket key (`PROJ-97`, from `ticket.key`, its URL or the goal), else
 * `<project>-<N>` for an issue number (`ticket.number`, or `#N` in the goal), else the project folder's name.
 */
export function runName({ repo, goal, ticket }) {
  const project = String(repo ?? '').split(/[\\/]/).filter(Boolean).pop() || 'run'
  if (ticket?.key) return ticket.key
  for (const text of [ticket?.url, goal]) {
    for (const m of String(text ?? '').matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g)) if (!NOT_A_KEY.test(m[1])) return m[1]
  }
  const number = ticket?.number ?? /(?:^|\s)#(\d+)\b/.exec(String(goal ?? ''))?.[1]
  return number ? `${project}-${number}` : project
}

/**
 * Walk a run back along its `continues` chain until `done(run)` holds, the chain ends, a record is missing or it loops; returns
 * the run it stopped at. The readers below pick their own stop field and fallback.
 */
function lineageUntil(store, run, done) {
  let r = run
  const seen = new Set()
  while (!done(r) && r.continues && !seen.has(r.id)) {
    seen.add(r.id)
    const next = store.get(r.continues)
    if (!next) break
    r = next
  }
  return r
}

/**
 * The id name a run was given (`nameBase`), which a `--continue` of it passes on, so phase 3 is named like phase 1 although phase 2
 * had no ticket. A record from before `nameBase` is named like the oldest run of its `continues` lineage.
 */
export function nameBaseOf(store, run) {
  const r = lineageUntil(store, run, (x) => x.nameBase)
  return r.nameBase ?? runName({ repo: r.repo, goal: r.goal, ticket: r.ticket })
}

/**
 * The commit the first phase of a continued run started from. A phase that adopted its branch has the branch tip as `baseCommit`, so a
 * fix made in an earlier phase is already in it: the regression test is gated against this commit instead. Prefers a `firstBase`
 * a phase of the lineage recorded, else the oldest run of the `continues` lineage's `baseCommit`. Undefined when the chain has none.
 */
export function firstBaseOf(store, run) {
  const r = lineageUntil(store, run, (x) => x.worktree?.firstBase)
  return r.worktree?.firstBase ?? r.worktree?.baseCommit
}

/** A fresh run record. `ticket`: the ticket it comes from, and `name` a fixed id name, for a readable id. */
export function newRun(store, { sessionId, repo, goal, ticket, name }) {
  const now = Date.now()
  const nameBase = name ?? runName({ repo, goal, ticket })
  return {
    id: store.newRunId(nameBase),
    nameBase,
    sessionId,
    repo,
    goal,
    stage: 'plan',
    createdAt: now,
    updatedAt: now,
    spec: null, // { title, text, sha256 }
    approval: null, // { sha256, quote, at, messageId }
    worktree: null, // { path, branch, baseCommit, firstBase? }: firstBase only on a continued run
    criteria: [], // { id, text, status: pending|in_progress|done|failed, evidence? }
    steps: [], // { key, label, round?, state: running|done|failed|skipped, startedAt, endedAt?, detail? }
    agents: [], // { id, role, provider, model, status, startedAt, endedAt?, activity?, tokens? }
    files: {}, // path → { lines, at }
    checks: {}, // name → { status, ms }
    history: [], // rounds: { round, items: [fp], results }
    ladder: { fingerprint: null, rung: 0 },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, byModel: {} },
    ready: null, // { head, at }
    ship: null, // { approvedHead, quote, prUrl }
    notes: [],
  }
}
