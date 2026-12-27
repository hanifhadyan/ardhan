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
import { HOME_PATH, TOKEN, readTerms, withoutCloneUrl } from '../src/private.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const TERMS = [join(homedir(), '.ardhan', 'private', 'terms.txt'), join(homedir(), '.hermes', 'setup-sync-terms.txt')].flatMap(readTerms)

/** `file:line` of every match in a file's path or text. The matched text stays out of the message: a test log can be public too. */
function hits(pattern) {
  const ls = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  assert.equal(ls.status, 0, ls.stderr)
  const files = ls.stdout.split('\0').filter((f) => f && existsSync(join(root, f)))
  assert.ok(files.length > 50, 'the file list was read')
  return files.flatMap((f) => {
    const text = readFileSync(join(root, f), 'utf8')
    return [...(pattern.test(f) ? [`${f} (its path)`] : []), ...(text.includes('\0') ? [] : text.split('\n').flatMap((l, i) => (pattern.test(withoutCloneUrl(l)) ? [`${f}:${i + 1}`] : [])))]
  })
}

test('no file holds a personal home path: use ~ or /home/u', () => assert.deepEqual(hits(HOME_PATH), []))

test('no file holds an access token', () => assert.deepEqual(hits(TOKEN), []))

test('no file names the owner, a client or a company host', { skip: !TERMS.length && 'no ~/.ardhan/private/terms.txt on this device' }, () => {
  assert.deepEqual(hits(new RegExp(TERMS.join('|'), 'i')), [])
})
