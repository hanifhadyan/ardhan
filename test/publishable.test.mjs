// The repository is publishable: no home path, access token or private name in any file git would publish. Generic shapes
// are checked everywhere. The names (owner, clients, companies, hosts) cannot be listed here, so each device keeps them in
// ~/.ardhan/private/terms.txt: one regular expression per line, `#` starts a comment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOME_PATH = /(?:(?<![\w>.-])\/home\/|(?<![\w>.-])\/Users\/|\b[A-Z]:[\\/]+Users[\\/]+)(?!(?:a|u|x|me|user|name)\b)[A-Za-z][\w.-]*/
const TOKEN = /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_\w{50}|\bglpat-[\w-]{20}|\bsk-(?:ant|proj)-[\w-]{20}|\bAKIA[0-9A-Z]{16}\b|\bxox[bp]-\d{8}|\b\d{8,10}:AA[\w-]{33}/
const TERMS = [join(homedir(), '.ardhan', 'private', 'terms.txt'), join(homedir(), '.hermes', 'setup-sync-terms.txt')].filter((p) => existsSync(p))

// the address people clone this repository from holds the account's name on purpose
const CLONE_URL = /https:\/\/github\.com\/[\w-]+\/ardhan\.git\b/g

/** `file:line` of every match in a file's path or text. The matched text stays out of the message: a test log can be public too. */
function hits(pattern) {
  const ls = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  assert.equal(ls.status, 0, ls.stderr)
  const files = ls.stdout.split('\0').filter((f) => f && existsSync(join(root, f)))
  assert.ok(files.length > 50, 'the file list was read')
  return files.flatMap((f) => {
    const text = readFileSync(join(root, f), 'utf8')
    return [...(pattern.test(f) ? [`${f} (its path)`] : []), ...(text.includes('\0') ? [] : text.split('\n').flatMap((l, i) => (pattern.test(l.replace(CLONE_URL, '')) ? [`${f}:${i + 1}`] : [])))]
  })
}

test('no file holds a personal home path: use ~ or /home/u', () => assert.deepEqual(hits(HOME_PATH), []))

test('no file holds an access token', () => assert.deepEqual(hits(TOKEN), []))

test('no file names the owner, a client or a company host', { skip: !TERMS.length && 'no ~/.ardhan/private/terms.txt on this device' }, () => {
  const terms = TERMS.flatMap((p) => readFileSync(p, 'utf8').split(/\r?\n/)).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  assert.ok(terms.length, 'the terms file lists at least one name')
  assert.deepEqual(hits(new RegExp(terms.join('|'), 'i')), [])
})
