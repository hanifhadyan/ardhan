// Ardhan's temporary files (src/temp.js): the `tempDir` setting.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readdirSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useTempDir, systemTmp } from '../src/temp.js'
import { makeHost } from '../src/host.js'
import { scrubEnv } from '../src/proc.js'
import { testerEnv, streamRun } from '../src/cli-agents.js'

const VARS = ['TMPDIR', 'TEMP', 'TMP', 'ARDHAN_SYSTEM_TMP', 'ARDHAN_HOME']
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'ardhan-temptest-')))
const PRINT = ['-e', "process.stdout.write(require('node:os').tmpdir())"]

/** Run `work` with a throwaway ARDHAN_HOME and system temp folder; the process gets its own variables back after it. */
async function sandbox(work) {
  const before = Object.fromEntries(VARS.map((k) => [k, process.env[k]]))
  const root = scratch()
  const system = join(root, 'system')
  const home = join(root, 'home')
  for (const d of [system, home]) mkdirSync(d)
  try {
    delete process.env.ARDHAN_SYSTEM_TMP
    Object.assign(process.env, { TMPDIR: system, TEMP: system, TMP: system, ARDHAN_HOME: home })
    return await work({ root, system, home })
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
}

test('makeHost: tempDir moves the temp folder of Ardhan and of what it starts to <tempDir>/ardhan-tmp', () => sandbox(async ({ root, system }) => {
  const tempDir = join(root, 'chosen')
  const { run, tempDir: used } = makeHost({ host: 'terminal', config: { tempDir, style: { rtk: false } } })
  const own = join(tempDir, 'ardhan-tmp')
  assert.equal(used, own)
  assert.equal(tmpdir(), own)
  assert.deepEqual(readdirSync(own), []) // the write probe is gone
  assert.deepEqual([process.env.TMPDIR, process.env.TEMP, process.env.TMP], [own, own, own])
  assert.equal(systemTmp(), system)
  assert.equal((await run([process.execPath, ...PRINT], { scrub: true })).stdout, own) // checks and installs
  for (const env of [scrubEnv(process.env), testerEnv(process.env, join(root, 'data'))]) assert.deepEqual([env.TMPDIR, env.TEMP, env.TMP], [own, own, own])
  const tester = await streamRun([process.execPath, ...PRINT], { cwd: root, inherit: false, env: testerEnv(process.env, join(root, 'data')) })
  assert.equal(tester.stdout, own, tester.stderr)
}))

test('a child Ardhan with the inherited variables keeps the same ardhan-tmp and the system temp folder', () => sandbox(({ root, system }) => {
  const tempDir = join(root, 'chosen')
  useTempDir(tempDir)
  assert.equal(useTempDir(tempDir), join(tempDir, 'ardhan-tmp'))
  assert.equal(tmpdir(), join(tempDir, 'ardhan-tmp'))
  assert.equal(systemTmp(), system)
}))

test('systemTmp: a process given another temp folder on purpose does not use the remembered one', () => sandbox(({ root }) => {
  useTempDir(join(root, 'chosen'))
  const other = join(root, 'other')
  Object.assign(process.env, { TMPDIR: other, TEMP: other, TMP: other })
  assert.equal(systemTmp(), other)
}))

test('useTempDir: without the setting nothing changes and nothing is said', () => sandbox(({ system }) => {
  const said = []
  assert.equal(useTempDir(undefined, (t) => said.push(t)), null)
  assert.deepEqual([tmpdir(), process.env.ARDHAN_SYSTEM_TMP, said], [system, undefined, []])
}))

test('useTempDir: a tempDir that cannot be used gives one warning with the reason and keeps the system temp folder', () => sandbox(({ root, system }) => {
  writeFileSync(join(root, 'file'), '')
  const linked = join(root, 'linked')
  const target = join(root, 'target')
  mkdirSync(linked)
  mkdirSync(target)
  symlinkSync(target, join(linked, 'ardhan-tmp'), 'junction')
  const cases = [
    ['relative/folder', /not an absolute path/],
    [7, /not an absolute path/],
    [null, /not an absolute path/],
    ['', /not an absolute path/],
    [join(root, 'file', 'below'), /ENOTDIR|ENOENT|EEXIST/],
    [linked, /is a link/],
  ]
  for (const [tempDir, why] of cases) {
    const said = []
    assert.equal(useTempDir(tempDir, (t) => said.push(t)), null, String(tempDir))
    assert.equal(said.length, 1)
    assert.match(said[0], /tempDir .* in config\.json is not used/)
    assert.match(said[0], why)
    assert.deepEqual([tmpdir(), process.env.TEMP, process.env.TMP], [system, system, system])
  }
  assert.ok(existsSync(target) && readdirSync(target).length === 0) // nothing went through the link
}))
