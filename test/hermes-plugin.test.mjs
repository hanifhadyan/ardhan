import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const py = spawnSync('python3', ['--version'])
const skip = py.error ? 'python3 is not installed: the Hermes plugin tests were not run' : false
if (skip) console.log(`# ${skip}`)

test('Hermes plugin (python unittest)', { skip }, () => {
  const r = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', 'hosts/hermes', '-p', 'test_plugin.py'], { cwd: root, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
})
