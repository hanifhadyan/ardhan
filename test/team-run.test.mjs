// Team mode, phase 2b-2: a spec with tasks is built by parallel engineers, an integrator merges each finished task
// into the run's branch, and the merged branch gets one verification round (whole-suite checks, senior review).
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, freshAttempts } from '../src/engine.js'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { tasksOf } from '../src/team.js'
import { statusText } from '../bin/ardhan.mjs'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const write = (dir, file, text) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text) }

const spec = (tasks) => `# Team plan
## Goal
Build the files.
## Acceptance criteria
- [ ] AC1: every file exists
## Tasks
${tasks.map(([id, files, depends]) => `### ${id}: Build ${id}\n- Files: ${files}\n${depends ? `- Depends: ${depends}\n` : ''}- Done when: ${files} is built\n`).join('')}`

const clear = { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: [] } }
const taskOf = (req) => /Your task: (T\d+)/.exec(req.prompt[0].text)?.[1]
const reviewedTask = (req) => /review ONLY task (T\d+)/.exec(req.prompt[0].text)?.[1]

async function makeRepo(extra = {}, files) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-teamrun-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, ...extra }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  write(dir, 'lib/sub/shared.js', 'export const s = 0\n')
  files?.(dir)
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function fakeSubagents(script) {
  const calls = []
  return {
    calls,
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      const o = spec.request.agentOptions
      calls.push({ role, cwd: spec.request.cwd, prompt: spec.request.prompt[0].text, model: o.model, effort: o.reasoningEffort })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: answer.stopReason ?? 'completed', diagnostic: answer.error, output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

/** A saved run with the plan's tasks (validated by tasksOf like a real spec). `script(role, req, n, run)` answers the agents. */
async function setup(plan, script, { extra, tasks: edit, files } = {}) {
  const repo = await makeRepo(extra, files)
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const text = spec(plan)
  const t = { id: null }
  const subagents = fakeSubagents((role, req, n) => script(role, req, n, t))
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const tasks = tasksOf(text)
  edit?.(tasks)
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team plan', text, sha256: 'x' }, criteria: parseCriteria(text), tasks })
  t.id = r.id
  return { repo, store, engine, subagents, id: r.id, get: () => store.get(r.id) }
}

const isAncestor = async (dir, a, b) => (await git(run, dir, ['merge-base', '--is-ancestor', a, b])).code === 0

test('a diamond plan: T2 and T3 run at the same time, T4 starts from a commit with both merged', async () => {
  let cur = 0
  let max = 0
  const t4 = {}
  const up = new Set() // T2 and T3 each wait for the other to start: the overlap is made, not hoped for in a 100 ms window
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js', 'T1'], ['T3', 'src/c.js', 'T1'], ['T4', 'src/d.js', 'T2, T3']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') {
      if (id === 'T4') { t4.hasB = existsSync(join(req.cwd, 'src/b.js')); t4.hasC = existsSync(join(req.cwd, 'src/c.js')) }
      cur++; max = Math.max(max, cur)
      if (id === 'T2' || id === 'T3') { up.add(id); for (let i = 0; i < 500 && up.size < 2; i++) await sleep(10) } else await sleep(100) // 5 s at most: a serial engine fails the max check below
      write(req.cwd, `src/${{ T1: 'a', T2: 'b', T3: 'c', T4: 'd' }[id]}.js`, `export const ${id} = 1\n`)
      cur--
      return { text: 'done' }
    }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(max, 2, 'T2 and T3 overlapped, nothing else did')
  assert.deepEqual([t4.hasB, t4.hasC], [true, true])
  const [t1, t2, t3, tt4] = out.tasks
  assert.deepEqual(out.tasks.map((x) => x.state), ['merged', 'merged', 'merged', 'merged'])
  // T4's worktree starts on a commit that contains the merges of T2 and T3
  assert.ok(await isAncestor(out.worktree.path, t2.mergedHead, tt4.worktree.baseCommit))
  assert.ok(await isAncestor(out.worktree.path, t3.mergedHead, tt4.worktree.baseCommit))
  // T2 and T3 start from T1's merge, not from the run's base
  assert.equal(t2.worktree.baseCommit, t1.mergedHead)
  assert.equal(t3.worktree.baseCommit, t1.mergedHead)
  for (const f of ['a', 'b', 'c', 'd']) assert.ok(existsSync(join(out.worktree.path, `src/${f}.js`)), f)
  // the task entries carry what the live view and the CLI show
  for (const x of out.tasks) {
    assert.ok(x.mergedHead?.length === 40 && x.stage && x.round >= 1, JSON.stringify(x))
    assert.ok(x.agents.length >= 2 && x.agents.every((a) => out.agents.find((y) => y.id === a)?.task === x.id))
  }
  assert.equal(new Set(out.agents.map((a) => a.id)).size, out.agents.length, 'agent ids are unique')
  assert.deepEqual(out.criteria.map((c) => c.status), ['done'])
  assert.match(statusText(out), /^T1 merged\nT2 merged\nT3 merged\nT4 merged$/m)
})

test('task units review with task_reviewer and never cross-check; the whole branch uses reviewer and the cross-check rules', async () => {
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, id === 'T1' ? 'src/a.js' : 'src/b.js', `export const x = '${id}'\n`); return {} }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  }, { extra: { crossCheck: 'always' } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  const taskReviews = t.subagents.calls.filter((c) => c.role === 'reviewer' && c.cwd !== wt)
  assert.equal(taskReviews.length, 2)
  assert.ok(taskReviews.every((c) => c.model === 'claude-sonnet-5-5' && c.effort === 'high'), JSON.stringify(taskReviews.map((c) => [c.model, c.effort])))
  assert.ok(taskReviews.every((c) => c.prompt.includes('review ONLY task')))
  // whole branch: Opus review of the full spec plus the one cross-check, both on the run's worktree
  const whole = t.subagents.calls.filter((c) => c.cwd === wt)
  assert.deepEqual(whole.map((c) => c.role).sort(), ['cross-check', 'reviewer'])
  assert.equal(whole.find((c) => c.role === 'reviewer').model, 'claude-opus-5-5')
  assert.ok(!whole.find((c) => c.role === 'reviewer').prompt.includes('ONLY task'))
  assert.equal(t.subagents.calls.filter((c) => c.role === 'cross-check').length, 1)
})

test('a stop while a task reviewer runs ends the team run as cancelled, not task_blocked / unverified', async () => {
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, id === 'T1' ? 'src/a.js' : 'src/b.js', `export const x = '${id}'\n`); return {} }
    if (reviewedTask(req)) { t.engine.cancel(t.id); return { stopReason: 'cancelled', error: 'reviewer stopped' } }
    return clear
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked))
  assert.equal(out.blocked.reason, 'cancelled')
  assert.equal(out.blocked.detail, 'stopped by you')
})

test('the integration round skips the implementer, and a MAJOR finding on the merged branch gets one repair round on the run worktree', async () => {
  let wholeReviews = 0
  let repairBrief = ''
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, id === 'T1' ? 'src/a.js' : 'src/b.js', `export const x = '${id}'\n`); return {} }
    if (role === 'repairer') { repairBrief = req.prompt[0].text; write(req.cwd, 'src/glue.js', 'export const glue = 1\n'); return { text: 'added glue' } }
    if (reviewedTask(req)) return { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } }
    wholeReviews++
    if (wholeReviews > 1) return clear
    return { structured: { ready: false, summary: 'tasks do not fit', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: [{ severity: 'MAJOR', title: 'a and b are not wired together', file: 'src/a.js', line: 1, detail: 'nothing imports b', fix: 'add glue' }] } }
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  assert.deepEqual(t.subagents.calls.filter((c) => c.cwd === wt).map((c) => c.role), ['reviewer', 'repairer', 'reviewer'])
  assert.match(repairBrief, /merged work of the whole team/)
  assert.match(repairBrief, /a and b are not wired together/)
  assert.equal(out.history.length, 2)
  assert.equal(out.history[0].items.length, 1)
  assert.deepEqual(out.history[1].items, [])
  assert.ok(existsSync(join(wt, 'src/glue.js')))
  assert.equal(out.ready.head, (await git(run, wt, ['rev-parse', 'HEAD'])).stdout.trim())
  // no implementer ever worked on the run's worktree
  assert.ok(!t.subagents.calls.some((c) => c.role === 'implementer' && c.cwd === wt))
})

test('a merge conflict goes back to the task once; the engineer resolves it and the merge succeeds', async () => {
  // shortcut in team.js: a glob is not compared with a directory, so these plans validate although both own lib/sub/shared.js
  const t = await setup([['T1', 'lib/sub/'], ['T2', 'lib/**/*.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') {
      await sleep(50)
      write(req.cwd, id === 'T1' ? 'lib/sub/one.js' : 'lib/x/two.js', `export const own = '${id}'\n`)
      write(req.cwd, 'lib/sub/shared.js', `export const s = '${id}'\n`) // both engineers edit the same line
      return {}
    }
    if (role === 'repairer') {
      const markers = readFileSync(join(req.cwd, 'lib/sub/shared.js'), 'utf8')
      assert.match(markers, /<<<<<<<[\s\S]*>>>>>>>/, 'the conflict markers are in the task worktree')
      write(req.cwd, 'lib/sub/shared.js', 'export const s = \'T1+T2\'\n')
      return { text: 'resolved' }
    }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(out.tasks.map((x) => x.state), ['merged', 'merged'])
  const repairs = t.subagents.calls.filter((c) => c.role === 'repairer')
  assert.equal(repairs.length, 1)
  assert.match(repairs[0].prompt, /Merging the run branch feat\/\S+ into your task branch stopped on conflicts in: lib\/sub\/shared\.js/)
  assert.match(repairs[0].prompt, /keeping both sides' intent, then git add and git commit/)
  const conflicted = out.tasks.find((x) => x.id === taskOf({ prompt: [{ text: repairs[0].prompt }] }))
  assert.equal(conflicted.counts['merge:' + conflicted.id], 1)
  assert.ok(conflicted.history.length >= 2) // its history carried on
  // the merge commit of that task branch (finished by the engine) has the repo identity
  assert.equal((await git(run, out.worktree.path, ['log', '-1', '--format=%an %ae %cn %ce', conflicted.worktree.branch])).stdout.trim(), 't t@t t t@t')
  assert.equal(readFileSync(join(out.worktree.path, 'lib/sub/shared.js'), 'utf8'), "export const s = 'T1+T2'\n")
  assert.equal((await git(run, out.worktree.path, ['status', '--porcelain'])).stdout.trim(), '')
})

test('a second conflict for the same task blocks it with merge_conflict', async () => {
  const t = await setup([['T1', 'lib/sub/'], ['T2', 'lib/**/*.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') {
      await sleep(50)
      write(req.cwd, id === 'T1' ? 'lib/sub/one.js' : 'lib/x/two.js', `export const own = '${id}'\n`)
      write(req.cwd, 'lib/sub/shared.js', `export const s = '${id}'\n`)
      return {}
    }
    if (role === 'repairer') {
      write(req.cwd, 'lib/sub/shared.js', 'export const s = \'resolved\'\n')
      // meanwhile the run branch moves on and changes the same line again, so the next merge conflicts too
      const rw = t.get().worktree.path
      write(rw, 'lib/sub/shared.js', 'export const s = \'moved on\'\n')
      await git(run, rw, ['add', '-A']); await git(run, rw, ['commit', '-q', '-m', 'moved on'])
      return {}
    }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'task_blocked')
  const bad = out.tasks.find((x) => x.state === 'blocked')
  assert.equal(bad.blocked.reason, 'merge_conflict')
  assert.match(out.blocked.detail, new RegExp(`${bad.id} blocked \\(merge_conflict: conflicts in lib/sub/shared\\.js\\)`))
  assert.equal(t.subagents.calls.filter((c) => c.role === 'repairer').length, 1) // no second repair
})

test('a blocked task stops only its dependents; the run ends task_blocked and names them', async () => {
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js'], ['T3', 'src/c.js', 'T2']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') {
      if (id === 'T2') return { text: 'BLOCKED: need src/index.js changed' }
      write(req.cwd, 'src/a.js', 'export const a = 1\n'); return {}
    }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'task_blocked')
  assert.deepEqual(out.tasks.map((x) => x.state), ['merged', 'blocked', 'pending'])
  assert.equal(out.tasks[1].blocked.reason, 'needs_info')
  assert.match(out.blocked.detail, /T2 blocked \(needs_info: need src\/index\.js changed\)/)
  assert.match(out.blocked.detail, /depend on a blocked task: T3/)
  assert.ok(!t.subagents.calls.some((c) => taskOf({ prompt: [{ text: c.prompt }] }) === 'T3'), 'T3 never started')
  assert.ok(!t.subagents.calls.some((c) => c.cwd === out.worktree.path), 'no integration round')
  assert.match(statusText(out), /T2 blocked · needs_info\nT3 pending/)
})

test('a usage limit stops new starts, running tasks finish, the run pauses; resume goes on', async () => {
  let limited = true
  const started = []
  const script = async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') {
      started.push(id)
      if (limited && id === 'T1') return { stopReason: 'error', error: "You've hit your usage limit (429)" }
      await sleep(50)
      write(req.cwd, `src/${id}.js`, `export const x = '${id}'\n`); return {}
    }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  }
  const t = await setup([['T1', 'src/T1.js'], ['T2', 'src/T2.js'], ['T3', 'src/T3.js']], script, { extra: { maxEngineers: 2 } })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'paused')
  assert.equal(first.paused.provider, 'claude')
  assert.deepEqual(started.sort(), ['T1', 'T2'], 'T3 never started once the limit was hit')
  assert.deepEqual(first.tasks.map((x) => x.state), ['pending', 'merged', 'pending']) // T2 finished and merged meanwhile
  // after a crash a task can still say `running`: resume puts it back to pending, keeping worktree and history
  const wtT1 = first.tasks[0].worktree
  t.store.update(t.id, (r) => { r.tasks[0].state = 'running' })
  limited = false
  started.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(started.sort(), ['T1', 'T3'])
  assert.deepEqual(out.tasks.map((x) => x.state), ['merged', 'merged', 'merged'])
  assert.deepEqual(out.tasks[0].worktree, wtT1)
  assert.equal(out.paused, undefined)
})

test('maxEngineers also bounds conflict repairs: a ready task holds its slot until it is merged', async () => {
  let cur = 0
  let max = 0
  const up = new Set() // T1 and T2 start together and each waits for the other, so two engineers really overlap
  const busy = async (ms, id) => { cur++; max = Math.max(max, cur); if (id) { up.add(id); for (let i = 0; i < 500 && up.size < 2; i++) await sleep(10) } else await sleep(ms); cur-- } // 5 s at most: no overlap fails the max check below
  const t = await setup([['T1', 'lib/sub/'], ['T2', 'lib/**/*.js'], ['T3', 'src/c.js'], ['T4', 'src/d.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') {
      await busy(150, (id === 'T1' || id === 'T2') && id)
      if (id === 'T1' || id === 'T2') {
        write(req.cwd, id === 'T1' ? 'lib/sub/one.js' : 'lib/x/two.js', `export const own = '${id}'\n`)
        write(req.cwd, 'lib/sub/shared.js', `export const s = '${id}'\n`)
      } else write(req.cwd, `src/${id === 'T3' ? 'c' : 'd'}.js`, `export const x = '${id}'\n`)
      return {}
    }
    if (role === 'repairer') { await busy(150); write(req.cwd, 'lib/sub/shared.js', "export const s = 'both'\n"); return {} }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  }, { extra: { maxEngineers: 2 } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(t.subagents.calls.filter((c) => c.role === 'repairer').length, 1, 'the conflict was repaired')
  assert.equal(max, 2, 'never more than maxEngineers engineers at once')
})

test('resuming a blocked team run retries the blocked task with the note and keeps merged tasks', async () => {
  let fixed = false
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js'], ['T3', 'src/c.js', 'T1']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer' || role === 'repairer') {
      if (id === 'T1' && !fixed) return { text: 'BLOCKED: need a decision' }
      write(req.cwd, `src/${{ T1: 'a', T2: 'b', T3: 'c' }[id]}.js`, `export const x = '${id}'\n`); return {}
    }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.blocked.reason, 'task_blocked')
  assert.deepEqual(first.tasks.map((x) => x.state), ['blocked', 'merged', 'pending'])
  const mergedB = first.tasks[1].mergedHead
  fixed = true
  t.subagents.calls.length = 0
  t.engine.retryTasks(t.id, { fp: 'note:1', text: 'The user says: use the new API' })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(out.tasks.map((x) => x.state), ['merged', 'merged', 'merged'])
  assert.equal(out.tasks[1].mergedHead, mergedB, 'a merged task is not touched')
  const retried = t.subagents.calls.filter((c) => taskOf({ prompt: [{ text: c.prompt }] }) === 'T1' && (c.role === 'implementer' || c.role === 'repairer'))
  assert.match(retried[0].prompt, /The user says: use the new API/)
  assert.ok(!t.subagents.calls.some((c) => taskOf({ prompt: [{ text: c.prompt }] }) === 'T2'), 'T2 did not run again')
})

test('a task that breaks a test no task owns is merged; the integration round repairs it on the run worktree and the run ends ready', async () => {
  delete process.env.NODE_TEST_CONTEXT // set by the outer `node --test`: a nested `node --test` would skip its files
  const guard = (want) => `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { a } from '../src/a.js'\ntest('guard: a is ${want}', () => assert.equal(a, ${want}))\n`
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, id === 'T1' ? 'src/a.js' : 'src/b.js', `export const ${id === 'T1' ? 'a' : 'b'} = 1\n`); return {} }
    if (role === 'repairer') { write(req.cwd, 'test/guard.test.mjs', guard(1)); return { text: 'the guard test now expects a = 1' } }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  }, { extra: { checks: { unit: 'node --test test/guard.test.mjs' } }, files: (dir) => { write(dir, 'src/a.js', 'export const a = 0\n'); write(dir, 'test/guard.test.mjs', guard(0)) } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  // T1 handed the failure over: no repair on its worktree, its head is not a checked head
  const [t1, t2] = out.tasks
  assert.deepEqual([t1.state, t2.state], ['merged', 'merged'])
  assert.deepEqual(t1.history[0].handed, [{ file: 'test/guard.test.mjs', name: 'guard: a is 0' }])
  assert.equal(t1.checkedHead, undefined)
  assert.ok(out.notes.some((n) => /handed to the integration round .*guard: a is 0/.test(n.text)))
  // the integration round got it as a check item and its repairer fixed it
  const repairs = t.subagents.calls.filter((c) => c.role === 'repairer')
  assert.deepEqual(repairs.map((c) => c.cwd), [wt])
  assert.match(repairs[0].prompt, /Check `unit` fails/)
  assert.match(repairs[0].prompt, /guard: a is 0/)
  assert.match(out.history[0].items[0], /^check:/)
  assert.deepEqual(out.history.at(-1).items, [])
  assert.equal(out.history.at(-1).results[0].status, 'PASS')
  assert.equal(readFileSync(join(wt, 'test/guard.test.mjs'), 'utf8'), guard(1))
  assert.equal(out.ready.head, (await git(run, wt, ['rev-parse', 'HEAD'])).stdout.trim())
})

test('a run without tasks runs the old path', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => { if (role === 'implementer') write(req.cwd, 'app.js', 'export const a = 2\n'); return role === 'implementer' ? {} : clear })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready')
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
  assert.equal(subagents.calls[1].model, 'claude-opus-5-5')
})

test('statusText: one line per task above the agents', () => {
  const r = {
    id: 'A-1', goal: 'g', spec: { title: 'Team plan' }, stage: 'implement', round: 1, checks: {}, notes: [], usage: { input: 1, output: 2, cacheRead: 0 },
    tasks: [{ id: 'T1', state: 'merged', stage: 'review', round: 1 }, { id: 'T2', state: 'running', stage: 'repair', round: 2, agents: ['implementer-t2-a', 'repairer-t2-b'] }],
    agents: [{ id: 'implementer-t2-a', role: 'implementer', model: 'claude-opus-5-5', status: 'done' }, { id: 'repairer-t2-b', role: 'repairer', model: 'claude-sonnet-5-5', status: 'running' }],
  }
  const lines = statusText(r).split('\n')
  assert.equal(lines[1], 'T1 merged')
  assert.equal(lines[2], 'T2 running · repair 2 · claude-sonnet-5-5')
  assert.match(lines[3], /^ {2}implementer on claude-opus-5-5/)
})

test('a team run stopped before its first integration round was recorded: a pending note still gets a repairer on round 1, with the note in its brief', async () => {
  let t
  let stopped = false
  const wt = () => t.get().worktree.path
  t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, id === 'T1' ? 'src/a.js' : 'src/b.js', `export const x = '${id}'\n`); return {} }
    if (role === 'repairer') { write(req.cwd, 'src/glue.js', 'export const glue = 1\n'); return { text: 'did what the note says' } }
    if (reviewedTask(req)) return { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } }
    if (!stopped) { stopped = true; t.engine.cancel(t.id); return { stopReason: 'error', error: 'cancelled' } } // the user stops the run in the first integration review
    return clear
  })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'cancelled')
  assert.deepEqual(first.tasks.map((x) => x.state), ['merged', 'merged'])
  assert.equal(first.history.length, 0) // stopped before the first integration round was recorded
  // `ardhan resume --note`
  t.store.update(t.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null; x.pendingItems = [{ fp: 'note:1', text: 'The user says: also add src/glue.js' }] })
  t.subagents.calls.length = 0
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const onRun = t.subagents.calls.filter((c) => c.cwd === wt())
  assert.equal(onRun[0].role, 'repairer') // not a verify-only integration round: the checks would have replaced the note
  assert.match(onRun[0].prompt, /The user says: also add src\/glue\.js/)
  assert.ok(existsSync(join(wt(), 'src/glue.js')))
})

test('a task whose check cannot start ends the whole team run as check_config with its detail; sibling tasks are not started after it', async () => {
  const t = await setup([['T1', 'src/a.js'], ['T2', 'src/b.js', 'T1'], ['T3', 'src/c.js']], async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, `src/${{ T1: 'a', T2: 'b', T3: 'c' }[id]}.js`, `export const ${id} = 1\n`); return { text: 'done' } }
    return reviewedTask(req) ? { structured: { ready: true, summary: 'task ok', criteria: [], findings: [] } } : clear
  }, { extra: { checks: { unit: 'NOPE_VAR=1 node check.mjs' }, maxEngineers: 1 } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'check_config', JSON.stringify(out.blocked))
  assert.match(out.blocked.detail, /check `unit` cannot start \(.*Command: `NOPE_VAR=1 node check\.mjs`/)
  assert.ok(!t.subagents.calls.some((c) => c.role === 'repairer' || c.role === 'debugger'))
  assert.ok(out.tasks.every((x) => x.state !== 'merged'), JSON.stringify(out.tasks.map((x) => x.state)))
  assert.ok(!t.subagents.calls.some((c) => c.role === 'implementer' && taskOf({ prompt: [{ text: c.prompt }] }) === 'T2'), 'a dependent never started')
})
