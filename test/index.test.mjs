import './own-temp.mjs' // first: `clean` and `_exec` delete old temporary files
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'
import { main } from '../bin/ardhan.mjs'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { sha256 } from '../src/engine.js'
import { nodeRunner } from '../src/proc.js'
import { toplevel } from '../src/repo.js'
import { stubLearn } from './learn-stub.mjs'

const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-idx-'))
  const g = (...a) => spawnSync('git', a, { cwd: dir })
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't')
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node -e 0' }, maxRounds: 4 }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  g('add', '-A'); g('commit', '-q', '-m', 'init')
  return dir
}

/** The plugin wired to fakes: a subprocess on spawnSync, the tool, the sidebar route and the session/event listener. */
function setup(subagents) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'ardhan-dsh-')) // no profile patch: every model allowed
  stubLearn() // src/index.js wires `learn`: never the installed one
  const handlers = {}
  const routes = {}
  let tool
  const spawn = ({ argv, cwd }) => {
    const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' })
    return { done: Promise.resolve({ exitCode: r.error ? 127 : r.status }), collected: { stdout: { readFrom: () => ({ text: r.stdout ?? '' }) }, stderr: { readFrom: () => ({ text: r.stderr ?? '' }) } } }
  }
  const ctx = {
    subprocess: { resolveExecutable: async (c) => c, spawn },
    get: (k) => {
      if (k === 'subagents') return subagents
      if (k === 'llm') return { listModels: async (p) => catalog[p].map((id) => ({ id })) }
      throw new Error(`no ${k}`)
    },
    on: (event, fn) => { handlers[event] = fn },
    effect: (fn) => { const r = fn(); if (r?.name === 'ardhan') tool = r },
    tools: { register: (t) => t },
    inject: (deps, fn) => deps[0] === 'connection' && fn({ get: () => ({ fetch: { register: (r) => { routes[r.path] = r } } }), effect: (f) => f() }),
  }
  apply(ctx, {})
  const events = []
  const session = { id: 's1', seq: 1, header: { cwd: null }, snapshotEvents: () => events }
  const agent = { session, followup() {} }
  const call = (args) => tool.execute(args, { agent, signal: new AbortController().signal })
  const sidebar = async () => (await (await routes['/api/ardhan.state'].fetch(new Request('http://x/', { method: 'POST', body: JSON.stringify({ payload: {} }) }))).json()).result.value
  const say = (text) => events.push({ type: 'user/message', seq: events.length + 5, data: { source: { kind: 'user' }, id: String(events.length), content: [{ type: 'text', text }] } })
  return { call, sidebar, session, handlers, say, agent }
}

test('skip_plan gives the run its criteria, so the Checklist shows', async () => {
  const repo = makeRepo()
  const t = setup()
  t.session.header.cwd = repo
  await t.call({ action: 'plan', goal: 'set a to 2', skip_plan: true })
  const [r] = (await t.sidebar()).runs
  assert.deepEqual(r.criteria.map((c) => [c.id, c.status]), [['AC1', 'pending']])
})

test('todo_write lands on the agent that wrote it, also across agents within one second', async () => {
  const repo = makeRepo()
  const tool = (name, args) => ({ type: 'tool/call', data: { name, arguments: JSON.stringify(args) } })
  let t
  const fire = (id, event) => new Promise((resolve) => setTimeout(() => { t.handlers['session/event']({ id }, event); resolve() }, 20))
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      const n = (subagents.n[role] = (subagents.n[role] || 0) + 1)
      const id = `${role}${n}`
      const result = (async () => {
        if (role === 'implementer' || role === 'repairer') writeFileSync(join(spec.request.cwd, 'app.js'), `export const a = ${n + 1}\n`)
        if (role === 'reviewer' && n === 1) { await fire(id, tool('read', { file_path: 'app.js' })); return { stopReason: 'completed', output: [], structured: { ready: false, summary: 'x', criteria: [], findings: [{ severity: 'MAJOR', title: 'wrong', file: 'app.js', line: 1, detail: 'a must be 3' }] } } }
        if (role === 'repairer') await fire(id, tool('todo_write', { todos: [{ content: 'fix it', status: 'in_progress' }, { content: 'rerun', status: 'pending' }] }))
        await fire(id, tool('todo_write', 'not json {')) // bad arguments: ignored, never throws
        return { stopReason: 'completed', output: [{ type: 'text', text: 'ok' }], structured: role.includes('review') ? { ready: true, summary: 'ok', criteria: [], findings: [] } : undefined }
      })()
      return { childId: id, result, dispose: async () => {} }
    },
    n: {},
  }
  t = setup(subagents)
  t.session.header.cwd = repo
  await t.call({ action: 'plan', goal: 'a=3', skip_plan: true })
  t.say('yes, go ahead')
  await t.call({ action: 'approve' })
  await t.call({ action: 'start' })
  let r
  for (let i = 0; i < 100; i++) { r = (await t.sidebar()).runs[0]; if (r.stage === 'ready' || r.stage === 'blocked') break; await new Promise((s) => setTimeout(s, 100)) }
  assert.equal(r.stage, 'ready', JSON.stringify(r.blocked))
  await new Promise((s) => setTimeout(s, 1300)) // the coalesced writes land
  r = (await t.sidebar()).runs[0]
  const rep = r.agents.find((a) => a.role === 'repairer')
  assert.deepEqual(rep.todos, [{ content: 'fix it', status: 'in_progress' }, { content: 'rerun', status: 'pending' }])
  assert.ok(r.agents.filter((a) => a.role !== 'repairer').every((a) => !a.todos), 'no other agent got the todos')
  assert.match(r.agents.find((a) => a.role === 'reviewer').activity, /^read/)
})

test('start: a tester-backed run that ends waiting on the main chat reports the wait and its next step, not "stopped: undefined"', async () => {
  const repo = makeRepo()
  const followups = []
  let t
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      const id = `${role}${(subagents.n = (subagents.n ?? 0) + 1)}`
      const result = (async () => {
        if (role === 'implementer' || role === 'repairer') writeFileSync(join(spec.request.cwd, 'app.js'), 'export const a = 3\n')
        // the tester writes no manifest: its cases stay not-run for the main chat
        return { stopReason: 'completed', output: [{ type: 'text', text: 'ok' }], structured: role.includes('review') ? { ready: true, summary: 'ok', criteria: [], findings: [] } : undefined }
      })()
      return { childId: id, result, dispose: async () => {} }
    },
  }
  t = setup(subagents)
  t.session.header.cwd = repo
  t.followups = followups
  t.agent.followup = (m) => followups.push(JSON.stringify(m))
  await t.call({ action: 'plan', goal: 'a=3', skip_plan: true })
  const store = new Store()
  const [{ id }] = store.list(1)
  const text = `${store.get(id).spec.text}## Real test\n- AC1 · CLI · input: node app.js · expected: prints 3\n`
  store.update(id, (x) => { x.spec = { ...x.spec, text, sha256: sha256(text) }; x.criteria = parseCriteria(text) })
  t.say('yes, go ahead')
  await t.call({ action: 'approve' })
  await t.call({ action: 'start' })
  for (let i = 0; i < 100 && !followups.length; i++) await new Promise((s) => setTimeout(s, 100))
  const r = store.get(id)
  assert.equal(r.stage, 'review', JSON.stringify(r.blocked ?? r.notes.at(-1)))
  assert.ok(r.mainChat)
  assert.equal(followups.length, 1)
  assert.doesNotMatch(followups[0], /stopped: |undefined/)
  assert.match(followups[0], new RegExp(`Run ${id} finished and waits on you: run ${id} waits on the main chat: 1 real-test cases not run \\(AC1#1\\)`))
  assert.match(followups[0], new RegExp(`ardhan proof-report ${id} --manifest `))
})

test('clean: the tool action and `ardhan clean` are one clean: same lines, and both settle the MR of a waiting run first', async () => {
  const t = setup()
  const repo = await toplevel(nodeRunner(), makeRepo())
  t.session.header.cwd = repo
  const store = new Store() // the files under ARDHAN_HOME: the tool and the CLI see the same runs
  const finished = ['a', 'b'].map((goal) => {
    const r = store.save(newRun(store, { sessionId: 's', repo, goal }))
    store.update(r.id, (x) => { x.stage = 'done'; x.worktree = { path: join(repo, '..', `gone-${r.id}`), branch: `feat/${r.id}` } })
    return r.id
  })
  const waiting = store.save(newRun(store, { sessionId: 's', repo, goal: 'c' })).id
  store.update(waiting, (x) => { x.stage = 'ready'; x.mr = { url: 'https://gitlab.example.com/g/p/-/merge_requests/7', forge: 'gitlab', createdAt: Date.now() } })
  const again = () => { // the same store state before each clean
    for (const id of finished) store.update(id, (x) => { x.worktree.removed = false })
    store.update(waiting, (x) => { delete x.mrSeenAt })
  }
  const viaTool = await t.call({ action: 'clean' })
  assert.ok(store.get(waiting).mrSeenAt > 0, 'the tool settles MRs')
  again()
  const lines = []
  assert.equal(await main(['clean', '--repo', repo], (s) => lines.push(s)), 0)
  assert.ok(store.get(waiting).mrSeenAt > 0, 'the CLI settles MRs')
  assert.equal(viaTool, lines.join('\n'))
  assert.equal(viaTool.split('\n').length, 2)
  assert.match(viaTool, /^removed .*gone-A-/)
  assert.equal(await t.call({ action: 'clean' }), 'No finished worktrees to clean.')
})
