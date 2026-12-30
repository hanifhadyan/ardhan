// Parallel repair in a team run's combined verification round: the split rule, then the real engine with real git
// worktrees and scripted agents.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun, parseCriteria, BLOCKED } from '../src/store.js'
import { timelineOf } from '../src/timeline.js'
import { resolveRoles } from '../src/models.js'
import { tasksOf } from '../src/team.js'
import { repairLanes } from '../src/parallel-repair.js'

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

// ---------------------------------------------------------------- the split rule

const PLAN = tasksOf(spec([['T1', 'src/a.js'], ['T2', 'src/b.js'], ['T3', 'src/c.js'], ['T4', 'src/a.js, src/d.js', 'T1']]))
const item = (file, extra = '') => ({ fp: `review:${file}:x`, file, text: `[MAJOR] x (${file}:3). wrong ${extra}` })
const ids = (lanes) => lanes?.map((l) => [l.id, l.items.map((i) => i.file)])

test('words that only look like paths, and the finding\'s own bare name, do not stop a split', () => {
  const lanes = repairLanes([item('src/b.js', 'read/write in b.js, e.g. this.value'), item('src/c.js')], PLAN)
  assert.deepEqual(ids(lanes), [['T2', ['src/b.js']], ['T3', ['src/c.js']]])
})

test('findings of two independent tasks split, one lane each, with that task\'s files only', () => {
  const lanes = repairLanes([item('src/b.js'), item('src/c.js')], PLAN)
  assert.deepEqual(ids(lanes), [['T2', ['src/b.js']], ['T3', ['src/c.js']]])
  assert.deepEqual(lanes.map((l) => l.files), [['src/b.js'], ['src/c.js']])
})

test('three independent owners still make two lanes', () => {
  const plan = tasksOf(spec([['T1', 'src/a.js'], ['T2', 'src/b.js'], ['T3', 'src/c.js']]))
  const lanes = repairLanes([item('src/a.js'), item('src/b.js'), item('src/c.js')], plan)
  assert.deepEqual(lanes.map((l) => l.files), [['src/a.js', 'src/c.js'], ['src/b.js']])
})

test('anything shared, unowned, dependent or unattributed keeps one repairer', () => {
  const no = (items) => assert.equal(repairLanes(items, PLAN), null, items.map((i) => i.text).join(' | '))
  no([item('src/b.js'), item('src/b.js')]) // one owner
  no([item('src/b.js'), item('src/glue.js')]) // unowned
  no([item('src/a.js'), item('src/c.js')]) // src/a.js is T1's and T4's
  no([item('src/d.js'), item('src/b.js'), { ...item('src/b.js'), file: '' }]) // no file
  no([item('src/b.js', 'and src/c.js.'), item('src/c.js')]) // the text names the peer's file
  no([item('src/b.js', 'and c.js.'), item('src/c.js')]) // the same, by its bare name
  no([item('src/b.js', 'and src/glue.js.'), item('src/c.js')]) // the text names a file no task owns
  no([item('src/b.js'), item('src/c.js'), { fp: 'ac:AC1', text: 'AC1 is not met. Reviewer: no' }])
  no([item('src/b.js'), item('src/c.js'), { fp: 'note:1', text: 'The user says: also this' }])
  no([item('src/b.js'), item('src/c.js'), { fp: 'check:unit', text: 'check unit fails' }])
  const chain = tasksOf(spec([['T1', 'src/a.js'], ['T2', 'src/b.js', 'T1']]))
  assert.equal(repairLanes([item('src/a.js'), item('src/b.js')], chain), null)
})

// ---------------------------------------------------------------- the engine

const finding = (file) => ({ severity: 'MAJOR', title: `${file} is wrong`, file, line: 1, detail: 'the value is wrong', fix: 'export 2' })
const verdict = (files) => ({ structured: { ready: !files.length, summary: 's', criteria: [{ id: 'AC1', met: true, evidence: 'x' }], findings: files.map(finding) } })
const taskOf = (req) => /Your task: (T\d+)/.exec(req.prompt[0].text)?.[1]
const fileOf = { T1: 'src/a.js', T2: 'src/b.js' }

/**
 * A two-task team run, executed for real. The tasks build their files; the first review of the merged branch reports `found`,
 * later ones nothing. `repair(taskId | null, req, t)` answers a repairer (null: the one on the run worktree).
 */
async function team(found, repair, { plan = [['T1', 'src/a.js'], ['T2', 'src/b.js']], extra, before } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-prepair-'))
  await git(run, repo, ['init', '-q', '-b', 'main'])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  await git(run, repo, ['config', 'core.autocrlf', 'false']) // files are compared byte for byte
  write(repo, '.ardhan/project.json', JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, ...extra }))
  write(repo, 'check.mjs', '')
  write(repo, 'app.js', 'export const app = 1\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const t = { repo, repairs: [], reviews: 0, get: () => store.get(t.id) }
  const answer = async (role, req) => {
    const id = taskOf(req)
    if (role === 'implementer') { write(req.cwd, fileOf[id], 'export const v = 1\n'); return {} }
    if (role === 'repairer') {
      t.repairs.push({ id: id ?? null, cwd: req.cwd, prompt: req.prompt[0].text })
      return repair(id ?? null, req, t)
    }
    if (role !== 'reviewer' || /review ONLY task/.test(req.prompt[0].text)) return { structured: { ready: true, summary: 'ok', criteria: [], findings: [] } }
    return verdict(t.reviews++ ? [] : found)
  }
  const subagents = {
    async startActivation(s) {
      const a = await answer(s.label.replace('ardhan ', ''), s.request)
      return { childId: 'c', result: Promise.resolve({ stopReason: a.stopReason ?? 'completed', diagnostic: a.error, output: [{ type: 'text', text: a.text ?? 'done' }], structured: a.structured }), dispose: async () => {} }
    },
  }
  t.engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const text = spec(plan)
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team plan', text, sha256: 'x' }, criteria: parseCriteria(text), tasks: tasksOf(text) })
  t.id = r.id
  before?.(t)
  t.out = await t.engine.execute(t.id, {})
  return t
}

/** A repairer that fixes its own file, after both lanes have started (5 s at most: a serial engine then fails the overlap). */
function together(fix = (id, req) => write(req.cwd, fileOf[id], 'export const v = 2\n')) {
  const seen = { running: 0, max: 0, started: new Set() }
  const repair = async (id, req, t) => {
    seen.max = Math.max(seen.max, ++seen.running)
    seen.started.add(id)
    for (let i = 0; i < 500 && seen.started.size < 2; i++) await sleep(10)
    const answer = await fix(id, req, t)
    seen.running--
    return answer ?? { text: `fixed ${id}` }
  }
  return { seen, repair }
}

const read = (t, file) => readFileSync(join(t.out.worktree.path, file), 'utf8')
const show = async (t, ref, file) => (await git(run, t.repo, ['show', `${ref}:${file}`])).stdout
const notes = (t) => t.out.notes.map((n) => n.text).join('\n')
const revs = async (dir, range) => (await git(run, dir, ['rev-list', range])).stdout.split('\n').filter(Boolean)
const both = ['src/a.js', 'src/b.js']

test('two owned findings: two repairers at once from one head, merged, then checked and reviewed together', async () => {
  const { seen, repair } = together()
  const starts = []
  let current
  const t = await team(both, async (id, req, ctx) => {
    starts.push((await git(run, req.cwd, ['rev-parse', 'HEAD'])).stdout.trim())
    current = ctx.get().steps.filter((s) => s.state === 'running' && !s.task).map((s) => s.key)
    return repair(id, req, ctx)
  })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(seen.max, 2)
  assert.equal(starts.length, 2)
  assert.equal(starts[0], starts[1])
  assert.deepEqual(t.repairs.map((r) => r.id).sort(), ['T1', 'T2'])
  assert.deepEqual(t.repairs.map((r) => r.cwd).sort(), t.out.tasks.map((x) => x.worktree.path).sort())
  assert.match(t.repairs.find((r) => r.id === 'T2').prompt, /Files you own: src\/b\.js[\s\S]*src\/b\.js is wrong/)
  assert.doesNotMatch(t.repairs.find((r) => r.id === 'T2').prompt, /src\/a\.js is wrong/)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
  assert.equal(t.reviews, 2) // the integrated tree got its own review
  assert.equal(t.out.ready.head, (await git(run, t.out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.equal(t.out.verified.head, t.out.ready.head)
  const agents = t.out.agents.filter((a) => a.role === 'repairer')
  assert.deepEqual(agents.map((a) => [a.task, a.status]).sort(), [['T1', 'done'], ['T2', 'done']])
  // the views read only steps with no task: the round still shows its repair, while it runs and after
  assert.deepEqual(current, ['repair'])
  const second = timelineOf(t.out).find((c) => c.title.startsWith('Round 2'))
  assert.deepEqual(second.events.filter((e) => e.label === 'Repair').map((e) => e.state), ['pass'])
})

test('a usage limit on one lane pauses the run; the peer\'s fix is merged and nothing is verified beyond the checked head', async () => {
  const { repair } = together((id, req) => {
    if (id === 'T2') return { stopReason: 'error', error: 'usage limit reached' }
    write(req.cwd, 'src/a.js', 'export const v = 2\n')
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'paused', JSON.stringify(t.out.blocked))
  assert.equal(t.repairs.length, 2)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 1\n'])
  assert.equal(t.out.ready, null)
  assert.notEqual(t.out.verified.head, (await git(run, t.out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
})

test('lanes stopped after they committed: a resume keeps that work and merges it', async () => {
  const { repair } = together(async (id, req, ctx) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    await git(run, req.cwd, ['commit', '-q', '-a', '-m', 'fix'])
    ctx.engine.cancel(ctx.id)
    return { stopReason: 'cancelled', error: 'stopped' }
  })
  let resumed = false
  const t = await team(both, (id, req, ctx) => (resumed ? { text: 'already fixed' } : repair(id, req, ctx)))
  assert.equal(t.out.stage, 'cancelled')
  resumed = true
  t.engine.d.store.update(t.id, (x) => { x.outcome = null; delete x.blocked })
  t.out = await t.engine.execute(t.id, {})
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
})

for (const [name, found, options] of [
  ['a finding on a file no task owns', ['src/a.js', 'app.js'], {}],
  ['findings of dependent tasks', both, { plan: [['T1', 'src/a.js'], ['T2', 'src/b.js', 'T1']] }],
  ['maxEngineers 1', both, { extra: { maxEngineers: 1 } }],
]) {
  test(`${name}: one repairer on the run worktree`, async () => {
    const t = await team(found, async (id, req) => { for (const f of found) write(req.cwd, f, 'export const v = 2\n'); return { text: 'fixed' } }, options)
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.deepEqual(t.repairs.map((r) => [r.id, r.cwd]), [[null, t.out.worktree.path]])
  })
}

test('task worktrees with uncommitted work (a killed engine): nothing is dispatched, one repairer, each branch keeps it', async () => {
  const t = await team(both, async (id, req) => { for (const f of both) write(req.cwd, f, 'export const v = 2\n'); return { text: 'fixed' } }, { before: (ctx) => {
    const real = ctx.engine.parallelRepair.bind(ctx.engine)
    ctx.engine.parallelRepair = (runId, args) => { for (const x of ctx.get().tasks) write(x.worktree.path, fileOf[x.id], 'half done\n'); return real(runId, args) }
  } })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual(t.repairs.map((r) => [r.id, r.cwd]), [[null, t.out.worktree.path]])
  assert.match(notes(t), /one repairer, no separate worktrees \(.*had uncommitted work, now committed there\)/)
  // ship force-removes the task trees: every branch has to hold what was found, not only the first lane's
  for (const x of t.out.tasks) assert.equal(await show(t, x.worktree.branch, fileOf[x.id]), 'half done\n')
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
})

test('a lane that edits its peer\'s file is not merged; its findings go to one repairer, the peer\'s fix stays', async () => {
  const { repair } = together((id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') write(req.cwd, 'src/a.js', 'export const v = 666\n')
  })
  const t = await team(both, (id, req, ctx) => {
    if (id) return repair(id, req, ctx)
    write(req.cwd, 'src/b.js', 'export const v = 3\n')
    return { text: 'fixed b' }
  })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 3\n'])
  const last = t.repairs.at(-1)
  assert.equal(last.cwd, t.out.worktree.path)
  assert.match(last.prompt, /src\/b\.js is wrong/)
  assert.doesNotMatch(last.prompt, /src\/a\.js is wrong/)
  assert.match(notes(t), /repair lane T2 not merged: it changed files it does not own: src\/a\.js/)
  // the refused work is kept on its task branch and is in no commit of the run branch
  const t2 = t.out.tasks[1].worktree
  assert.equal((await git(run, t2.path, ['show', 'HEAD:src/a.js'])).stdout, 'export const v = 666\n')
  assert.ok((await revs(t.repo, `${t.out.worktree.branch}..${t2.branch}`)).length > 0)
})

test('a lane that answers BLOCKED or fails leaves its findings to one repairer', async () => {
  for (const answer of [{ text: 'BLOCKED: I need app.js' }, { stopReason: 'error', error: 'backend died' }]) {
    const { repair } = together((id, req) => {
      if (id !== 'T2') return write(req.cwd, 'src/a.js', 'export const v = 2\n')
      write(req.cwd, 'src/b.js', 'export const v = 9\n') // left uncommitted
      return answer
    })
    const t = await team(both, (id, req, ctx) => {
      if (id) return repair(id, req, ctx)
      write(req.cwd, 'src/b.js', 'export const v = 2\n')
      return { text: 'fixed b' }
    })
    assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
    assert.equal(t.repairs.length, 3)
    assert.equal(read(t, 'src/b.js'), 'export const v = 2\n')
    assert.match(notes(t), /repair lane T2 not merged/)
    assert.ok(t.out.agents.every((a) => a.status !== 'running'))
    // ship force-removes the task trees: the branch has to hold the refused work
    assert.equal(await show(t, t.out.tasks[1].worktree.branch, 'src/b.js'), 'export const v = 9\n')
  }
})

test('agent tools\' folders a lane leaves do not count as files it does not own', async () => {
  const { repair } = together((id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    write(req.cwd, `.serena/${id}.md`, 'memo\n')
    write(req.cwd, `.claude/${id}.json`, '{}\n')
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.equal(t.repairs.length, 2, notes(t))
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 2\n', 'export const v = 2\n'])
})

test('a lane that renames its peer\'s file onto one of its own is not merged', async () => {
  const { repair } = together(async (id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') await git(run, req.cwd, ['mv', 'src/a.js', 'src/b2.js'])
  })
  const t = await team(both, (id, req, ctx) => {
    if (id) return repair(id, req, ctx)
    write(req.cwd, 'src/b.js', 'export const v = 2\n')
    return { text: 'fixed b' }
  }, { plan: [['T1', 'src/a.js'], ['T2', 'src/b.js, src/b2.js']] })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.match(notes(t), /repair lane T2 not merged: it changed files it does not own: src\/a\.js/)
  assert.equal(read(t, 'src/a.js'), 'export const v = 2\n')
  assert.ok(!existsSync(join(t.out.worktree.path, 'src/b2.js')))
})

test('one repairer throws: its peer still settles, nothing is merged and both keep their work', async () => {
  let peerDone = false
  const { repair } = together(async (id, req) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') return
    await sleep(200)
    peerDone = true
  })
  // a backend that rejects is answered {ok:false}; only the engine's own agent call can throw
  const t = await team(both, repair, { before: (ctx) => {
    const real = ctx.engine.agent.bind(ctx.engine)
    ctx.engine.agent = async (runId, role, route, args, task) => {
      const res = await real(runId, role, route, args, task)
      if (role === 'repairer' && task === 'T2') throw new Error('backend exploded')
      return res
    }
  } })
  assert.ok(peerDone)
  assert.equal(t.out.stage, 'blocked', JSON.stringify(t.out.blocked))
  assert.match(JSON.stringify(t.out.blocked), /backend exploded/)
  assert.equal(t.repairs.length, 2)
  assert.equal(t.out.ready, null)
  assert.deepEqual([read(t, 'src/a.js'), read(t, 'src/b.js')], ['export const v = 1\n', 'export const v = 1\n'])
  assert.ok(t.out.agents.every((a) => a.status !== 'running'))
  for (const x of t.out.tasks) assert.equal(await show(t, x.worktree.branch, fileOf[x.id]), 'export const v = 2\n')
})

test('a merge conflict on one lane leaves the run branch clean and sends that lane to one repairer', async () => {
  const { repair } = together()
  const t = await team(both, (id, req, ctx) => {
    if (id) return repair(id, req, ctx)
    write(req.cwd, 'src/b.js', 'export const v = 3\n')
    return { text: 'fixed b' }
  }, { before: (ctx) => {
    const real = ctx.engine.mergeTask.bind(ctx.engine)
    let repairing = false
    ctx.engine.mergeTask = (runId, id) => {
      repairing = ctx.repairs.length > 0
      return repairing && id === 'T2' ? { merged: false, conflicts: ['src/b.js'] } : real(runId, id)
    }
  } })
  assert.equal(t.out.stage, 'ready', JSON.stringify(t.out.blocked))
  assert.match(notes(t), /repair lane T2 not merged: merge conflict in src\/b\.js/)
  assert.equal(read(t, 'src/b.js'), 'export const v = 3\n')
})

test('the run branch changed while the repairers worked: nothing is merged, the run blocks', async () => {
  const { repair } = together(async (id, req, ctx) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    if (id === 'T2') write(ctx.get().worktree.path, 'stray.js', 'export const s = 1\n')
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'blocked')
  assert.equal(t.out.blocked.reason, 'repair_base_changed')
  assert.ok(BLOCKED.repair_base_changed) // else the board and the phone show the raw code
  assert.equal(t.out.ready, null)
  assert.equal(read(t, 'src/a.js'), 'export const v = 1\n')
  assert.ok(existsSync(join(t.out.worktree.path, 'stray.js'))) // not ours to delete
})

test('a stop while the repairers work: cancelled, nothing merged, no agent left running, their work kept', async () => {
  const { repair } = together((id, req, ctx) => {
    write(req.cwd, fileOf[id], 'export const v = 2\n')
    ctx.engine.cancel(ctx.id)
    return { stopReason: 'cancelled', error: 'stopped' }
  })
  const t = await team(both, repair)
  assert.equal(t.out.stage, 'cancelled', JSON.stringify(t.out.blocked))
  assert.equal(t.repairs.length, 2)
  assert.ok(t.out.agents.every((a) => a.status !== 'running'))
  assert.equal(read(t, 'src/a.js'), 'export const v = 1\n')
  for (const x of t.out.tasks) assert.equal(await show(t, x.worktree.branch, fileOf[x.id]), 'export const v = 2\n')
})
