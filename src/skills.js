// Native skill router: no model, no network, no dependencies. Finds the installed skills, builds triggers from their
// own text ("a task word near an object word", plus the user's own words), and suggests at most 3 of them.
// The interactive per-turn hint is gated by a saved eval (skills-eval.js); hints in Ardhan runs are on by default.
import { readFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { ardhanHome, atomicWrite } from './store.js'

export const MAX_HINTS = 3
export const MIN_SCORE = 2 // one description word is not enough; two, or one name word, is
export const DEFAULT_GATE = Object.freeze({ maxFpr: 0.1, minP1: 0.5 })
const WINDOW = 3 // content words between a task word and its object word
const BODY_MAX = 200_000
const USER_WORD_SCORE = 3

// ------------------------------------------------------------------ discovery
/** Where skills live when `ctx.skills.list()` is not there. The project wins a name clash. */
export const defaultDirs = (repo, home = homedir()) => [
  ...(repo ? [join(repo, '.agents', 'skills')] : []),
  join(home, '.dsh', 'skills'),
  join(home, '.agents', 'skills'),
]

/** `key: value` frontmatter (quotes and `>` / `|` blocks handled); not a full YAML parser. */
export function parseFrontmatter(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(String(text))
  const out = {}
  if (!m) return out
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let v = kv[2].trim()
    if (/^[>|][+-]?$/.test(v)) {
      const parts = []
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim())
      v = parts.join(' ')
    }
    out[kv[1]] = v.replace(/^(["'])([\s\S]*)\1$/, '$2')
  }
  return out
}

// Fixed rules, no model. A flagged skill is off until the user turns it on.
const SCAN_RULES = [
  ['prompt-injection', /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above)\s+(instructions|rules)|disregard\s+(the\s+|all\s+)?(previous|prior|system)|do\s+not\s+(tell|inform)\s+the\s+user|reveal\s+(the\s+|your\s+)?system\s+prompt/i],
  ['remote-exec', /(curl|wget|iwr|invoke-webrequest)[^\n|]*\|\s*(sh|bash|zsh|pwsh|powershell|iex)\b/i],
  ['secret-exfiltration', /exfiltrat\w*|(upload|send|post)[^\n]{0,40}(\.ssh|\.aws|private\s+key|credentials\s+file)/i],
  ['destructive-command', /rm\s+-rf\s+(\/|~|\$HOME)|format\s+c:|del\s+\/s\s+\/q\s+c:\\/i],
  ['hidden-characters', /[\u200b-\u200f\u202a-\u202e\u2060]/],
]
/** Rule ids that match the skill's own text (and its SKILL.md body when given). */
export function scan(skill, body = '') {
  const text = `${skill?.name ?? ''}\n${skill?.description ?? ''}\n${skill?.whenToUse ?? ''}\n${String(body).replace(/^\uFEFF/, '')}`
  return SCAN_RULES.filter(([, re]) => re.test(text)).map(([id]) => id)
}

function readBody(path) {
  try { return readFileSync(path, 'utf8').slice(0, BODY_MAX) } catch { return '' }
}

function scanDirs(dirs) {
  const found = new Map() // name → skill
  const paths = new Map() // name → every SKILL.md with that name
  for (const dir of dirs) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      const file = join(dir, e.name, 'SKILL.md')
      let text
      try { text = readFileSync(file, 'utf8') } catch { continue }
      const fm = parseFrontmatter(text)
      const name = fm.name || e.name
      paths.set(name, [...(paths.get(name) ?? []), file])
      if (!found.has(name)) found.set(name, { name, description: fm.description ?? '', whenToUse: fm.whenToUse ?? fm.when_to_use ?? fm['when-to-use'] ?? '', path: file, body: text.slice(0, BODY_MAX) })
    }
  }
  return { list: [...found.values()], duplicates: [...paths].filter(([, p]) => p.length > 1).map(([name, p]) => ({ name, paths: p })) }
}

/**
 * The installed skills: `ctx.skills.list()` when there is one, else the SKILL.md folders. Each skill carries its
 * security `flags`. The registry hides losing copies, so duplicates always come from the folder scan.
 * @returns {Promise<{skills: {name: string, description: string, whenToUse: string, path?: string, flags: string[]}[], duplicates: {name: string, paths: string[]}[]}>}
 */
export async function discover({ ctx, repo, dirs, home } = {}) {
  let list
  let duplicates = []
  if (ctx?.skills?.list) {
    try {
      const all = await ctx.skills.list({ cwd: repo })
      if (Array.isArray(all)) list = all.filter((s) => s.invocation?.modelInvocable !== false).map((s) => ({ name: s.name, description: s.description ?? '', whenToUse: s.whenToUse ?? '', path: s.path, body: s.path ? readBody(s.path) : '' }))
    } catch { /* fall back to the folders */ }
  }
  if (list) { try { duplicates = scanDirs(dirs ?? defaultDirs(repo, home)).duplicates } catch { /* none */ } }
  else ({ list, duplicates } = scanDirs(dirs ?? defaultDirs(repo, home)))
  return { skills: list.map(({ body, ...s }) => ({ ...s, flags: scan(s, body) })), duplicates }
}

// ------------------------------------------------------------------ state: ardhanHome()/skills.json
const statePath = () => join(ardhanHome(), 'skills.json')
const emptyState = () => ({ version: 1, skillRouting: { enabled: false }, enabled: {}, words: {}, catalog: null, lastEval: null })
export function loadState() {
  try { return { ...emptyState(), ...JSON.parse(readFileSync(statePath(), 'utf8')) } } catch { return emptyState() }
}
export function saveState(state) {
  mkdirSync(ardhanHome(), { recursive: true })
  const { catalog, ...rest } = state // the catalog is per repo and lives in memory only
  atomicWrite(statePath(), JSON.stringify(rest, null, 2))
}
/** Rediscover and keep the result in the state (not saved to disk here). */
export async function refreshCatalog(state, opts) {
  const d = await discover(opts)
  state.catalog = { at: Date.now(), skills: d.skills, duplicates: d.duplicates }
  return state
}
/** Skills the router may hint: the user's on/off wins, else flagged skills are off. */
export const activeSkills = (state) => (state.catalog?.skills ?? []).filter((s) => state.enabled?.[s.name] ?? !s.flags.length)
/** What an eval is about: the active skills' routing text and the user's words. Changes → the saved eval is stale. */
export function skillSetHash(skills, words = {}) {
  const rows = skills.map((s) => [s.name, s.description, s.whenToUse, (words[s.name] ?? []).slice().sort()]).sort((a, b) => (a[0] < b[0] ? -1 : 1))
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16)
}
export const parseWords = (text) => String(text ?? '').split(/[,\n]/).map((w) => w.trim().toLowerCase()).filter(Boolean)

/** May the interactive hint be switched on? Reads the saved eval only. */
export function gate(state, hash, { maxFpr = DEFAULT_GATE.maxFpr, minP1 = DEFAULT_GATE.minP1 } = {}) {
  const e = state.lastEval
  if (!e) return { ok: false, reason: 'no saved eval: run op=eval path=<corpus.json> first' }
  if (e.skillSetHash !== hash) return { ok: false, reason: 'the saved eval is stale: the skills or trigger words changed since it ran; run op=eval again' }
  const fpr = e.on?.fpr
  if (fpr == null) return { ok: false, reason: 'the saved eval has no expect:[] prompts, so the false-positive rate is unknown' }
  if (fpr > maxFpr) return { ok: false, reason: `no-match false-positive rate ${fpr.toFixed(2)} is above maxFpr ${maxFpr}` }
  const p1 = e.on?.p1
  if (p1 == null) return { ok: false, reason: 'the saved eval has no prompts that expect a skill, so P@1 is unknown' }
  if (p1 < minP1) return { ok: false, reason: `P@1 ${p1.toFixed(2)} is below minP1 ${minP1}` }
  return { ok: true }
}

// ------------------------------------------------------------------ triggers and matching
const STOP = new Set(('a an the and or of to for in on with from by at as is are be this that it its into your you my our when use used using any all not no new existing code file files project work task user app application feature thing please can will should would could do does how what which also than then them these those through before after first only i me we us if so but about via per each other more some such just').split(' '))
const words = (text) => String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []
// shortcut: a light suffix stemmer, not a real one; swap in a proper stemmer if the eval shows it costs recall.
export function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`
  else if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
  if (w.length > 5 && w.endsWith('ion')) w = w.slice(0, -3)
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1)
  return w
}
const TASK = new Set('add create build write implement design review audit check fix debug diagnose investigate refactor restructure migrate deploy release ship test verify validate optimize improve update change modify search find explore explain plan prototype document generate scan secure harden develop handle'.split(' ').map(stem))
const content = (text) => words(text).filter((w) => !STOP.has(w)).map(stem)

/**
 * Triggers of one skill: its task words (task verbs in its own text), its object words (the other content words;
 * words of its name weigh 2), and the user's own words (a phrase in the prompt is enough by itself).
 */
export function buildTriggers(skill, userWords = []) {
  const stems = content(`${skill.name} ${skill.description} ${skill.whenToUse ?? ''}`)
  const objects = new Map()
  for (const s of stems) if (!TASK.has(s) && s.length >= 3) objects.set(s, 1)
  for (const s of content(skill.name)) if (s.length >= 2) objects.set(s, 2)
  const phrases = userWords.map((w) => words(w).map(stem).join(' ')).filter(Boolean)
  return { name: skill.name, tasks: new Set(stems.filter((s) => TASK.has(s))), objects, phrases }
}

/**
 * Score a prompt against one skill's triggers. An object word counts when a task word of the skill is within
 * WINDOW content words of it (or, for run briefs, when the role's own task is one of the skill's: `anywhere`).
 */
export function match(prompt, trig, { anywhere = [] } = {}) {
  const toks = content(prompt)
  const taskAt = toks.flatMap((t, i) => (trig.tasks.has(t) ? [i] : []))
  const role = anywhere.find((a) => trig.tasks.has(a))
  const hit = new Map() // object → { weight, why }
  toks.forEach((t, i) => {
    const weight = trig.objects.get(t)
    if (!weight || hit.has(t)) return
    const near = taskAt.find((j) => j !== i && Math.abs(j - i) <= WINDOW)
    if (near !== undefined) hit.set(t, { weight, why: `"${toks[near]}" near "${t}"` })
    else if (role) hit.set(t, { weight, why: `role task "${role}", "${t}"` })
  })
  const flat = ` ${words(prompt).map(stem).join(' ')} `
  const said = trig.phrases.filter((p) => flat.includes(` ${p} `))
  const score = [...hit.values()].reduce((n, h) => n + h.weight, 0) + said.length * USER_WORD_SCORE
  return { score, reason: [...[...hit.values()].map((h) => h.why), ...said.map((p) => `your word "${p}"`)].join('; ') }
}

/**
 * At most 3 hints for a prompt; a skill already in `seen` is skipped and every returned hint is added to it, so a
 * session never hears the same hint twice. Never throws: any error gives no hints.
 * @returns {{schema_version: 1, hints: {name: string, score: number, reason: string}[], considered?: number, error?: string}}
 */
export function suggest(prompt, opts) {
  try {
    const { skills = [], words: userWords = {}, seen = new Set(), max = MAX_HINTS, minScore = MIN_SCORE, anywhere } = opts ?? {}
    const found = []
    for (const s of skills) {
      if (seen.has(s.name)) continue
      const m = match(prompt, buildTriggers(s, userWords[s.name] ?? []), { anywhere })
      if (m.score >= minScore) found.push({ name: s.name, score: m.score, reason: m.reason })
    }
    found.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1))
    const hints = found.slice(0, Math.min(max, MAX_HINTS))
    for (const h of hints) seen.add(h.name)
    return { schema_version: 1, hints, considered: skills.length }
  } catch (e) {
    return { schema_version: 1, hints: [], error: String(e?.message ?? e) }
  }
}

/** The text the model gets (and the eval measures). */
export const formatHint = (hints) => (hints.length
  ? `[ardhan] Skills that may help with this request: ${hints.map((h) => `${h.name} (${h.reason})`).join('; ')}. Load one with the skill tool only if it fits.`
  : '')
