import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectHost } from '../src/host.js'

const VARS = ['ARDHAN_HOST', 'HERMES_HOME', 'HERMES_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_HOME', 'CODEX_SANDBOX']

/** Runs fn with the 7 host env vars cleared, then `env` applied; restores them after. */
function withEnv(env, fn) {
  const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]))
  for (const k of VARS) delete process.env[k]
  Object.assign(process.env, env)
  try { return fn() } finally {
    for (const k of VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  }
}

test('the environment beats config.host', () => {
  assert.equal(withEnv({ CLAUDECODE: '1' }, () => detectHost(undefined, { host: 'hermes' })), 'claude-code')
  assert.equal(withEnv({ HERMES_SESSION_ID: 'x' }, () => detectHost(undefined, { host: 'codex' })), 'hermes')
  assert.equal(withEnv({ CODEX_SANDBOX: 'seatbelt' }, () => detectHost(undefined, { host: 'hermes' })), 'codex')
})

test('no host env: config.host', () => {
  assert.equal(withEnv({}, () => detectHost(undefined, { host: 'hermes' })), 'hermes')
})

test('--host and ARDHAN_HOST beat the environment', () => {
  assert.equal(withEnv({ CLAUDECODE: '1' }, () => detectHost('codex', {})), 'codex')
  assert.equal(withEnv({ CLAUDECODE: '1', ARDHAN_HOST: 'codex' }, () => detectHost(undefined, { host: 'hermes' })), 'codex')
})

test('no env and no config: terminal', () => {
  assert.equal(withEnv({}, () => detectHost(undefined, {})), 'terminal')
})

test('an unknown host name throws, from any source', () => {
  assert.throws(() => withEnv({}, () => detectHost(undefined, { host: 'vim' })), /unknown host vim/)
  assert.throws(() => withEnv({ CLAUDECODE: '1' }, () => detectHost(undefined, { host: 'vim' })), /unknown host vim/) // the session does not hide it
  assert.throws(() => withEnv({ ARDHAN_HOST: 'vim' }, () => detectHost(undefined, {})), /unknown host vim/)
  assert.throws(() => withEnv({}, () => detectHost('vim', {})), /unknown host vim/)
})

test('an explicit name makes an invalid config.host irrelevant', () => {
  assert.equal(withEnv({ CLAUDECODE: '1' }, () => detectHost('codex', { host: 'vim' })), 'codex')
})
