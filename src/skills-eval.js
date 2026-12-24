// Eval of the skill router against a labelled corpus: no model, no network. Reports the router only.
import { suggest, formatHint } from './skills.js'

export const MIN_CORPUS = 20
export const DISCLAIMER = 'measures the router only, not whether the model would have picked the skill anyway'
const OFF = Object.freeze({ p1: 0, p3: 0, r3: 0, fpr: 0, tokens: 0 }) // routing off: 0 hints, so every metric is 0

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

/**
 * Metrics from per-prompt rows `{expect: string[], hints: string[], text: string}` (text = the hint as shown).
 * P@1 and P@3 and Recall@3 only look at prompts that expect a skill; FPR only at `expect: []` prompts.
 * A metric with no prompts to measure it is null.
 */
export function scoreRows(rows) {
  const pos = rows.filter((r) => r.expect.length)
  const neg = rows.filter((r) => !r.expect.length)
  const good = (r) => r.hints.filter((h) => r.expect.includes(h)).length
  const shown = pos.reduce((n, r) => n + r.hints.length, 0)
  return {
    p1: mean(pos.map((r) => (r.expect.includes(r.hints[0]) ? 1 : 0))),
    p3: pos.length ? (shown ? pos.reduce((n, r) => n + good(r), 0) / shown : 0) : null,
    r3: mean(pos.map((r) => good(r) / r.expect.length)),
    fpr: mean(neg.map((r) => (r.hints.length ? 1 : 0))),
    tokens: mean(rows.map((r) => r.text.length / 4)) ?? 0,
  }
}

/** Throws a plain Error naming the bad entry: a corpus is user input. */
export function checkCorpus(corpus) {
  if (!Array.isArray(corpus) || !corpus.length) throw new Error('the corpus must be a non-empty JSON array of {id, prompt, expect:[names]}')
  corpus.forEach((e, i) => {
    if (!e || typeof e !== 'object') throw new Error(`corpus[${i}] is not an object`)
    if (typeof e.prompt !== 'string' || !e.prompt.trim()) throw new Error(`corpus[${i}] needs a prompt string`)
    if (!Array.isArray(e.expect) || e.expect.some((n) => typeof n !== 'string')) throw new Error(`corpus[${i}] needs expect: [skill names] (empty = no hint wanted)`)
  })
}

/**
 * Run the matcher over the corpus. `skills` are the active skills, `words` the user's own trigger words.
 * @returns {{size: number, on: object, off: object, rows: object[], warnings: string[]}}
 */
export function evaluate(corpus, skills, words = {}) {
  checkCorpus(corpus)
  const rows = corpus.map((e, i) => {
    const hints = suggest(e.prompt, { skills, words, seen: new Set() }).hints
    return { id: e.id ?? i + 1, expect: e.expect, hints: hints.map((h) => h.name), text: formatHint(hints) }
  })
  const names = new Set(skills.map((s) => s.name))
  const missing = [...new Set(corpus.flatMap((e) => e.expect).filter((n) => !names.has(n)))]
  const warnings = []
  if (corpus.length < MIN_CORPUS) warnings.push(`only ${corpus.length} prompts: below ${MIN_CORPUS} these numbers are anecdotes, not a measurement`)
  if (!corpus.some((e) => e.expect.length)) warnings.push('no prompt expects a skill: P@1, P@3 and Recall@3 are unknown')
  if (!corpus.some((e) => !e.expect.length)) warnings.push('no expect:[] prompt: the false-positive rate is unknown')
  if (missing.length) warnings.push(`expected skills that are not active: ${missing.join(', ')}`)
  return { size: corpus.length, on: scoreRows(rows), off: { ...OFF }, rows: rows.map(({ text, ...r }) => r), warnings }
}

const num = (x) => (x == null ? 'n/a' : x.toFixed(2))
/** The saved part of a result (what the gate and the sidebar read). */
export const savedEval = (result, { path, skillSetHash }) => ({ at: new Date().toISOString(), path, size: result.size, skillSetHash, on: result.on, warnings: result.warnings })

/** Text for `op=eval`: hook on next to hook off, the corpus size, the disclaimer. */
export function formatEval(result, path) {
  const row = (label, k, f = num) => `${label.padEnd(34)}${f(result.on[k]).padEnd(14)}${f(result.off[k])}`
  return [
    `Skill router eval: ${result.size} prompts${path ? ` (${path})` : ''}`,
    ...result.warnings.map((w) => `WARNING: ${w}`),
    '',
    `${'metric'.padEnd(34)}${'routing on'.padEnd(14)}routing off`,
    row('P@1 (first hint is expected)', 'p1'),
    row('P@3 (expected / shown)', 'p3'),
    row('Recall@3', 'r3'),
    row('No-match false-positive rate', 'fpr'),
    row('Hint tokens per prompt (chars/4)', 'tokens', (x) => (x == null ? 'n/a' : x.toFixed(1))),
    '',
    `This ${DISCLAIMER}.`,
  ].join('\n')
}

/** Text for `op=status`: only what a saved eval measured; says so when there is none. */
export function describeEval(e) {
  if (!e) return `Last eval: none saved, so no accuracy figure exists. Corpus size: none.\nThis ${DISCLAIMER}.`
  const f = (x) => num(x)
  return [
    `Last eval: ${e.at}${e.path ? `, ${e.path}` : ''}. Corpus size: ${e.size} prompts.`,
    `  P@1 ${f(e.on.p1)}, P@3 ${f(e.on.p3)}, Recall@3 ${f(e.on.r3)}, no-match FPR ${f(e.on.fpr)}, ~${(e.on.tokens ?? 0).toFixed(1)} hint tokens per prompt (routing off: 0 hints).`,
    ...(e.size < MIN_CORPUS ? [`WARNING: only ${e.size} prompts: below ${MIN_CORPUS} these numbers are anecdotes, not a measurement`] : []),
    `This ${DISCLAIMER}.`,
  ].join('\n')
}
