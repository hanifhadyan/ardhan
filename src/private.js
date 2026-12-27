// What must never reach a public repository: home paths, access tokens and private names (owner, clients, companies, hosts).
// The names cannot be listed in the code, so each device keeps them in <ardhanHome()>/private/terms.txt: one regular expression
// per line, `#` starts a comment. test/publishable.test.mjs reads the files with these rules; a self-fix (self.js), which no human
// reads before it is pushed, is held to them on everything it would send, and does not run without the list.
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ardhanHome } from './store.js'
import { git } from './proc.js'
import { maskKeys, outgoingLog } from './security-checks.js'
import { redact } from './proof-report.js'

export const HOME_PATH = /(?:(?<![\w>.-])\/home\/|(?<![\w>.-])\/Users\/|\b[A-Z]:[\\/]+Users[\\/]+)(?!(?:a|u|x|me|user|name)\b)[A-Za-z][\w.-]*/
export const TOKEN = /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_\w{50}|\bglpat-[\w-]{20}|\bsk-(?:ant|proj)-[\w-]{20}|\bAKIA[0-9A-Z]{16}\b|\bxox[bp]-\d{8}|\b\d{8,10}:AA[\w-]{33}/
// the address people clone this repository from holds the account's name on purpose
const CLONE_URL = /https:\/\/github\.com\/[\w-]+\/ardhan\.git\b/g
export const withoutCloneUrl = (s) => s.replace(CLONE_URL, '')

export const termsFile = () => join(ardhanHome(), 'private', 'terms.txt')
/** The expressions of a terms file; [] without one. */
export const readTerms = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [])

/**
 * The names the run records give away: each project's folder name, however its words are joined, and each ticket project (`ABC-12`).
 * A folder name of one word (`web`) could be any word of the code, so such a project has to be in terms.txt.
 */
function namesOf(runs) {
  const names = new Set()
  for (const r of runs) {
    const words = basename(String(r.repo ?? '').replaceAll('\\', '/')).split(/[-_. ]+/).filter(Boolean)
    if (words.length > 1 && !words.includes('ardhan')) names.add(words.map((w) => w.replace(/[^\w]/g, '\\$&')).join('[-_. ]?'))
    const key = /^([A-Z][A-Z0-9]+)-\d+$/.exec(r.ticket?.key ?? '')?.[1]
    if (key) names.add(`\\b${key}-\\d+`)
  }
  return [...names]
}

/** Everything private, as one pattern: terms.txt and the names of `runs`. Throws without a usable terms.txt; the message never quotes it. */
export function privatePattern(runs = []) {
  const terms = readTerms(termsFile())
  if (!terms.length) throw new Error('no private names listed in ~/.ardhan/private/terms.txt')
  let re
  try { re = new RegExp([HOME_PATH.source, TOKEN.source, ...terms, ...namesOf(runs)].map((t) => `(?:${t})`).join('|'), 'i') } catch { throw new Error('~/.ardhan/private/terms.txt has a line that is not a valid regular expression') }
  if (re.test('')) throw new Error('~/.ardhan/private/terms.txt has a line that matches any text')
  return re
}

/** `text` with private names, home paths and credentials replaced. */
export const redactPrivate = (text, pattern) => redact(maskKeys(text)).value.replace(new RegExp(pattern.source, 'gi'), '<PRIVATE>')

/**
 * Why the commits HEAD of `cwd` would send may not go to a public repository, or null: each message, author address, path and added
 * line is read, in test files too, and a binary file is refused because it cannot be read. The reason names the place, never the text.
 * A name a later commit removed still counts: the push would send the earlier commit as well.
 */
export async function privateBlocker(run, cwd, pattern) {
  const found = new Set()
  const bad = (s) => pattern.test(withoutCloneUrl(s))
  let log, mails
  try {
    log = await outgoingLog(run, cwd)
    mails = await git(run, cwd, ['log', '--format=%h %ae %ce', 'HEAD', '--not', '--remotes=origin'])
    if (mails.code !== 0) throw new Error('git log failed')
  } catch { return 'not pushed: the outgoing commits could not be read for private names' }
  for (const l of mails.stdout.split('\n')) if (bad(l.replace(/\S+@users\.noreply\.github\.com/g, ''))) found.add(`${l.split(' ')[0]} (its author address)`)
  for (const { commit, message, diff } of log) {
    if (bad(message)) found.add(`${commit} (its message)`)
    let file = ''
    for (const l of diff.split('\n')) {
      if (l.startsWith('diff --git ')) file = redactPrivate(l.slice(l.lastIndexOf(' b/') + 3), pattern)
      if (l.startsWith('-') || l.startsWith('@@')) continue // what a commit removes, and the old line git quotes after a hunk's numbers
      if (l.includes('\0')) found.add(`${commit}:${file} (a binary file)`)
      else if (bad(l)) found.add(`${commit}:${file}`)
    }
  }
  return found.size ? `not pushed: private names, home paths or tokens in ${[...found].slice(0, 5).join(', ')}` : null
}
