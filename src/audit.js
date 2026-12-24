// `ardhan audit`: a whole-codebase audit that the installed `dash` plugin does (`/dash:codebase-review`). Ardhan only checks
// that the plugin is there, answers the skill's questions beforehand, reads its report and words the result. The plugin's
// own checklist and prompts stay in the plugin.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readConfined } from './repo.js'

export const AUDIT_COST = 'Cost: a measured audit of 171 files used about 1.1M new tokens and took 12 minutes.'
export const AUDIT_NEXT = 'check the medium and higher findings against the code, then pick which to fix'
export const AUDIT_RESTART = 'run ardhan audit again'

/**
 * Why an audit cannot start (no Claude Code, no `dash` plugin), or null. `exe`: the claude program; `cwd`: a folder outside the
 * audited repo (the Ardhan home), because a plugin enabled for the user's checkout alone is not there in the clone.
 */
export async function auditProblem(run, exe, cwd) {
  const r = await run([exe, 'plugin', 'list', '--json'], { cwd, timeoutMs: 60_000 })
  if (r.code === 127 || r.spawnError) return `Claude Code is not installed (${exe} did not start): an audit runs in it. Install it, then run ardhan audit again`
  let plugins
  try { plugins = JSON.parse(r.stdout) } catch { /* told below */ }
  if (r.code !== 0 || !Array.isArray(plugins)) return `claude plugin list --json failed (exit ${r.code}): ${String(r.stderr || r.stdout).trim().slice(-200)}`
  if (plugins.some((p) => p?.enabled && String(p.id).startsWith('dash@'))) return null
  return 'the Claude Code plugin "dash" is not installed or not enabled: install it (claude plugin install dash) or enable it (claude plugin enable dash), then run ardhan audit again'
}

/** The slash command and, because nobody is at the keyboard, the answers to what the skill would ask. `docs`: most important first. */
export function auditPrompt(docs) {
  const documents = docs.length
    ? ['Product documents, most important first (use them in this order, together with what the repository holds; there are no others):', ...docs.map((d, i) => `  ${i + 1}. ${d}`)]
    : ['Product documents: only what the repository holds. There are no others.']
  return [
    '/dash:codebase-review',
    '',
    'This is a headless run: nobody is at the keyboard. Ask nothing and use these answers.',
    '- Root: the current folder. It is a throwaway clone of the base branch.',
    ...documents.map((line, i) => (i ? line : `- ${line}`)),
    '- A conflict between an old document and newer code that no decision settles is an open question, not a defect.',
    '- Use no databases, no containers, no installs and no network. Skip a check that needs one of these, and say so.',
    '- Wait for every reviewer to finish before you merge their findings.',
    '- Delivery: leave the report uncommitted in docs/review/. Commit, push and post nothing.',
  ].join('\n')
}

/** The reports in the clone's docs/review/: name → text. A link or an oversized file is not a report. */
export async function readReports(clone) {
  let names = []
  try { names = readdirSync(join(clone, 'docs', 'review')) } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e }
  const out = new Map()
  for (const name of names.filter((n) => n.endsWith('.md')).sort()) {
    const { text } = await readConfined(clone, `docs/review/${name}`)
    if (text !== undefined) out.set(name, text)
  }
  return out
}

/** The verdict and the counts per severity of a report, or null when it lacks either. */
export function parseReport(md) {
  const verdict = /^\*\*Verdict:\*\*[ \t]*\*{0,2}(healthy|needs work|risky)\b/im.exec(md)?.[1].toLowerCase()
  const row = /^\|[ \t]*Findings[ \t]*\|[ \t]*(\d+) critical, (\d+) high, (\d+) medium, (\d+) low[ \t]*\|/im.exec(md)
  if (!verdict || !row) return null
  const [critical, high, medium, low] = row.slice(1).map(Number)
  return { verdict, counts: { critical, high, medium, low } }
}

const countsLine = (c) => `${c.critical} critical, ${c.high} high, ${c.medium} medium, ${c.low} low`

/** `risky · 0 critical, 1 high, 0 medium, 2 low` of a finished audit (`run.audit`). */
export const auditHeadline = (audit) => `${audit.verdict} · ${countsLine(audit.counts)}`

/** The result of a finished audit as lines: every view shows the same ones. */
export const auditLines = (audit) => [`Verdict: ${audit.verdict}`, `Findings: ${countsLine(audit.counts)}`, `Report: ${audit.report}`]
