// Team mode groundwork (phase 2b-1): the repair loop on any unit (the run or one task), task worktrees and merges.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, RUN_DEFAULTS } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { detectChecks, projectConfig, roundChecks, finalChecks } from '../src/checks.js'
import { head } from '../src/repo.js'
import { tasksOf } from '../src/team.js'
import { implementerBrief, reviewPrompt } from '../src/briefs.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const SPEC = `# Two files
## Goal
Add two files.
## Acceptance criteria
- [ ] AC1: src/b.js exists
- [ ] AC2: src/c.js exists
## Tasks
### T1: Add b
- Files: src/b.js
- Done when: src/b.js exports b
### T2: Add c
- Files: src/c.js
- Done when: src/c.js exports c
`
const tasks = tasksOf(SPEC)
const reviewed = { structured: { ready: true, summary: 'task ok', criteria: [{ id: 'T1.1', met: true, evidence: 'src/b.js:1' }], findings: [] } }

async function makeRepo(setup) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-team-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4 }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  setup?.(dir)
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
      calls.push({ role, cwd: spec.request.cwd, prompt: spec.request.prompt[0].text })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

/** A run with a worktree and the two tasks of SPEC; `script` answers the agents; `setup(dir)` adds files to the repo before its first commit. */
async function team(script = async () => ({}), setup) {
  const repo = await makeRepo(setup)
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(script)
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'two files' }), spec: { title: 'Two files', text: SPEC, sha256: 'x' }, tasks, execStartedAt: Date.now() })
  const wt = await engine.worktree(r.id)
  return { repo, store, engine, subagents, id: r.id, wt }
}

/** runUnit for task `id` in its own worktree, started from the run's head. `files` replaces what the task owns. */
async function runTask(t, id = 'T1', files) {
  const base = await head(run, t.wt.path)
  const tw = await t.engine.taskWorktree(t.id, id, base)
  const { checks } = detectChecks(tw.path)
  const task = { ...tasks.find((x) => x.id === id), ...(files && { files }) }
  const cfg = { ...RUN_DEFAULTS, ...projectConfig(t.repo) }
  return t.engine.runUnit(t.id, { key: id, path: tw.path, baseCommit: tw.baseCommit, spec: SPEC, goal: 'two files', task },
    { parent: {}, signal: new AbortController().signal, cfg, style: {}, baseline: Promise.resolve({}), baselineSeen: true, checks, perRound: roundChecks(checks), final: finalChecks(checks) })
}

const write = (dir, file, text) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text) }
const commit = async (dir, msg) => { await git(run, dir, ['add', '-A']); await git(run, dir, ['commit', '-q', '-m', msg]) }

test('a task unit: out-of-scope edit becomes a scope item, state and steps live on the task', async () => {
  const t = await team(async (role, req, n) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); write(req.cwd, 'other.js', 'export const x = 1\n'); return { text: 'done' } }
    if (role === 'repairer') { rmSync(join(req.cwd, 'other.js')); return { text: 'removed it' } }
    return reviewed
  })
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  assert.equal(res.head.length, 40)
  const out = t.store.get(t.id)
  const t1 = out.tasks.find((x) => x.id === 'T1')
  // loop state on the task, none on the run; runUnit never moves the run's stage
  assert.equal(t1.history.length, 2)
  assert.deepEqual(t1.history[0], { round: 1, scope: true, items: ['scope:T1'] })
  assert.equal(t1.counts['scope:T1'], 1)
  assert.deepEqual(t1.pendingItems, [])
  assert.equal(out.history.length, 0)
  assert.equal(out.counts, undefined)
  assert.equal(out.stage, 'plan')
  assert.equal(out.ready, null)
  assert.deepEqual(t1.files && Object.keys(t1.files), ['src/b.js'])
  // steps and agents carry the task id; the run's checks map is not written by a task
  assert.ok(out.steps.length > 0 && out.steps.every((s) => s.task === 'T1'), JSON.stringify(out.steps))
  assert.ok(out.steps.some((s) => s.key === 'check:unit'))
  assert.ok(out.agents.length > 0 && out.agents.every((a) => a.task === 'T1'))
  assert.deepEqual(out.checks, {})
  assert.equal(t1.checks.unit.status, 'PASS')
  // the repair item names the files
  const repair = t.subagents.calls.find((c) => c.role === 'repairer').prompt
  assert.match(repair, /Task T1 changed files it does not own: other\.js/)
  // the brief and the review prompt are about the task
  const brief = t.subagents.calls.find((c) => c.role === 'implementer').prompt
  assert.match(brief, /Implement this approved spec:[\s\S]*## Tasks[\s\S]*Your task: T1 Add b\nFiles you own: src\/b\.js\nDone when:\n- src\/b\.js exports b\nEdit only the files your task owns; if you must change another file, stop and reply BLOCKED: with the file and why\./)
  const review = t.subagents.calls.find((c) => c.role === 'reviewer').prompt
  assert.match(review, /review ONLY task T1 Add b/)
  assert.match(review, /- T1\.1: src\/b\.js exports b/)
  assert.ok(review.includes('## Tasks')) // the whole spec stays as context
})

test('a task may change the test file beside a file it owns: no scope item, no repair', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') {
      write(req.cwd, 'src/b.js', 'export const b = 1\n')
      write(req.cwd, 'src/b.test.js', 'export const bt = 1\n')
      return { text: 'done' }
    }
    return reviewed
  })
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.deepEqual(Object.keys(t1.files).sort(), ['src/b.js', 'src/b.test.js'])
  assert.ok(!t1.history.some((h) => h.scope))
  assert.equal(t1.counts?.['scope:T1'], undefined)
  assert.ok(!t.subagents.calls.some((c) => c.role === 'repairer'))
  const brief = t.subagents.calls.find((c) => c.role === 'implementer').prompt
  assert.ok(brief.includes('A test file beside a file you own, with the same name (x.test.*, x.spec.*), counts as yours.'))
})

test('a task that keeps editing outside its files climbs the ladder and stops', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer' || role === 'repairer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); write(req.cwd, 'other.js', `export const x = ${Math.random()}\n`); return {} }
    return { text: 'root cause: other.js' }
  })
  const res = await runTask(t)
  assert.equal(res.outcome, 'blocked')
  assert.equal(res.reason, 'repeated_failure')
  assert.match(res.detail, /changed files it does not own: other\.js/)
  const out = t.store.get(t.id)
  const t1 = out.tasks.find((x) => x.id === 'T1')
  assert.equal(t1.counts['scope:T1'], 4)
  assert.equal(t1.ladder.rung, 'stop')
  assert.ok(out.steps.some((s) => s.key === 'debugger' && s.task === 'T1'))
  assert.ok(out.agents.find((a) => a.role === 'debugger').task === 'T1')
  assert.equal(out.stage, 'plan') // the caller decides what a blocked unit means for the run
  assert.equal(out.blocked, undefined)
})

/** A repo whose check is `node --test` over `tests` (name → asserts `b` is `want`), with src/b.js exporting b = 0. */
const withTests = (tests) => (dir) => {
  delete process.env.NODE_TEST_CONTEXT // set by the outer `node --test`: a nested `node --test` would skip its files
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: `node --test ${Object.keys(tests).join(' ')}` }, maxRounds: 4 }))
  write(dir, 'src/b.js', 'export const b = 0\n')
  for (const [file, name] of Object.entries(tests)) write(dir, file, bTest(name, 0))
}
const bTest = (name, want) => `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { b } from '../src/b.js'\ntest('${name}', () => assert.equal(b, ${want}))\n`
const OWN = 'test/own.test.mjs'
const OTHER = 'test/other.test.mjs'

test('a failing test beside a file the task owns stays the task\'s: repaired, not handed over', async () => {
  const SIBLING = 'src/b.test.mjs'
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); return { text: 'done' } }
    if (role === 'repairer') { write(req.cwd, SIBLING, bTest('sibling: b is zero', 1)); return { text: 'fixed the sibling test' } }
    return reviewed
  }, withTests({ [SIBLING]: 'sibling: b is zero' }))
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  assert.equal(t.subagents.calls.filter((c) => c.role === 'repairer').length, 1)
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.ok(t1.history.every((h) => !h.handed), JSON.stringify(t1.history))
  assert.ok(!t1.history.some((h) => h.scope))
})

test('a task whose change fails a test in a file it does not own hands it over: no repair, ready, no checkedHead', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); return { text: 'done' } }
    return reviewed
  }, withTests({ [OTHER]: 'other: b is zero' }))
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  assert.ok(!t.subagents.calls.some((c) => c.role === 'repairer'))
  const out = t.store.get(t.id)
  const t1 = out.tasks.find((x) => x.id === 'T1')
  assert.equal(t1.history.length, 1)
  assert.deepEqual(t1.history[0].handed, [{ file: OTHER, name: 'other: b is zero' }])
  assert.deepEqual(t1.history[0].items, [])
  assert.equal(t1.history[0].results[0].status, 'FAIL')
  assert.equal(t1.history[0].results[0].failureFiles, undefined) // not stored in the history
  assert.match(out.notes.map((n) => n.text).join('\n'), /handed to the integration round .*other: b is zero \(test\/other\.test\.mjs\)/)
  assert.equal(t1.checkedHead, undefined)
  assert.equal(t1.pendingItems.length, 0)
})

test('run defect: the task reviewer\'s prompt names the handed test', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); return { text: 'done' } }
    return reviewed
  }, withTests({ [OTHER]: 'other: b is zero' }))
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  const review = t.subagents.calls.find((c) => c.role === 'reviewer').prompt
  assert.match(review, /other: b is zero \(test\/other\.test\.mjs\)/)
  assert.match(review, /are never a finding/)
  // nothing handed: the brief holds neither the name nor the rule
  const plain = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 2\n'); return { text: 'done' } }
    return reviewed
  })
  assert.equal((await runTask(plain)).outcome, 'ready')
  assert.doesNotMatch(plain.subagents.calls.find((c) => c.role === 'reviewer').prompt, /are never a finding|handed-tests/)
})

test('a task whose checks all pass records checkedHead (the handover skips it only when something was handed)', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 0\n// same value\n'); return { text: 'done' } }
    return reviewed
  }, withTests({ [OTHER]: 'other: b is zero' }))
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.equal(t1.checkedHead, res.head)
  assert.equal(t1.history[0].handed, undefined)
})

test('a check with an owned and a handed failure: the item lists only the owned one and says the rest was handed over', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); return { text: 'done' } }
    if (role === 'repairer') { write(req.cwd, OWN, bTest('own: b is zero', 1)); return { text: 'fixed my test' } }
    return reviewed
  }, withTests({ [OWN]: 'own: b is zero', [OTHER]: 'other: b is zero' }))
  const res = await runTask(t, 'T1', ['src/b.js', OWN])
  assert.equal(res.outcome, 'ready')
  const repairs = t.subagents.calls.filter((c) => c.role === 'repairer')
  assert.equal(repairs.length, 1)
  assert.match(repairs[0].prompt, /1 NEW failure\(s\) this change caused \(1 more fail in test files this task does not own: they are handed to the integration round[^\n]*\):\n- own: b is zero\n/)
  assert.ok(!repairs[0].prompt.includes('other: b is zero')) // neither as an entry nor in the output shown
  assert.match(repairs[0].prompt, /test at test\/own\.test\.mjs:\d+:\d+\n✖ own: b is zero/) // the owned failure's own block stays
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.equal(t1.history.length, 2)
  assert.equal(t1.history[0].items.length, 1)
  assert.deepEqual(t1.history[0].handed, [{ file: OTHER, name: 'other: b is zero' }])
  assert.deepEqual(t1.history[1].items, [])
  assert.deepEqual(t1.history[1].handed, [{ file: OTHER, name: 'other: b is zero' }])
  assert.equal(t1.checkedHead, undefined)
})

test('a task checked clean, paused in review, then failing only in a file it does not own at the same head: no checkedHead, merge does not verify it', async () => {
  const flag = join(mkdtempSync(join(tmpdir(), 'ardhan-flag-')), 'broken')
  let asked = 0
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); return { text: 'done' } }
    if (role === 'reviewer' && ++asked === 1) throw new Error('usage limit reached')
    return reviewed
  }, (dir) => {
    delete process.env.NODE_TEST_CONTEXT
    writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: `node --test ${OTHER}` }, maxRounds: 4 }))
    write(dir, 'src/b.js', 'export const b = 0\n')
    write(dir, OTHER, `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { existsSync } from 'node:fs'\ntest('other: flag is off', () => assert.ok(!existsSync(${JSON.stringify(flag)})))\n`)
  })
  const first = await runTask(t)
  assert.equal(first.outcome, 'paused')
  const checked = t.store.get(t.id).tasks.find((x) => x.id === 'T1').checkedHead
  assert.ok(checked) // the checks passed at this head
  writeFileSync(flag, 'x') // the same tree now fails the unowned test
  const second = await runTask(t)
  assert.equal(second.outcome, 'ready')
  assert.equal(second.head, checked)
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.deepEqual(t1.history.at(-1).handed, [{ file: OTHER, name: 'other: flag is off' }])
  assert.equal(t1.checkedHead, undefined)
  assert.equal((await t.engine.mergeTask(t.id, 'T1')).merged, true)
  assert.equal(t.store.get(t.id).verified, undefined)
})

test('a failure in a file the task owns is a repair item as before; a check that names no test is one too', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); return { text: 'done' } }
    if (role === 'repairer') { write(req.cwd, OWN, bTest('own: b is zero', 1)); return { text: 'fixed' } }
    return reviewed
  }, withTests({ [OWN]: 'own: b is zero' }))
  assert.equal((await runTask(t, 'T1', ['src/b.js', OWN])).outcome, 'ready')
  assert.equal(t.subagents.calls.filter((c) => c.role === 'repairer').length, 1)
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.equal(t1.history[0].handed, undefined)
  assert.ok(t1.checkedHead)
  // check.mjs prints no test names: nothing to hand over, so its failure is repaired
  const u = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); write(req.cwd, 'app.js', 'export const a = BUG\n'); return { text: 'done' } }
    if (role === 'repairer') { write(req.cwd, 'app.js', 'export const a = 1\n'); return { text: 'fixed' } }
    return reviewed
  })
  assert.equal((await runTask(u, 'T1', ['src/b.js', 'app.js'])).outcome, 'ready')
  assert.equal(u.subagents.calls.filter((c) => c.role === 'repairer').length, 1)
  assert.equal(u.store.get(u.id).tasks.find((x) => x.id === 'T1').history[0].handed, undefined)
})

test('the scope item and the task brief tell the engineer a failing test it does not own is handed over', async () => {
  const sentence = /A failing test in a file you do not own is handed to the integration round: do not edit it and do not reply BLOCKED for it\./
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); write(req.cwd, 'other.js', 'export const x = 1\n'); return { text: 'done' } }
    if (role === 'repairer') { rmSync(join(req.cwd, 'other.js')); return { text: 'removed it' } }
    return reviewed
  })
  assert.equal((await runTask(t)).outcome, 'ready')
  assert.match(t.subagents.calls.find((c) => c.role === 'repairer').prompt, new RegExp(`reply BLOCKED: with the file and why\\. ${sentence.source}`))
  assert.match(t.subagents.calls.find((c) => c.role === 'implementer').prompt, new RegExp(`reply BLOCKED: with the file and why\\. ${sentence.source}`))
  assert.ok(!implementerBrief({ goal: 'g', spec: SPEC, worktree: '/w', round: 1, items: [] }).match(sentence)) // a run without tasks does not get it
})

test('a no-op repair looks at a scope item again: ownership widened since (a corrected spec) passes without a change', async () => {
  const task = { ...tasks.find((x) => x.id === 'T1'), files: ['src/b.js'] }
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', 'export const b = 1\n'); write(req.cwd, 'other.js', 'export const x = 1\n'); return { text: 'done' } }
    if (role === 'repairer') { task.files.push('other.js'); return { text: 'other.js is needed; the spec now lists it' } }
    return reviewed
  })
  const base = await head(run, t.wt.path)
  const tw = await t.engine.taskWorktree(t.id, 'T1', base)
  const { checks } = detectChecks(tw.path)
  const res = await t.engine.runUnit(t.id, { key: 'T1', path: tw.path, baseCommit: tw.baseCommit, spec: SPEC, goal: 'two files', task },
    { parent: {}, signal: new AbortController().signal, cfg: { ...RUN_DEFAULTS, ...projectConfig(t.repo) }, style: {}, baseline: Promise.resolve({}), baselineSeen: true, checks, perRound: roundChecks(checks), final: finalChecks(checks) })
  assert.equal(res.outcome, 'ready')
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.ok(t1.history.some((h) => h.recheck), JSON.stringify(t1.history))
  assert.ok(!t.subagents.calls.some((c) => c.role === 'debugger'))
})

test('a rename of an unowned file into an owned path is a scope item (the source is deleted)', async () => {
  const t = await team(async (role, req) => {
    if (role === 'implementer') { write(req.cwd, 'src/b.js', readFileSync(join(req.cwd, 'app.js'), 'utf8')); rmSync(join(req.cwd, 'app.js')); return { text: 'moved it' } }
    if (role === 'repairer') { write(req.cwd, 'app.js', 'export const a = 1\n'); return { text: 'restored app.js' } }
    return reviewed
  })
  const res = await runTask(t)
  assert.equal(res.outcome, 'ready')
  const t1 = t.store.get(t.id).tasks.find((x) => x.id === 'T1')
  assert.deepEqual(t1.history[0], { round: 1, scope: true, items: ['scope:T1'] })
  assert.match(t.subagents.calls.find((c) => c.role === 'repairer').prompt, /Task T1 changed files it does not own: app\.js/)
})

test('a BLOCKED task implementer is a blocked outcome, not a run stop', async () => {
  const t = await team(async () => ({ text: 'BLOCKED: need src/index.js changed because the export lives there' }))
  const res = await runTask(t)
  assert.equal(res.outcome, 'blocked')
  assert.equal(res.reason, 'needs_info')
  assert.match(res.detail, /src\/index\.js/)
  assert.equal(t.store.get(t.id).stage, 'plan')
})

test('without a task the briefs are unchanged', () => {
  assert.ok(!implementerBrief({ goal: 'g', spec: SPEC, worktree: '/w', round: 1, items: [] }).includes('Your task'))
  const p = reviewPrompt({ goal: 'g', spec: SPEC, base: 'abc', files: ['a.js'] })
  assert.ok(p.includes('Answer every acceptance criterion by id') && !p.includes('ONLY task'))
})

test('taskWorktree: branch and path beside the run, started at the commit, created once', async () => {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T2', base)
  assert.equal(a.branch, `${t.wt.branch}-t2`)
  assert.equal(a.path, `${t.wt.path}-t2`)
  assert.equal(a.baseCommit, base)
  assert.ok(existsSync(join(a.path, 'app.js')))
  assert.equal(await head(run, a.path), base)
  assert.deepEqual(t.store.get(t.id).tasks.find((x) => x.id === 'T2').worktree, a)
  assert.deepEqual(await t.engine.taskWorktree(t.id, 'T2', 'ignored'), a) // already there
  await assert.rejects(t.engine.taskWorktree(t.id, 'T9', base), /no task T9/)
})

test('taskWorktree: a task branch left by an earlier phase on the same run branch is reused when merged, refused when not', async () => {
  const t = await team()
  const base = await head(run, t.wt.path)
  // phase 1 left `<branch>-t1` behind, already merged into the run branch (plan --continue adopts that branch)
  await git(run, t.repo, ['branch', `${t.wt.branch}-t1`, base])
  write(t.wt.path, 'src/x.js', 'export const x = 1\n'); await commit(t.wt.path, 'phase 1 work')
  const tip = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', tip)
  assert.equal(a.branch, `${t.wt.branch}-t1`)
  assert.equal(await head(run, a.path), tip)
  // a leftover task branch with commits the run branch lacks is not reset
  const other = mkdtempSync(join(tmpdir(), 'ardhan-left-'))
  rmSync(other, { recursive: true })
  await git(run, t.repo, ['worktree', 'add', '-q', '-b', `${t.wt.branch}-t2`, other, base])
  write(other, 'src/y.js', 'export const y = 1\n'); await commit(other, 'unmerged work')
  await git(run, t.repo, ['worktree', 'remove', other])
  await assert.rejects(t.engine.taskWorktree(t.id, 'T2', tip), /branch .*-t2 already exists with commits not on the run branch/)
})

/** Run A leaves a clean task worktree on `<branch>-t1` (its own worktree safe-removed); run B works on A's branch in the same clone. */
async function leftover() {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', base)
  assert.equal(await t.engine.removeWorktree(t.id, { safe: true }), true)
  const pathB = mkdtempSync(join(tmpdir(), 'ardhan-b-'))
  rmSync(pathB, { recursive: true })
  await git(run, t.repo, ['worktree', 'add', '-q', pathB, t.wt.branch])
  const b = t.store.save({ ...newRun(t.store, { sessionId: 's', repo: t.repo, goal: 'two files' }), spec: { title: 'Two files', text: SPEC, sha256: 'x' }, tasks, execStartedAt: Date.now(), worktree: { path: pathB, branch: t.wt.branch, baseCommit: base } })
  return { t, a, b: b.id, tip: await head(run, pathB) }
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

test("taskWorktree: a task branch held by an earlier run's leftover task worktree is freed and reused", async () => {
  const { t, a, b, tip } = await leftover()
  const w = await t.engine.taskWorktree(b, 'T1', tip)
  assert.equal(w.branch, a.branch)
  assert.equal(await head(run, w.path), tip)
  assert.equal(existsSync(a.path), false)
  assert.equal(t.store.get(t.id).tasks[0].worktree.removed, true)
})

test("taskWorktree: a task branch held by an earlier run's task worktree with uncommitted changes is refused, nothing removed", async () => {
  const { t, a, b, tip } = await leftover()
  write(a.path, 'src/b.js', 'export const b = 1\n')
  const before = structuredClone(t.store.get(t.id))
  await assert.rejects(t.engine.taskWorktree(b, 'T1', tip), new RegExp(`${esc(a.path)} of run ${t.id} holds branch.*uncommitted changes`))
  assert.equal(readFileSync(join(a.path, 'src/b.js'), 'utf8'), 'export const b = 1\n')
  assert.deepEqual(t.store.get(t.id), before)
})

test("taskWorktree: a task branch held by an earlier run that is running or locked, or by a worktree no run records, is refused, nothing removed", async () => {
  const { t, a, b, tip } = await leftover()
  t.engine.active.set(t.id, new AbortController())
  await assert.rejects(t.engine.taskWorktree(b, 'T1', tip), /is still running/)
  t.engine.active.delete(t.id)
  t.engine.d.lockRun = () => { throw new Error(`run ${t.id} is already running (pid 1)`) }
  await assert.rejects(t.engine.taskWorktree(b, 'T1', tip), /is already running \(pid 1\)/)
  assert.ok(existsSync(a.path))
  // the holder is the user's own checkout: no record names it
  delete t.engine.d.lockRun
  t.store.update(t.id, (x) => { x.tasks[0].worktree.removed = true })
  await assert.rejects(t.engine.taskWorktree(b, 'T1', tip), new RegExp(`held by the worktree ${esc(a.path.replaceAll('\\', '/'))}`))
  assert.ok(existsSync(a.path))
})

test("taskWorktree: a task branch held by an earlier run's task worktree whose folder is gone is pruned and reused", async () => {
  const { t, a, b, tip } = await leftover()
  rmSync(a.path, { recursive: true, force: true })
  const w = await t.engine.taskWorktree(b, 'T1', tip)
  assert.equal(w.branch, a.branch)
  assert.equal(await head(run, w.path), tip)
})

test('worktree and taskWorktree re-create a removed or missing folder on the same branch, with its commits', async () => {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', base)
  write(a.path, 'src/b.js', 'export const b = 1\n'); await commit(a.path, 'add b')
  const tip = await head(run, a.path)
  assert.equal(await t.engine.removeWorktree(t.id), true) // `ardhan clean`: both records are `removed`
  const again = await t.engine.taskWorktree(t.id, 'T1', 'ignored')
  assert.equal(again.path, a.path)
  assert.equal(again.removed, undefined)
  assert.equal(again.baseCommit, base)
  assert.equal(await head(run, a.path), tip)
  assert.deepEqual(t.store.get(t.id).tasks[0].worktree, again)
  assert.ok(t.store.get(t.id).notes.some((n) => /^worktree re-created .* for T1$/.test(n.text)))
  const wt = await t.engine.worktree(t.id)
  assert.equal(wt.path, t.wt.path)
  assert.equal(wt.removed, undefined)
  assert.ok(existsSync(join(wt.path, 'app.js')))
  assert.equal(t.store.get(t.id).worktree.removed, undefined)
  assert.ok(t.store.get(t.id).notes.some((n) => n.text.startsWith(`worktree re-created ${t.wt.path} on ${t.wt.branch}`)))
  // the folder deleted by hand, record not marked removed: same result
  rmSync(a.path, { recursive: true, force: true })
  assert.equal((await t.engine.taskWorktree(t.id, 'T1', 'ignored')).path, a.path)
  assert.equal(await head(run, a.path), tip)
})

test('mergeTask: a clean merge makes a --no-ff merge commit by the repo identity and records mergedHead', async () => {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', base)
  const b = await t.engine.taskWorktree(t.id, 'T2', base)
  write(a.path, 'src/b.js', 'export const b = 1\n'); await commit(a.path, 'add b')
  write(b.path, 'src/c.js', 'export const c = 1\n'); await commit(b.path, 'add c')
  const m1 = await t.engine.mergeTask(t.id, 'T1')
  const m2 = await t.engine.mergeTask(t.id, 'T2')
  assert.equal(m1.merged, true)
  assert.equal(m2.merged, true)
  assert.equal(m2.head, await head(run, t.wt.path))
  assert.deepEqual(t.store.get(t.id).tasks.map((x) => x.mergedHead), [m1.head, m2.head])
  assert.ok(existsSync(join(t.wt.path, 'src/b.js')) && existsSync(join(t.wt.path, 'src/c.js')))
  assert.equal((await git(run, t.wt.path, ['rev-list', '--merges', '--count', 'HEAD'])).stdout.trim(), '2')
  assert.equal((await git(run, t.wt.path, ['log', '-2', '--format=%an %ae %cn %ce'])).stdout.trim(), 't t@t t t@t\nt t@t t t@t') // the repo's git config, not Ardhan
  assert.equal((await git(run, t.wt.path, ['status', '--porcelain'])).stdout.trim(), '')
})

test('mergeTask: a conflict is aborted, the run worktree stays clean and unchanged', async () => {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', base)
  const b = await t.engine.taskWorktree(t.id, 'T2', base)
  write(a.path, 'app.js', 'export const a = 11\n'); await commit(a.path, 'a = 11')
  write(b.path, 'app.js', 'export const a = 22\n'); await commit(b.path, 'a = 22')
  assert.equal((await t.engine.mergeTask(t.id, 'T1')).merged, true)
  const before = await head(run, t.wt.path)
  const res = await t.engine.mergeTask(t.id, 'T2')
  assert.deepEqual(res, { merged: false, conflicts: ['app.js'] })
  assert.equal(await head(run, t.wt.path), before)
  assert.equal((await git(run, t.wt.path, ['status', '--porcelain'])).stdout.trim(), '')
  assert.equal(readFileSync(join(t.wt.path, 'app.js'), 'utf8'), 'export const a = 11\n')
  assert.equal(t.store.get(t.id).tasks.find((x) => x.id === 'T2').mergedHead, undefined)
})

test('removeWorktree also removes the task worktrees; the branches stay', async () => {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', base)
  assert.ok(existsSync(a.path))
  assert.equal(await t.engine.removeWorktree(t.id), true)
  assert.ok(!existsSync(a.path) && !existsSync(t.wt.path))
  assert.equal(t.store.get(t.id).tasks[0].worktree.removed, true)
  const branches = (await git(run, t.repo, ['branch', '--list', `${t.wt.branch}*`])).stdout
  assert.ok(branches.includes(a.branch) && branches.includes(t.wt.branch), branches)
})

/** Run `fn(argv)` first for every git call of the engine; a result it returns replaces the real call. Returns the calls and a restore. */
function spyRun(t, fn) {
  const real = t.engine.d.run
  const calls = []
  t.engine.d.run = (argv, o) => { const a = argv.join(' '); calls.push(a); return fn(a) ?? real(argv, o) }
  return { calls, restore: () => { t.engine.d.run = real } }
}

/** Two tasks that both change app.js, both worktrees committed: T1 merges clean, T2 would conflict. */
async function conflicting() {
  const t = await team()
  const base = await head(run, t.wt.path)
  const a = await t.engine.taskWorktree(t.id, 'T1', base)
  const b = await t.engine.taskWorktree(t.id, 'T2', base)
  write(a.path, 'app.js', 'export const a = 11\n'); await commit(a.path, 'a = 11')
  write(b.path, 'app.js', 'export const a = 22\n'); await commit(b.path, 'a = 22')
  assert.equal((await t.engine.mergeTask(t.id, 'T1')).merged, true)
  return { t, a, b }
}
const mergeHead = async (dir) => (await git(run, dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0

test('mergeTask: an unfinished merge in the run worktree is rejected and left alone', async () => {
  const { t, b } = await conflicting()
  await git(run, t.wt.path, ['merge', '--no-ff', '--no-edit', b.branch]) // someone else's merge, stopped on a conflict
  assert.ok(await mergeHead(t.wt.path))
  const spy = spyRun(t, () => undefined)
  await assert.rejects(t.engine.mergeTask(t.id, 'T2'), /merge is already in progress/)
  assert.ok(!spy.calls.some((c) => c.includes('--abort')))
  assert.ok(await mergeHead(t.wt.path)) // their merge state is still there
})

test('mergeTask: git refusing to start the merge is reported without a merge --abort', async () => {
  const { t, b } = await conflicting()
  // an uncommitted edit of a file the merge changes: git refuses before it starts a merge
  write(t.wt.path, 'app.js', 'export const a = 33\n')
  const spy = spyRun(t, () => undefined)
  const res = await t.engine.mergeTask(t.id, 'T2')
  assert.equal(res.merged, false)
  assert.deepEqual(res.conflicts, [])
  assert.match(res.error, /overwritten|local changes/i)
  assert.ok(!spy.calls.some((c) => c.includes('--abort')))
  assert.equal(readFileSync(join(t.wt.path, 'app.js'), 'utf8'), 'export const a = 33\n')
  assert.ok(b.branch)
})

test('mergeTask: a failed merge --abort is an error, not a reported recovery', async () => {
  const { t } = await conflicting()
  const spy = spyRun(t, (c) => (c.includes('merge --abort') ? { code: 128, stdout: '', stderr: 'cannot abort' } : undefined))
  await assert.rejects(t.engine.mergeTask(t.id, 'T2'), /merge --abort failed.*cannot abort/)
  assert.ok(await mergeHead(t.wt.path)) // still mid-merge: nothing claimed it was undone
  spy.restore()
  await git(run, t.wt.path, ['merge', '--abort'])
})

test('removeWorktree: a task worktree that cannot be removed keeps the run worktree and reports false', async () => {
  const t = await team()
  const a = await t.engine.taskWorktree(t.id, 'T1', await head(run, t.wt.path))
  const spy = spyRun(t, (c) => (c.includes('worktree remove') ? { code: 1, stdout: '', stderr: 'boom' } : undefined))
  assert.equal(await t.engine.removeWorktree(t.id), false)
  assert.ok(existsSync(a.path) && existsSync(t.wt.path))
  assert.equal(t.store.get(t.id).tasks[0].worktree.removed, undefined)
  assert.equal(t.store.get(t.id).worktree.removed, undefined)
  spy.restore()
  assert.equal(await t.engine.removeWorktree(t.id), true) // a retry finishes it
  assert.ok(!existsSync(a.path) && !existsSync(t.wt.path))
})

test('parallel task worktrees are added one at a time (concurrent git worktree add corrupts .git/worktrees)', async () => {
  let running = 0, most = 0
  const slow = async (argv, opts) => {
    const add = argv.includes('worktree') && argv.includes('add')
    if (add) { running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 30)) }
    try { return await run(argv, opts) } finally { if (add) running-- }
  }
  const repo = await makeRepo()
  const store = new Store(mkdtempSync(join(tmpdir(), 'ardhan-home-')))
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'two files' }))
  store.update(r.id, (x) => { x.spec = { title: 'Two files', text: SPEC, sha256: 'x' }; x.tasks = tasksOf(SPEC) })
  const engine = new Engine({ run: slow, store, subagents: fakeSubagents(async () => ({})), roles: () => resolveRoles(catalog) })
  const wt = await engine.worktree(r.id)
  const from = await head(run, wt.path)
  const [a, b] = await Promise.all([engine.taskWorktree(r.id, 'T1', from), engine.taskWorktree(r.id, 'T2', from)])
  assert.equal(most, 1)
  assert.ok(existsSync(a.path) && existsSync(b.path))
  rmSync(repo, { recursive: true, force: true })
})
