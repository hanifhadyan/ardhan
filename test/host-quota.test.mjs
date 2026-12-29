import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeHost, quotaUsage } from '../src/host.js'
import { nodeRunner } from '../src/proc.js'
import { crossCheckRoute, resolveRoles } from '../src/models.js'

const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5'], codex: ['gpt-6.1-sol'] }
const reset = '2026-12-01T10:00:00Z'
const payload = (...pct) => ({
  provider: 'openai-codex',
  windows: pct.map((p, i) => ({ label: ['Session', 'Weekly', 'Extra'][i], used_percent: p, resets_at: reset })),
  unavailable_reason: null,
})

/** A temp ARDHAN_HOME (restored by the returned cleanup) and a fake `hermes` that logs its argv to hermes.calls. */
function setup(body) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-quota-'))
  const old = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = join(dir, 'home')
  const hermes = join(dir, 'hermes')
  writeFileSync(hermes, `#!/bin/sh\necho "$@" >> ${JSON.stringify(join(dir, 'hermes.calls'))}\n${body}\n`)
  chmodSync(hermes, 0o755)
  const calls = () => (existsSync(join(dir, 'hermes.calls')) ? readFileSync(join(dir, 'hermes.calls'), 'utf8').trim().split('\n') : [])
  const stored = () => { try { return JSON.parse(readFileSync(join(process.env.ARDHAN_HOME, 'quota.json'), 'utf8')) } catch { return {} } }
  const done = () => { if (old === undefined) delete process.env.ARDHAN_HOME; else process.env.ARDHAN_HOME = old }
  return { dir, hermes, calls, stored, done }
}
const printing = (obj) => `cat <<'EOF'\n${JSON.stringify(obj)}\nEOF`
const route = (usage) => crossCheckRoute(resolveRoles(catalog), usage)

test('hermes usage fills the ChatGPT quota', async () => {
  const t = setup(printing(payload(30, 44)))
  try {
    const { engine } = makeHost({ host: 'hermes', config: { exe: { hermes: t.hermes }, catalog, style: { rtk: false } } })
    const got = await engine.d.usage('codex')
    assert.deepEqual(got, { windows: [
      { name: 'Session', usedPercent: 30, resetsAt: Date.parse(reset) },
      { name: 'Weekly', usedPercent: 44, resetsAt: Date.parse(reset) },
    ] })
    const r = route(got)
    assert.equal(r.reason, 'ChatGPT quota at 44%')
    assert.equal(r.route.provider, 'codex')
    assert.deepEqual(t.calls(), ['usage --provider openai-codex --json'])
    assert.equal(t.stored().codex.windows.length, 2)
  } finally { t.done() }
})

test('75% in one window routes the cross-check to Claude', async () => {
  const t = setup(printing(payload(30, 75)))
  try {
    const usage = quotaUsage({ run: nodeRunner(), exe: { hermes: t.hermes } })
    const r = route(await usage('codex'))
    assert.equal(r.reason, 'ChatGPT quota at 75%, saving it: using Claude')
    assert.equal(r.route.provider, 'claude')
  } finally { t.done() }
})

test('a failing or slow hermes usage gives unknown', async () => {
  const cases = {
    'non-zero exit': { body: `${printing(payload(10))}\nexit 3` },
    'invalid JSON': { body: 'echo not json' },
    'no windows': { body: printing({ ...payload(), windows: [] }) },
    'unavailable_reason set': { body: printing({ ...payload(10), unavailable_reason: 'not logged in' }) },
    'no numeric used_percent': { body: printing({ ...payload(), windows: [{ label: 'Session', used_percent: null }] }) },
    'missing exe': { body: 'true', missing: true },
    'slower than the timeout': { body: 'sleep 30', timeoutMs: 300 }, // the child sleep holds the pipes
  }
  for (const [name, c] of Object.entries(cases)) {
    const t = setup(c.body)
    try {
      const exe = c.missing ? join(t.dir, 'no-such-hermes') : t.hermes
      const usage = quotaUsage({ run: nodeRunner(), exe: { hermes: exe }, timeoutMs: c.timeoutMs })
      const started = Date.now()
      const got = await usage('codex')
      assert.equal(got, undefined, name)
      if (c.timeoutMs) assert.ok(Date.now() - started < c.timeoutMs + 1000, `${name}: returned in ${Date.now() - started} ms`)
      const r = route(got)
      assert.equal(r.reason, 'ChatGPT quota unknown, using Claude', name)
      assert.equal(r.route.provider, 'claude', name)
      assert.equal(t.stored().codex, undefined, name)
    } finally { t.done() }
  }
})

test('the quota is cached for 15 minutes', async () => {
  const t = setup(printing(payload(30, 44)))
  try {
    const usage = quotaUsage({ run: nodeRunner(), exe: { hermes: t.hermes } })
    const first = await usage('codex')
    assert.equal(first.windows.length, 2)
    assert.deepEqual(await usage('codex'), first)
    assert.equal(t.calls().length, 1)
  } finally { t.done() }
})

test('a failed hermes usage is not cached: the next call runs it again', async () => {
  const t = setup('exit 1')
  try {
    const usage = quotaUsage({ run: nodeRunner(), exe: { hermes: t.hermes } })
    assert.equal(await usage('codex'), undefined)
    assert.equal(await usage('codex'), undefined)
    assert.equal(t.calls().length, 2)
  } finally { t.done() }
})

test('every host reads hermes usage', async () => {
  for (const host of ['claude-code', 'codex', 'terminal', 'hermes']) {
    const t = setup(printing(payload(30, 44)))
    try {
      const { engine } = makeHost({ host, config: { exe: { hermes: t.hermes }, catalog, style: { rtk: false } } })
      const usage = engine.d.usage
      assert.equal((await usage('codex')).windows.length, 2, host)
      assert.equal(route(await usage('codex')).reason, 'ChatGPT quota at 44%', host)
      assert.deepEqual(await usage('codex'), await usage('codex'), host) // cached
      assert.deepEqual(t.calls(), ['usage --provider openai-codex --json'], host)
      assert.equal(t.stored().codex.windows.length, 2, host)
    } finally { t.done() }
  }
})

test('an unmapped provider is never asked', async () => {
  const t = setup(printing(payload(30, 44)))
  try {
    const usage = quotaUsage({ run: nodeRunner(), exe: { hermes: t.hermes } })
    for (const p of ['other', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(await usage(p), undefined, p)
    assert.deepEqual(t.calls(), [])
  } finally { t.done() }
})

test('overlapping calls on a cold cache share one hermes usage', async () => {
  const t = setup(`sleep 0.4\n${printing(payload(30, 44))}`)
  try {
    const usage = quotaUsage({ run: nodeRunner(), exe: { hermes: t.hermes } })
    const got = await Promise.all([usage('codex'), usage('codex'), usage('codex')])
    for (const g of got) assert.equal(g.windows.length, 2)
    assert.deepEqual(t.calls(), ['usage --provider openai-codex --json'])
  } finally { t.done() }
})

test('overlapping processes share one hermes usage', async () => {
  const t = setup(`sleep 0.4\n${printing(payload(30, 44))}`)
  try {
    const child = `import { quotaUsage } from ${JSON.stringify(new URL('../src/host.js', import.meta.url).href)}
import { nodeRunner } from ${JSON.stringify(new URL('../src/proc.js', import.meta.url).href)}
const g = await quotaUsage({ run: nodeRunner(), exe: { hermes: process.env.FAKE_HERMES } })('codex')
process.stdout.write(String(g?.windows.length))`
    const env = { ...process.env, ARDHAN_HOME: process.env.ARDHAN_HOME, FAKE_HERMES: t.hermes }
    const outs = await Promise.all([1, 2, 3].map(() => new Promise((res, rej) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', child], { env })
      let out = ''
      c.stdout.on('data', (d) => { out += d })
      c.on('error', rej)
      c.on('close', () => res(out))
    })))
    assert.deepEqual(outs, ['2', '2', '2'])
    assert.deepEqual(t.calls(), ['usage --provider openai-codex --json'])
  } finally { t.done() }
})
