// AC5: the Hermes dashboard bundle runs in node:vm against a fake SDK, registers as "ardhan" and renders the three
// board sections from a sample board; the Python unittest covers plugin_api (hosts/hermes/test_dashboard.py).
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dash = join(root, 'hosts/hermes/ardhan/dashboard')
const bundle = readFileSync(join(dash, 'dist/index.js'), 'utf8')
const NOW = 1_800_000_000_000
const MIN = 60_000

const SAMPLE = {
  at: NOW,
  needsYou: [{ id: 'A-1', title: 'Add login', repo: 'shop', stage: 'ready', mr: 'https://example.test/mr/1', ticket: '#12', startedAt: NOW - 30 * MIN, updatedAt: NOW, you: 'You: approve marking the MR ready', why: 'Checks and review passed', at: NOW - MIN }],
  running: [{ id: 'A-2', title: 'Fix cart', repo: 'shop', stage: 'implement', startedAt: NOW - 18 * MIN, updatedAt: NOW, now: 'implementer · claude-sonnet-5-5 · high · 1m 29s · editing', step: 'step 2 of 5', spent: '18m', left: '~3–9m left', tasks: [{ id: 'T1', state: 'merged', title: 'Read model' }, { id: 'T2', state: 'running', title: 'Local page' }] }],
  recent: [{ id: 'A-3', title: 'Old thing', repo: 'shop', stage: 'done', mr: 'https://example.test/mr/3', startedAt: NOW - 90 * MIN, updatedAt: NOW - 60 * MIN, outcome: 'done', spentMs: 18 * MIN, tokens: 1500, cached: 48_000 }],
}

/** A tiny React: elements are { type, props, children }; hooks keep state in slots; a state change re-renders. */
function load({ fetchJSON, components } = {}) {
  const slots = []
  const timers = []
  let idx = 0
  let Page
  let dirty = false
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const i = idx++
      if (!(i in slots)) slots[i] = initial
      return [slots[i], (v) => { slots[i] = v; dirty = true }]
    },
    useEffect(fn) {
      const i = idx++
      if (!(i in slots)) slots[i] = fn()
    },
  }
  const fn = (tag) => (props) => ({ type: tag, props, children: [props.children].flat(Infinity) })
  const sdk = {
    React: react,
    hooks: { useState: react.useState, useEffect: react.useEffect },
    components: components ?? { Card: fn('card'), CardHeader: fn('card-header'), CardTitle: fn('card-title'), CardContent: fn('card-content') },
    ...(fetchJSON && { fetchJSON }),
  }
  const registered = {}
  const window = { __HERMES_PLUGIN_SDK__: sdk, __HERMES_PLUGINS__: { register: (name, c) => { registered[name] = c; Page = c } } }
  vm.runInNewContext(bundle, { window, setInterval: (f, ms) => { timers.push(ms); return timers.length }, clearInterval() {}, fetch: () => Promise.reject(new Error('no network')) })
  const flat = (n, out = []) => { // expand function components, collect elements
    if (n == null || n === false) return out
    if (typeof n !== 'object') { out.push({ text: String(n) }); return out }
    if (typeof n.type === 'function') return flat(n.type({ ...n.props, children: n.children }), out)
    out.push(n)
    n.children.forEach((c) => flat(c, out))
    return out
  }
  const render = () => { idx = 0; return flat(Page()) }
  const settle = async () => { render(); for (let i = 0; i < 5; i++) { await Promise.resolve(); if (dirty) { dirty = false; render() } } return render() }
  const text = (els) => els.filter((e) => e.text !== undefined).map((e) => e.text).join('')
  return { registered, timers, render, settle, text }
}

test('the bundle registers "ardhan" and polls every 3 s', async () => {
  const urls = []
  const d = load({ fetchJSON: (u) => { urls.push(u); return Promise.resolve(SAMPLE) } })
  assert.deepEqual(Object.keys(d.registered), ['ardhan'])
  await d.settle()
  assert.deepEqual(urls, ['/api/plugins/ardhan/board'])
  assert.deepEqual(d.timers, [3000])
})

test('it renders Needs you, Running and Recent in order, with the You: line first and MR links in a new tab', async () => {
  const d = load({ fetchJSON: () => Promise.resolve(SAMPLE) })
  const els = await d.settle()
  const titles = els.filter((e) => e.type === 'card-title').map((e) => d.text(flat1(e)))
  assert.deepEqual(titles, ['Needs you', 'Running', 'Recent'])
  const t = d.text(els)
  assert.ok(t.indexOf('You: approve marking the MR ready') < t.indexOf('Add login'))
  assert.ok(t.includes('▶ NOW implementer · claude-sonnet-5-5 · high · 1m 29s · editing'))
  assert.ok(t.includes('step 2 of 5'))
  assert.ok(t.includes('✔ T1 merged · Read model'))
  assert.ok(t.includes('▶ T2 running · Local page'))
  assert.ok(t.includes('done · 18m · 1.5k new · 48k cached'))
  const links = els.filter((e) => e.type === 'a')
  assert.deepEqual(links.map((a) => a.props.href), ['https://example.test/mr/1', 'https://example.test/mr/3'])
  assert.ok(links.every((a) => a.props.target === '_blank' && a.props.rel.includes('noopener')))
  assert.ok(!t.includes('Nothing running'))
})

test('it escapes data: no innerHTML, text is passed as React children', async () => {
  assert.ok(!/innerHTML|dangerouslySetInnerHTML/.test(bundle))
  const evil = structuredClone(SAMPLE)
  evil.needsYou[0].title = '<img src=x onerror=alert(1)>'
  const d = load({ fetchJSON: () => Promise.resolve(evil) })
  const els = await d.settle()
  assert.ok(d.text(els).includes('<img src=x onerror=alert(1)>')) // plain text node, not a parsed element
  assert.ok(!els.some((e) => e.type === 'img'))
})

test('an empty board shows the one-line hint', async () => {
  const d = load({ fetchJSON: () => Promise.resolve({ at: NOW, needsYou: [], running: [], recent: [] }) })
  const t = d.text(await d.settle())
  assert.ok(t.includes('Nothing running. A plain request in chat is enough: /ardhan run <goal or ticket ref>. It starts when nothing is open (assumptions come with their sources), else it asks you first.'))
})

test('a failed fetch or a CLI error shows "Ardhan board is not reachable"', async () => {
  const down = load({ fetchJSON: () => Promise.reject(new Error('502')) })
  assert.ok(down.text(await down.settle()).includes('Ardhan board is not reachable'))
  const err = load({ fetchJSON: () => Promise.resolve({ error: 'node missing' }) })
  const t = err.text(await err.settle())
  assert.ok(t.includes('Ardhan board is not reachable: node missing'))
  assert.ok(!t.includes('Needs you'))
})

test('a host without Card components still renders the three titles with plain elements', async () => {
  const d = load({ fetchJSON: () => Promise.resolve(SAMPLE), components: {} })
  const els = await d.settle()
  assert.deepEqual(els.filter((e) => e.type === 'h2').map((e) => d.text(flat1(e))), ['Needs you', 'Running', 'Recent'])
})

function flat1(e) { return e.children.flat(Infinity).map((c) => ({ text: String(c) })) }

const py = spawnSync('python3', ['--version'])
const skip = py.error ? 'python3 is not installed: the dashboard API test was not run' : false
if (skip) console.log(`# ${skip}`)

test('Hermes dashboard API (python unittest)', { skip }, () => {
  const r = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', 'hosts/hermes', '-p', 'test_dashboard.py'], { cwd: root, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
})

test('manifest names the tab, entry and api', () => {
  const m = JSON.parse(readFileSync(join(dash, 'manifest.json'), 'utf8'))
  assert.deepEqual([m.name, m.label, m.icon, m.tab.path, m.entry, m.api], ['ardhan', 'Ardhan', 'Activity', '/ardhan', 'dist/index.js', 'plugin_api.py'])
})
