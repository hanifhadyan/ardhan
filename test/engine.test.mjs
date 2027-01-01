import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, renameSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, rungFor, wantsCrossCheck, wantsFailurePass, reviewMode, sha256, freshAttempts } from '../src/engine.js'
import { EDGE_CASES_QUESTION, Store, newRun, summary, parseCriteria, realTestCases } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { fence } from '../src/briefs.js'
import { agentActivityWriter } from '../src/host.js'
import { changes, DIFF_FLAGS } from '../src/repo.js'
import { loadReview } from '../src/review.js'
import { homeProjectFile } from '../src/checks.js'
import { board } from '../src/board.js'
import { statusView } from '../src/status.js'
import { securityTable } from '../src/security-checks.js'
import { mrBody } from '../src/forge.js'
import { proofDir } from '../src/proof-report.js'
import { tasksOf } from '../src/team.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-eng-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

/** A fake ctx.subagents: each role answers from a script. The implementer edits the worktree like a real one. */
function fakeSubagents(script) {
  const calls = []
  return {
    calls,
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      calls.push({ role, model: spec.request.agentOptions.model, cwd: spec.request.cwd, prompt: spec.request.prompt[0].text })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

const clear = { structured: { ready: true, summary: 'looks right', findings: [] } }

test('ladder and cross-check policy', () => {
  assert.equal(rungFor({ a: 1 }, [{ fp: 'a' }]), 'repair')
  assert.equal(rungFor({ a: 2 }, [{ fp: 'a' }]), 'debug')
  assert.equal(rungFor({ a: 3 }, [{ fp: 'a' }]), 'escalate')
  assert.equal(rungFor({ a: 4 }, [{ fp: 'a' }]), 'stop')
  assert.equal(wantsCrossCheck('risky', { level: 1, lines: 10, risky: false }), false)
  assert.equal(wantsCrossCheck('risky', { level: 2, lines: 10, risky: true }), true)
  assert.equal(wantsCrossCheck('off', { level: 2, lines: 999, risky: true }), false)
})

test('wantsFailurePass: off never, always always, risky by scope paths (0, 1-3, 4+, risky, bad regex)', () => {
  assert.equal(wantsFailurePass('off', []), false)
  assert.equal(wantsFailurePass('off', ['a/b.js', 'c/d.js', 'e/f.js', 'g/h.js', 'auth/x.js']), false)
  assert.equal(wantsFailurePass('always', ['a.js']), true)
  assert.equal(wantsFailurePass('risky', []), true)
  for (const n of [1, 2, 3]) assert.equal(wantsFailurePass('risky', Array.from({ length: n }, (_, i) => `src/f${i}.js`)), false, `${n} plain paths`)
  assert.equal(wantsFailurePass('risky', ['a/1.js', 'a/2.js', 'a/3.js', 'a/4.js']), true)
  assert.equal(wantsFailurePass('risky', ['src/auth/login.js']), true)
  assert.equal(wantsFailurePass('risky', ['db/migrations/001.sql']), true)
  assert.equal(wantsFailurePass('risky', ['src/a.js']), false)
  assert.equal(wantsFailurePass('risky', ['src/a.js'], 'legacy/'), false)
  assert.equal(wantsFailurePass('risky', ['legacy/a.js'], 'legacy/'), true)
  assert.equal(wantsFailurePass('risky', ['src/a.js'], '(unclosed'), true)
})

test('a run: bug → repair → READY, in its own worktree, user checkout untouched', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return { text: 'fixed' } }
    if (role === 'reviewer') return clear
    return { text: 'ok' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's1', repo, goal: 'set a to 2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.history.length, 2)
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer'])
  assert.equal(subagents.calls[0].model, 'claude-sonnet-5-5')
  assert.equal(readFileSync(join(repo, 'app.js'), 'utf8'), 'export const a = 1\n') // main checkout untouched
  assert.ok(out.worktree.path.includes('worktrees'))
  assert.equal(out.ready.head.length, 40)
  // steps: in order, repair round labelled, all closed
  assert.deepEqual(out.steps.map((s) => `${s.key}${s.round ? `#${s.round}` : ''}`),
    ['worktree', 'implement#1', 'check:unit#1', 'baseline', 'repair#2', 'check:unit#2', 'review#2']) // the baseline runs beside the implementer
  assert.deepEqual(out.steps.map((s) => s.label).filter((l) => /Repair|Implement/.test(l)), ['Implement', 'Repair round 2'])
  assert.deepEqual(out.steps.map((s) => s.state), ['done', 'done', 'failed', 'done', 'done', 'done', 'done'])
  assert.ok(out.steps.every((s) => s.endedAt >= s.startedAt))
  assert.deepEqual(summary(out).upcoming, [])
})

test('the same failure climbs the ladder and stops', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer' || role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), `export const a = 2 // BUG ${Math.random()}\n`); return { text: 'done' } }
    return { text: 'root cause: the BUG comment' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's1', repo, goal: 'x' }), criteria: [{ id: 'AC1', text: 'x', status: 'pending' }] })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.criteria[0].status, 'pending') // never reviewed
  assert.equal(out.blocked.reason, 'repeated_failure')
  assert.ok(out.steps.every((s) => s.state !== 'running' && s.endedAt))
  assert.equal(out.steps.at(-1).state, 'failed') // the last step is where the run stopped
  assert.ok(out.steps.some((s) => s.key === 'debugger' && s.state === 'done'))
  assert.deepEqual(summary(out).upcoming, [])
  const roles = subagents.calls.map((c) => `${c.role}:${c.model}`)
  assert.ok(roles.includes('debugger:claude-opus-5-5'), roles.join(','))
  assert.ok(roles.some((x) => x === 'repairer:claude-fable-5-2'), roles.join(',')) // escalation model
})

test('risky change gets a GPT cross-check; quota busy → Claude instead', async () => {
  for (const [usage, expect] of [[{ windows: [{ usedPercent: 10 }] }, 'gpt-6.1-sol'], [{ windows: [{ usedPercent: 90 }] }, 'claude-opus-5-5']]) {
    const repo = await makeRepo()
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
    const store = new Store()
    const subagents = fakeSubagents(async (role, req) => {
      if (role === 'implementer') { mkdirSync(join(req.cwd, 'auth'), { recursive: true }); writeFileSync(join(req.cwd, 'auth', 'login.js'), 'export const ok = 1\n'); return {} }
      return clear
    })
    const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => usage })
    const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'login' }))
    const out = await engine.execute(r.id, {})
    assert.equal(out.stage, 'ready')
    assert.equal(subagents.calls.find((c) => c.role === 'cross-check').model, expect)
    assert.equal(out.agents.find((a) => a.role === 'cross-check').effort, expect.startsWith('gpt') ? 'medium' : 'high')
    assert.equal(out.agents.find((a) => a.role === 'implementer').effort, 'high')
  }
})

test('confined session: worktree lives in the repo .git; clean removes it, branch stays', async () => {
  const { existsSync } = await import('node:fs')
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 5\n'); return {} }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=5' }), wtInRepo: true })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready')
  assert.ok(/[\\/]\.git[\\/]ardhan-wt[\\/]/.test(out.worktree.path), out.worktree.path)
  assert.equal((await git(run, repo, ['status', '--porcelain'])).stdout.trim(), '') // invisible to the user's tree
  store.update(r.id, (x) => { x.stage = 'done' })
  assert.equal(await engine.removeWorktree(r.id), true)
  assert.ok(!existsSync(out.worktree.path))
  assert.match((await git(run, repo, ['branch', '--list', out.worktree.branch])).stdout, /feat\//)
})

/** A run with a worktree that holds one commit of its own and that `ardhan clean` then removed; `resume` runs it again. */
async function cleanedRun({ origin = false, dropLocal = false, byHand = false, dropRemote = false, unlinked = false } = {}) {
  const { existsSync, rmSync } = await import('node:fs')
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return {} }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const { path, branch, baseCommit } = await engine.worktree(r.id)
  writeFileSync(join(path, 'extra.js'), 'export const e = 1\n')
  await git(run, path, ['add', '-A'])
  await git(run, path, ['commit', '-q', '-m', 'extra'])
  const tip = (await git(run, path, ['rev-parse', 'HEAD'])).stdout.trim()
  if (origin) {
    const bare = mkdtempSync(join(tmpdir(), 'ardhan-origin-'))
    await git(run, bare, ['init', '-q', '--bare', '-b', 'main'])
    await git(run, repo, ['remote', 'add', 'origin', bare])
    await git(run, repo, ['push', '-q', 'origin', branch])
    if (dropRemote) await git(run, bare, ['branch', '-D', branch]) // origin deleted it; repo keeps its cached origin/<branch>
  }
  if (unlinked) { rmSync(join(path, '.git')); await git(run, repo, ['worktree', 'prune']) } // the folder stays; git no longer knows it
  else if (byHand) rmSync(path, { recursive: true, force: true }) // the record is not marked removed
  else assert.equal(await engine.removeWorktree(r.id), true)
  assert.equal(existsSync(path), unlinked)
  if (dropLocal) await git(run, repo, ['branch', '-D', branch])
  return { repo, store, id: r.id, path, branch, tip, baseCommit, resume: () => engine.execute(r.id, {}) }
}

test('resume re-creates a worktree that clean removed, on the run branch, and reaches ready', async () => {
  const { existsSync } = await import('node:fs')
  const t = await cleanedRun()
  const out = await t.resume()
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.worktree.path, t.path)
  assert.equal(out.worktree.removed, undefined)
  assert.equal(out.worktree.branch, t.branch)
  assert.ok(existsSync(t.path))
  assert.equal(readFileSync(join(t.path, 'app.js'), 'utf8'), 'export const a = 2\n')
  assert.ok(existsSync(join(t.path, 'extra.js'))) // the branch's own commit is back
  assert.equal(out.worktree.baseCommit, t.baseCommit)
  assert.ok(out.notes.some((n) => n.text === `worktree re-created ${t.path} on ${t.branch}`))
})

test('resume re-creates the worktree from origin when the branch is not local', async () => {
  const { existsSync } = await import('node:fs')
  const t = await cleanedRun({ origin: true, dropLocal: true })
  const out = await t.resume()
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(existsSync(join(t.path, 'extra.js')))
  assert.equal((await git(run, t.path, ['merge-base', '--is-ancestor', t.tip, 'HEAD'])).code, 0) // origin's tip, plus the run's work
  assert.match((await git(run, t.repo, ['branch', '--list', t.branch])).stdout, /feat\//) // the branch is local again
})

test('resume re-creates a worktree folder that was deleted by hand (record not marked removed)', async () => {
  const { existsSync } = await import('node:fs')
  const t = await cleanedRun({ byHand: true })
  assert.equal(t.store.get(t.id).worktree.removed, undefined)
  const out = await t.resume()
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(existsSync(join(t.path, 'extra.js')))
})

test('resume blocks on a worktree folder git no longer knows; it is not reported as no_change', async () => {
  const { existsSync } = await import('node:fs')
  const t = await cleanedRun({ unlinked: true })
  const out = await t.resume()
  assert.equal(out.stage, 'blocked')
  assert.notEqual(out.blocked.reason, 'no_change')
  for (const part of [t.id, t.path, t.branch, 'move the folder aside']) assert.ok(out.blocked.detail.includes(part), out.blocked.detail)
  assert.equal(out.agents.length, 0) // blocked before any agent ran
  assert.ok(existsSync(join(t.path, 'extra.js'))) // the folder is left as it was
  renameSync(t.path, `${t.path}-aside`)
  const again = await t.resume() // moved aside: the worktree is re-created on the branch
  assert.equal(again.stage, 'ready', JSON.stringify(again.blocked ?? again.notes))
  assert.ok(existsSync(join(t.path, 'extra.js'))) // its commits are back
})

test('a worktree that loses its git link mid-round is not reported as no_change', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') rmSync(join(req.cwd, '.git')) // git forgets the worktree
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'blocked')
  assert.notEqual(out.blocked.reason, 'no_change')
  assert.ok(out.blocked.detail.includes(out.worktree.path), out.blocked.detail)
  assert.match(out.blocked.detail, /no longer recognises/)
})

test('changes returns {} in a folder that is not a repo; a clean repo gives {} too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-norepo-'))
  assert.deepEqual(await changes(run, dir, 'HEAD'), {})
  assert.deepEqual(await changes(run, await makeRepo(), 'HEAD'), {})
})

test('an implementer that changes nothing in a healthy worktree is still no_change', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const engine = new Engine({ run, store, subagents: fakeSubagents(async () => ({})), roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'no_change')
})

test('resume blocks naming the run and the branch when the branch is neither local nor on origin; no branch is made', async () => {
  const t = await cleanedRun({ dropLocal: true })
  const out = await t.resume()
  assert.equal(out.stage, 'blocked')
  assert.ok(out.blocked.detail.includes(t.id) && out.blocked.detail.includes(t.branch), out.blocked.detail)
  assert.match(out.blocked.detail, /neither a local branch nor on origin/)
  assert.equal((await git(run, t.repo, ['branch', '--list', t.branch])).stdout.trim(), '')
})

test('a deleted remote branch is not resurrected from the cached origin/<branch>', async () => {
  const t = await cleanedRun({ origin: true, dropLocal: true, dropRemote: true })
  assert.equal((await git(run, t.repo, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${t.branch}`])).code, 0) // the stale ref is still there
  const out = await t.resume()
  assert.equal(out.stage, 'blocked')
  assert.ok(out.blocked.detail.includes(t.id) && out.blocked.detail.includes(t.branch), out.blocked.detail)
  assert.match(out.blocked.detail, /neither a local branch nor on origin/)
  assert.equal((await git(run, t.repo, ['branch', '--list', t.branch])).stdout.trim(), '')
})

test('a reviewer finding is repaired', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer' || role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), `export const a = ${role === 'implementer' ? 2 : 2 + n}\n`); return {} }
    if (role === 'reviewer') return n === 1
      ? { structured: { ready: false, summary: 'off by one', criteria: [{ id: 'AC1', met: false, evidence: 'a is 2' }, { id: 'AC2', met: true, evidence: 'fine' }], findings: [{ severity: 'MAJOR', title: 'wrong value', file: 'app.js', line: 1, detail: 'a must be 3' }] } }
      : { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1' }, { id: 'AC2', met: true, evidence: 'fine' }], findings: [] } }
    return {}
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=3' }), criteria: [{ id: 'AC1', text: 'a is 3', status: 'pending' }, { id: 'AC2', text: 'other', status: 'pending' }, { id: 'AC3', text: 'never asked', status: 'pending' }] })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready')
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer', 'repairer', 'reviewer'])
  assert.deepEqual(out.criteria.map((c) => c.status), ['done', 'done', 'pending']) // unanswered stays pending, not stuck in_progress
  assert.equal(out.criteria[0].evidence, 'app.js:1')
})

test('a BLOCKED implementer leaves a failed implement step with the reason', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async () => ({ text: 'BLOCKED: which database?' }))
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'x' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.blocked.reason, 'needs_info')
  const s = out.steps.find((x) => x.key === 'implement')
  assert.equal(s.state, 'failed')
  assert.equal(s.detail, 'which database?')
  assert.ok(out.steps.every((x) => x.state !== 'running'))
})

test('reviewer and cross-check failing the same criterion count once: repair, not debug', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const bad = { structured: { ready: false, summary: 'no', criteria: [{ id: 'AC1', met: false, evidence: 'x' }], findings: [] } }
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer' || role === 'repairer') { mkdirSync(join(req.cwd, 'auth'), { recursive: true }); writeFileSync(join(req.cwd, 'auth', 'login.js'), `export const ok = '${role}${n}'\n`); return {} }
    return role === 'reviewer' && n > 1 ? { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'y' }], findings: [] } } : role === 'cross-check' && n > 1 ? clear : bad
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'login' }), criteria: [{ id: 'AC1', text: 'x', status: 'pending' }] })
  const out = await engine.execute(r.id, {})
  assert.equal(out.counts['ac:AC1'], 1)
  assert.deepEqual(subagents.calls.map((c) => c.role).filter((x) => x === 'debugger'), [])
})

test('checks kept in the home settings file reach the run worktree (keyed by the repo folder, not the worktree)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-eng-home-'))
  await git(run, repo, ['init', '-q', '-b', 'main'])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  writeFileSync(join(repo, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(repo, 'app.js'), 'export const a = 1\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  mkdirSync(join(process.env.ARDHAN_HOME, 'projects'))
  writeFileSync(join(process.env.ARDHAN_HOME, 'projects', `${basename(repo)}.json`), JSON.stringify({ checks: { unit: 'node check.mjs' }, lessons: false }))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n'); return { text: 'done' } }
    if (role === 'repairer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return { text: 'fixed' } }
    return clear
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's1', repo, goal: 'set a to 2' }))
  const out = await engine.execute(r.id, {})
  assert.deepEqual(out.checkCommands, [{ name: 'unit', command: 'node check.mjs' }]) // not the auto-detected none
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer']) // the check ran and failed once
})

// A read-only agent cannot run tests; the gate's passing test check settles a `not_run` verdict, never a code defect.
const metAC1 = { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'login.js:1', not_run: false }], findings: [] } }
const xcheck = (extra) => ({ structured: { ready: false, summary: 'x', criteria: [{ id: 'AC1', met: false, evidence: 'tests not executed', ...extra }], findings: [] } })
const riskyWrite = (req, role, n) => { mkdirSync(join(req.cwd, 'auth'), { recursive: true }); writeFileSync(join(req.cwd, 'auth', 'login.js'), `export const ok = '${role}${n}'\n`) }
const busyEngine = (store, subagents) => new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }) })

test('cross-check not_run:true + passing unit check: criterion done, no repair', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  let xp
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer' || role === 'repairer') { riskyWrite(req, role, n); return {} }
    if (role === 'cross-check') xp = req.prompt[0].text
    if (role === 'security-reviewer') return clear // riskyWrite makes the diff risky: the security reviewer starts with the others
    return role === 'reviewer' ? metAC1 : xcheck({ not_run: true })
  })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'login' }), criteria: [{ id: 'AC1', text: 'x', status: 'pending' }] })
  const out = await busyEngine(store, subagents).execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  // reviewer, cross-check and security reviewer start together, so their start order is a race
  const roles = subagents.calls.map((c) => c.role)
  assert.equal(roles.length, 4)
  assert.equal(roles[0], 'implementer')
  assert.deepEqual(roles.slice(1).sort(), ['cross-check', 'reviewer', 'security-reviewer'])
  assert.equal(out.criteria[0].status, 'done')
  assert.match(out.criteria[0].evidence, /^gate: unit passed at /)
  assert.ok(out.criteria[0].evidence.includes(out.ready.head.slice(0, 10)), out.criteria[0].evidence)
  assert.match(out.criteria[0].evidence, /reviewer could not run: tests not executed/)
  assert.match(xp, /These checks passed on this exact tree \(HEAD [0-9a-f]{10}\): unit\./)
})

test('cross-check met:false on a code defect (not_run false or missing) still fails and is repaired', async () => {
  for (const extra of [{ not_run: false }, {}]) {
    const repo = await makeRepo()
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
    const store = new Store()
    let r
    let statusAtRepair
    const subagents = fakeSubagents(async (role, req, n) => {
      if (role === 'implementer' || role === 'repairer') {
        if (role === 'repairer') statusAtRepair = store.get(r.id).criteria[0].status
        riskyWrite(req, role, n); return {}
      }
      return role === 'reviewer' ? metAC1 : role === 'security-reviewer' ? clear : n === 1 ? xcheck({ ...extra, evidence: 'login.js:1 ignores the password' }) : clear
    })
    r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'login' }), criteria: [{ id: 'AC1', text: 'x', status: 'pending' }] })
    const out = await busyEngine(store, subagents).execute(r.id, {})
    assert.equal(statusAtRepair, 'failed')
    assert.equal(out.counts['ac:AC1'], 1)
    assert.ok(subagents.calls.some((c) => c.role === 'repairer'))
  }
})

test('not_run:true does not clear a criterion when no test check passed (lint-only project)', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { lint: 'node check.mjs' }, maxRounds: 4, lessons: false }))
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'lint only'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer' || role === 'repairer') { riskyWrite(req, role, n); return {} }
    if (role === 'security-reviewer') return clear
    return role === 'reviewer' ? xcheck({ not_run: true }) : { text: 'note' }
  })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'login' }), criteria: [{ id: 'AC1', text: 'x', status: 'pending' }] })
  const out = await busyEngine(store, subagents).execute(r.id, {})
  assert.equal(out.criteria[0].status, 'failed')
  assert.ok(out.counts['ac:AC1'] >= 1)
  assert.ok(subagents.calls.some((c) => c.role === 'repairer'))
})

test('agent usage: cacheWrite and calls are stored per agent and summed on the run; an old record counts as 0', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  assert.equal(newRun(store, { sessionId: 's', repo, goal: 'g' }).usage.cacheWrite, 0)
  const answers = [
    { ok: true, text: 'a', model: 'claude-sonnet-5-5', usage: { input: 1000, output: 50, cacheRead: 800, cacheWrite: 100, calls: 3 } },
    { ok: true, text: 'b', model: 'claude-sonnet-5-5', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }, // calls not reported
  ]
  const engine = new Engine({ run, store, runAgent: async () => answers.shift(), roles: () => resolveRoles(catalog) })
  const old = newRun(store, { sessionId: 's', repo, goal: 'g' })
  delete old.usage.cacheWrite // a record written before cacheWrite and calls existed
  const r = store.save(old)
  await engine.agent(r.id, 'planner', 'planner', { cwd: repo, prompt: 'p' })
  await engine.agent(r.id, 'planner', 'planner', { cwd: repo, prompt: 'p' })
  const out = store.get(r.id)
  assert.deepEqual(out.agents[0].tokens, { input: 1000, output: 50, cacheRead: 800, cacheWrite: 100, calls: 3 })
  assert.equal(out.agents[1].tokens.calls, undefined)
  assert.deepEqual({ ...out.usage, byModel: undefined }, { input: 1010, output: 55, cacheRead: 800, cacheWrite: 100, calls: 3, byModel: undefined })
  assert.equal(out.usage.byModel['claude/claude-sonnet-5-5'], 1065) // byModel stays input + output
})

const hermesUsage = (n) => JSON.stringify({ type: 'usage', tokens: { input: n, output: n / 10, cache_read: n / 2, cache_write: 0 }, timestamp: 't' })
const claudeUsage = (id, out) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: out } } })

async function liveRun(runAgent) {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog), onAgentLine: agentActivityWriter(store) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const agentNow = () => store.get(r.id).agents[0]
  return { repo, store, engine, id: r.id, agentNow, go: () => engine.agent(r.id, 'planner', 'planner', { cwd: repo, prompt: 'p' }) }
}

test('liveTokens rises between two store reads while the agent runs; the end write sets tokens and drops liveTokens', async () => {
  let t
  const seen = []
  t = await liveRun(async ({ onLine }) => {
    onLine(hermesUsage(100))
    seen.push(structuredClone(t.agentNow()))
    await new Promise((res) => setTimeout(res, 1100))
    onLine(hermesUsage(300))
    seen.push(structuredClone(t.agentNow()))
    await new Promise((res) => setTimeout(res, 1100))
    onLine(JSON.stringify({ type: 'tool_use', name: 'read_file', input: { path: 'a.js' } }))
    seen.push(structuredClone(t.agentNow()))
    return { ok: true, text: 'a', model: 'claude-sonnet-5-5', usage: { input: 320, output: 32, cacheRead: 160, cacheWrite: 0 } }
  })
  await t.go()
  assert.equal(seen[0].status, 'running')
  assert.deepEqual([seen[0].liveTokens.input, seen[1].liveTokens.input], [100, 300])
  assert.ok(seen[1].liveTokens.at >= seen[0].liveTokens.at)
  assert.equal(seen[1].tokens, undefined)
  assert.deepEqual(seen[2].log.map((x) => [x.verb, x.target]), [['reading', 'a.js']])
  const a = t.agentNow()
  assert.equal(a.liveTokens, undefined)
  assert.equal(a.log, undefined) // the live log ends with the agent
  assert.equal(a.tokens.input, 320)
})

test('an agent that throws keeps the tokens its stream showed: tokens, status failed, endedAt, run usage and byModel', async () => {
  const t = await liveRun(async ({ onLine }) => { onLine(claudeUsage('m1', 4)); throw new Error('backend crashed') })
  await assert.rejects(t.go(), /backend crashed/)
  const a = t.agentNow()
  assert.equal(a.status, 'failed')
  assert.ok(a.endedAt)
  assert.equal(a.liveTokens, undefined)
  assert.deepEqual({ ...a.tokens }, { input: 16, output: 4, cacheRead: 10, cacheWrite: 5 })
  const u = t.store.get(t.id).usage
  assert.deepEqual([u.input, u.output, u.cacheRead, u.cacheWrite], [16, 4, 10, 5])
  assert.equal(u.byModel[`${a.provider}/${a.model}`], 20)
})

test('a stopped agent whose backend reports zero usage keeps liveTokens; a non-zero backend usage wins', async () => {
  for (const [usage, input] of [[{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 100], [{ input: 500, output: 5, cacheRead: 0, cacheWrite: 0 }, 500]]) {
    const ac = new AbortController()
    const t = await liveRun(async ({ onLine }) => { onLine(hermesUsage(100)); ac.abort(); return { ok: false, error: 'planner stopped', stopReason: 'cancelled', usage } })
    await t.engine.agent(t.id, 'planner', 'planner', { cwd: t.repo, prompt: 'p', signal: ac.signal })
    const a = t.agentNow()
    assert.equal(a.status, 'cancelled')
    assert.ok(a.endedAt)
    assert.equal(a.tokens.input, input)
    assert.equal(a.liveTokens, undefined)
    assert.equal(t.store.get(t.id).usage.input, input)
  }
})

test('a throw after an abort is cancelled, and a throw with no stream usage leaves no tokens', async () => {
  const ac = new AbortController()
  const t = await liveRun(async () => { ac.abort(); throw new Error('killed') })
  await assert.rejects(t.engine.agent(t.id, 'planner', 'planner', { cwd: t.repo, prompt: 'p', signal: ac.signal }), /killed/)
  assert.equal(t.agentNow().status, 'cancelled')
  const u = await liveRun(async () => { throw new Error('no usage') })
  await assert.rejects(u.go(), /no usage/)
  assert.equal(u.agentNow().status, 'failed')
  assert.equal(u.agentNow().tokens, undefined)
  assert.equal(u.store.get(u.id).usage.input, 0)
})

test('two Claude messages less than a second apart, then a throw or a stop with zero usage: both are kept (the writer\'s timer had not fired)', async () => {
  const want = { input: 32, output: 10, cacheRead: 20, cacheWrite: 10 }
  const t = await liveRun(async ({ onLine }) => { onLine(claudeUsage('m1', 4)); onLine(claudeUsage('m2', 6)); throw new Error('crash') })
  await assert.rejects(t.go(), /crash/)
  assert.deepEqual({ ...t.agentNow().tokens }, want)
  assert.equal(t.store.get(t.id).usage.output, 10)
  const ac = new AbortController()
  const c = await liveRun(async ({ onLine }) => { onLine(claudeUsage('m1', 4)); onLine(claudeUsage('m2', 6)); ac.abort(); return { ok: false, error: 'stopped', stopReason: 'cancelled', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } })
  await c.engine.agent(c.id, 'planner', 'planner', { cwd: c.repo, prompt: 'p', signal: ac.signal })
  assert.equal(c.agentNow().status, 'cancelled')
  assert.deepEqual({ ...c.agentNow().tokens }, want)
  assert.equal(c.store.get(c.id).usage.input, 32)
})

test('a settled agent is not written again by the usage timer: no store write after the end', async () => {
  const t = await liveRun(async ({ onLine }) => { onLine(claudeUsage('m1', 4)); onLine(claudeUsage('m2', 6)); return { ok: true, text: 'a', model: 'claude-sonnet-5-5', usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } } })
  await t.go()
  let writes = 0
  const save = t.store.save.bind(t.store)
  t.store.save = (run) => { writes++; return save(run) }
  const stamp = t.store.get(t.id).updatedAt
  await new Promise((res) => setTimeout(res, 1100))
  assert.equal(writes, 0)
  assert.equal(t.store.get(t.id).updatedAt, stamp)
  assert.equal(t.agentNow().tokens.input, 5)
})

test('quota fallback: each attempt is billed under its own provider and model, also when the retry throws', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const calls = []
  const runAgent = async ({ route, onLine }) => {
    calls.push(route.provider)
    if (route.provider === 'codex') return { ok: false, error: 'rate limit hit', model: route.model, usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 } }
    onLine(claudeUsage('m1', 4))
    throw new Error('retry crashed')
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog), onAgentLine: agentActivityWriter(store) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const codex = resolveRoles(catalog).cross_check
  assert.equal(codex.provider, 'codex')
  await assert.rejects(engine.agent(r.id, 'cross-check', codex, { cwd: repo, prompt: 'p' }), /retry crashed/)
  assert.deepEqual(calls, ['codex', 'claude'])
  const out = store.get(r.id)
  assert.equal(out.usage.byModel[`codex/${codex.model}`], 55)
  assert.equal(out.usage.byModel[`claude/${resolveRoles(catalog).cross_check_fallback.model}`], 20) // 16 + 4: the retry's own stream
  assert.equal(out.usage.input, 66)
  assert.equal(out.agents[0].status, 'failed')
  assert.equal(out.agents[0].provider, 'claude')
  assert.equal(out.agents[0].tokens.input, 16) // the agent record shows the retry's
})

test('a guarded tester that is stopped after it wrote to the worktree is stored cancelled, not failed', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const ac = new AbortController()
  const runAgent = async (a) => { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 999\n'); ac.abort(); return { ok: false, error: 'stopped', stopReason: 'cancelled' } }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const wt = await engine.worktree(r.id)
  const res = await engine.agent(r.id, 'tester', 'tester', { cwd: wt.path, prompt: 'p', signal: ac.signal })
  assert.match(res.error, /must not edit it/) // the caller still hears the guard's error
  const a = store.get(r.id).agents[0]
  assert.equal(a.status, 'cancelled')
  assert.equal(a.stopReason, 'cancelled')
  assert.match(a.error, /must not edit it/)
})

test('planning adds no step: follow, status and the step count stay as they were, also when it gives no spec', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  let during
  const runAgent = async () => { during = store.get(r.id).steps ?? []; return { ok: false, error: 'no answer' } }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  await assert.rejects(engine.plan(r.id, null, undefined), /did not produce a spec/)
  assert.deepEqual(during, [])
  assert.deepEqual(store.get(r.id).steps ?? [], [])
})

test('a plan that fails ends the run with the reason, so the board does not show it as planning for ever; a stop and an answer keep their own end', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const plan = async (res, over = {}, during = () => {}) => {
    const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'g' }), ...over })
    const engine = new Engine({ run, store, runAgent: async () => { during(r.id); return res }, roles: () => resolveRoles(catalog) })
    await assert.rejects(engine.plan(r.id, null, undefined))
    return store.get(r.id)
  }
  const down = { ok: false, error: 'Gateway draining: update_paused' }
  const failed = await plan(down)
  assert.equal(failed.stage, 'cancelled')
  assert.deepEqual(failed.blocked, { reason: 'plan_failed', detail: 'the planner did not produce a spec: Gateway draining: update_paused' })
  assert.deepEqual(board(store).runs, [])
  const lines = statusView(failed)
  assert.equal(lines[0], '⛔ BLOCKED (plan_failed)')
  assert.match(lines.at(-1), /^You: start it again/)
  const badSpec = await plan({ ok: true, text: '# T\n## Goal\ng\n## Acceptance criteria\n- [ ] AC1: x\n## Scope\n- Branch: #27\n' }) // the planner answered, its spec is refused
  assert.deepEqual([badSpec.stage, badSpec.blocked?.reason], ['cancelled', 'plan_failed'])
  const stopped = await plan(down, {}, (id) => store.update(id, (x) => { x.stage = 'cancelled' }))
  assert.equal(stopped.blocked, undefined) // the user's stop is not a failed plan
  assert.equal((await plan(down, { answering: 't' })).stage, 'plan') // `run --answer` puts its run back itself
})

// ---- follow-up reviews: round 1 is the complete review, a later round judges the repair since the reviewed commit
test('reviewMode: follow-up whenever the reviewed commit is an ancestor and nothing tracked is uncommitted, whatever the size or risk', () => {
  const small = { level: 1, risky: [], lines: 20 }
  const sha = 'a'.repeat(40)
  assert.deepEqual(reviewMode({ reviewedHead: sha, ancestor: true, repair: small }), { followUp: true, lines: 20 })
  assert.deepEqual(reviewMode({ reviewedHead: sha, ancestor: true, repair: { level: 0, risky: [] } }), { followUp: true, lines: 0 }) // docs only
  assert.deepEqual(reviewMode({ reviewedHead: sha, ancestor: true, repair: { ...small, lines: 5000 } }), { followUp: true, lines: 5000 }) // big: still a follow-up
  assert.deepEqual(reviewMode({ reviewedHead: sha, ancestor: true, repair: { ...small, risky: ['auth/login.js'] } }), { followUp: true, lines: 20 }) // risky: the security reviewer re-runs on the repair diff
  assert.deepEqual(reviewMode({ ancestor: false }), { followUp: false, reason: 'first review' })
  assert.match(reviewMode({ reviewedHead: sha, ancestor: false }).reason, /^the earlier review at aaaaaaaaaa is not in this branch/)
  assert.match(reviewMode({ reviewedHead: sha, ancestor: true, repair: small, dirty: ['gen.txt'] }).reason, /^tracked edits are not committed \(gen\.txt\)/)
})

const FULL = /Later review rounds look only at the repair, so report every CRITICAL and MAJOR problem you can find now, not only the first ones\./
const majorOn = (title) => ({ structured: { ready: false, summary: 'no', criteria: [{ id: 'AC1', met: true, evidence: 'check.mjs:1', not_run: false }, { id: 'AC2', met: false, evidence: 'not yet', not_run: false }], findings: [{ severity: 'MAJOR', title, file: 'app.js', line: 1, detail: 'a must be 3' }] } })
// the same finding with every criterion met: only a review: item is open
const reviewOnly = (title) => ({ structured: { ready: false, summary: 'no', criteria: [{ id: 'AC1', met: true, evidence: 'check.mjs:1', not_run: false }, { id: 'AC2', met: true, evidence: 'app.js:1', not_run: false }], findings: [{ severity: 'MAJOR', title, file: 'app.js', line: 1, detail: 'a must be 3' }] } })
const allMet = (evidence) => ({ structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence, not_run: false }, { id: 'AC2', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } })

/** A run whose implementer sets a = 2, whose repairer is `repair(req, n)`, and whose reviewer is `review(n)`; `repo` is the user's checkout. */
async function followUpRun({ config = {}, seed, implement, repair, review, cross = () => clear, usage }) {
  const repo = await makeRepo()
  if (seed) { seed(repo); await git(run, repo, ['add', '-A']); await git(run, repo, ['commit', '-q', '-m', 'seed']) }
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'off', ...config }))
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  let r
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); implement?.(req); return {} }
    if (role === 'repairer') return repair(req, n, store.get(r.id)) ?? {}
    if (role === 'cross-check') return cross(n)
    if (role === 'security-reviewer') return clear // a risky diff also starts the security reviewer; these tests are about the code reviewer
    return review(n)
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage })
  const spec = '# Set a\n## Goal\nset a to 3\n## Acceptance criteria\n- [ ] AC1: a\n- [ ] AC2: b\n'
  r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=3' }), spec: { title: 'Set a', text: spec, sha256: sha256(spec) }, criteria: [{ id: 'AC1', text: 'a', status: 'pending' }, { id: 'AC2', text: 'b', status: 'pending' }] })
  const prompts = (role) => subagents.calls.filter((c) => c.role === role).map((c) => c.prompt)
  return { repo, store, subagents, engine, id: r.id, prompts }
}
const bump = (req) => writeFileSync(join(req.cwd, 'app.js'), 'export const a = 3\n')
const logged = (out, re) => out.notes.some((n) => re.test(n.text))

test('follow-up review: round 1 is the full brief, after a small repair round 2 reviews only the repair; a criterion met in round 1 stays met', async () => {
  for (const repeats of [true, false]) { // the reviewer repeats AC1 with `unchanged since`, or leaves it out
    let reviewedAtRepair
    const t = await followUpRun({
      repair: (req, n, state) => { reviewedAtRepair = state.reviewedHead; bump(req) }, // touches app.js only: AC1's evidence is check.mjs
      review: (n) => (n === 1 ? majorOn('wrong value') : repeats ? allMet(`unchanged since ${reviewedAtRepair}`) : { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC2', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } }),
    })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const [first, again] = t.prompts('reviewer')
    assert.equal(reviewedAtRepair.length, 40) // AC1: the commit round 1 reviewed, recorded on the unit
    assert.match(first, FULL) // AC5
    assert.ok(first.includes(`git diff ${out.worktree.baseCommit}`) && !/FOLLOW-UP/.test(first))
    assert.ok(logged(out, /^full review: first review$/))
    assert.ok(again.includes(`earlier review at ${reviewedAtRepair} reported these open items`))
    assert.match(again, /````open-items\n- \[MAJOR\] wrong value \(app\.js:1\)\. a must be 3\n[\s\S]*AC2 is not met\. Reviewer: not yet\n````/)
    assert.ok(again.includes(`git diff ${reviewedAtRepair}..HEAD`))
    assert.ok(!again.includes(`git diff ${out.worktree.baseCommit}`) && !FULL.test(again)) // not the full-change instruction
    assert.ok(again.includes(`These were met at ${reviewedAtRepair}: AC1.`) && again.includes(`unchanged since ${reviewedAtRepair}`))
    assert.ok(logged(out, new RegExp(`^follow-up review: repair since ${reviewedAtRepair.slice(0, 10)} \\(2 lines\\)$`)))
    assert.deepEqual(out.criteria.map((c) => c.status), ['done', 'done']) // AC1 stays met at READY
    assert.equal(out.reviewedHead, out.ready.head) // AC1: recorded after the review that came back structured
    assert.deepEqual(out.reviewedOpen, [])
  }
})

test('follow-up review: a repair above bigDiffLines, or one that touches a risky path, is still a follow-up of the repair diff', async () => {
  const cases = [
    { config: { bigDiffLines: 5 }, repair: (req) => writeFileSync(join(req.cwd, 'app.js'), `${Array.from({ length: 8 }, (_, i) => `export const b${i} = ${i}`).join('\n')}\n`) },
    { repair: (req) => { bump(req); mkdirSync(join(req.cwd, 'auth'), { recursive: true }); writeFileSync(join(req.cwd, 'auth', 'login.js'), 'export const ok = 1\n') } },
  ]
  for (const c of cases) {
    let reviewedAtRepair
    const t = await followUpRun({ config: c.config, repair: (req, n, state) => { reviewedAtRepair = state.reviewedHead; return c.repair(req) }, review: (n) => (n === 1 ? majorOn('wrong value') : allMet('x')) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const [first, again] = t.prompts('reviewer')
    assert.ok(first.includes(`git diff ${out.worktree.baseCommit}`) && FULL.test(first) && !/FOLLOW-UP/.test(first))
    assert.ok(again.includes(`git diff ${reviewedAtRepair}..HEAD`) && !FULL.test(again) && /FOLLOW-UP/.test(again))
    assert.ok(logged(out, new RegExp(`^follow-up review: repair since ${reviewedAtRepair.slice(0, 10)} \\(\\d+ lines\\)$`)), JSON.stringify(out.notes.map((n) => n.text)))
    assert.ok(!out.notes.some((n) => /the repair is big|the repair touches a risky path/.test(n.text)))
  }
})

test('follow-up review: a no-op repair with only review items is a follow-up since HEAD and repeats no cross-check; with a cross: item both run again', async () => {
  const always = { crossCheck: 'always' }
  const noop = () => ({ text: 'No code change needed: I checked by hand.' })
  const finding = (n) => (n === 1 ? reviewOnly('stale description') : allMet('x'))
  const crossBad = { structured: { ready: false, summary: 'no', criteria: [], findings: [{ severity: 'MAJOR', title: 'cross says stale', file: 'app.js', line: 1, detail: 'd' }] } }
  // review items only: the cross-check ran in round 1 (clear) and is not repeated
  let t = await followUpRun({ config: always, repair: noop, review: finding })
  let out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.prompts('cross-check').length, 1)
  let [, again] = t.prompts('reviewer')
  assert.ok(again.includes(`git diff ${out.ready.head}..HEAD`) && again.includes(`earlier review at ${out.ready.head}`))
  assert.match(again, /second look at the same code[\s\S]*````reported\n[\s\S]*I checked by hand/) // today's context block is kept
  assert.ok(logged(out, new RegExp(`^follow-up review: repair since ${out.ready.head.slice(0, 10)} \\(0 lines\\)$`)))
  // a cross: item is open: the reviewer and the cross-checker both look again, both with the follow-up brief
  t = await followUpRun({ config: always, repair: noop, review: finding, cross: (n) => (n === 1 ? crossBad : clear) })
  out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const crosses = t.prompts('cross-check')
  assert.equal(crosses.length, 2)
  assert.match(crosses[0], FULL)
  assert.ok(crosses[1].includes(`git diff ${out.ready.head}..HEAD`) && /````open-items\n[\s\S]*cross says stale/.test(crosses[1]) && /````reported\n/.test(crosses[1]))
  assert.equal(t.prompts('reviewer').length, 2)
})

test('follow-up review: a repair that moves a file out of a risky path is a follow-up; tracked edits left behind give the full brief', async () => {
  const mv = (req) => { bump(req); mkdirSync(join(req.cwd, 'lib'), { recursive: true }); renameSync(join(req.cwd, 'auth', 'login.js'), join(req.cwd, 'lib', 'login.js')) }
  const cases = [
    { implement: (req) => { mkdirSync(join(req.cwd, 'auth')); writeFileSync(join(req.cwd, 'auth', 'login.js'), 'export const ok = 1\n') }, repair: mv, follow: true },
    // a check rewrites a tracked file after the leftovers were committed: `git diff <since>..HEAD` would not show it
    { config: { checks: { unit: 'node gen.mjs' } }, implement: (req) => writeFileSync(join(req.cwd, 'gen.mjs'), "import { appendFileSync } from 'node:fs'; appendFileSync('gen.txt', 'x')"), repair: bump, log: /^full review: tracked edits are not committed \(gen\.txt\)/ },
  ]
  for (const c of cases) {
    let reviewedAtRepair
    const t = await followUpRun({ config: c.config, implement: c.implement, repair: (req, n, state) => { reviewedAtRepair = state.reviewedHead; return c.repair(req) }, review: (n) => (n === 1 ? majorOn('wrong value') : allMet('x')) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const [first, again] = t.prompts('reviewer')
    assert.ok(first.includes(`git diff ${out.worktree.baseCommit}`) && FULL.test(first) && !/FOLLOW-UP/.test(first))
    if (c.follow) {
      assert.ok(again.includes(`git diff ${reviewedAtRepair}..HEAD`) && !FULL.test(again) && /FOLLOW-UP/.test(again))
      assert.ok(logged(out, new RegExp(`^follow-up review: repair since ${reviewedAtRepair.slice(0, 10)} \\(\\d+ lines\\)$`)))
    } else {
      assert.ok(again.includes(`git diff ${out.worktree.baseCommit}`) && FULL.test(again) && !/FOLLOW-UP/.test(again), JSON.stringify(out.notes.map((n) => n.text)))
      assert.ok(logged(out, c.log), JSON.stringify(out.notes.map((n) => n.text)))
    }
  }
})

test('review skills: a rename out of a risky path (auth/ to lib/) still starts the security reviewer, which carries security-review; the code reviewer does not', async () => {
  const seed = (repo) => { mkdirSync(join(repo, 'auth')); writeFileSync(join(repo, 'auth', 'login.js'), 'export const ok = 1\n') }
  const mv = (req) => { mkdirSync(join(req.cwd, 'lib')); renameSync(join(req.cwd, 'auth', 'login.js'), join(req.cwd, 'lib', 'login.js')) }
  const t = await followUpRun({ seed, implement: mv, repair: bump, review: (n) => (n === 1 ? majorOn('wrong value') : allMet('x')) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const [first, again] = t.prompts('reviewer')
  assert.ok(!first.includes('````core/security-review\n') && !again.includes('````core/security-review\n'))
  assert.deepEqual(t.prompts('security-reviewer').map((p) => p.includes('````core/security-review\n')), [true]) // the small repair left its area alone: not run again
  assert.ok(logged(out, /^follow-up review: repair since /) && !FULL.test(again)) // a small repair of a moved file is still a follow-up
})

// ---- open MINORs: carried into the next follow-up brief and recorded as reviewedMinor
const minorOn = (title, r = reviewOnly('wrong value')) => ({ structured: { ...r.structured, findings: [...r.structured.findings, { severity: 'MINOR', title, file: 'app.js', line: 2, detail: 'rename it' }] } })
// a check that rewrites a tracked file after each commit: every later round is a full review (a big repair no longer is)
const fullRounds = { config: { checks: { unit: 'node gen.mjs' } }, implement: (req) => writeFileSync(join(req.cwd, 'gen.mjs'), "import { appendFileSync } from 'node:fs'; appendFileSync('gen.txt', 'x')") }
const NIT = { title: 'vague name', file: 'app.js', text: '[MINOR] vague name (app.js:2). rename it' }

test('open MINORs: the round-2 follow-up brief shows the MINOR in its own fence; a follow-up that re-reports it keeps it, one that drops it clears it', async () => {
  for (const reports of [true, false]) {
    const t = await followUpRun({ repair: bump, review: (n) => (n === 1 ? minorOn('vague name') : reports ? minorOn('vague name', allMet('x')) : allMet('x')) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const [first, again] = t.prompts('reviewer')
    assert.ok(!first.includes('open-minor'))
    assert.match(again, /````open-items\n- \[MAJOR\] wrong value \(app\.js:1\)\. a must be 3\n````/) // the blocking item, as today: the MINOR is not in it
    assert.match(again, /````open-minor\n- \[MINOR\] vague name \(app\.js:2\)\. rename it\n````/)
    assert.match(again, /say in the summary whether it is fixed; report one still open as a finding again/)
    assert.deepEqual(out.reviewedMinor, reports ? [NIT] : [])
  }
})

test('open MINORs: a full round (tracked edit left by a check) keeps the earlier MINOR it was not asked about, adds its own, and lists each file|title once', async () => {
  const cases = [
    { r2: allMet('x'), want: [NIT] }, // not asked about, not re-reported: kept
    { r2: minorOn('other nit', allMet('x')), want: [{ ...NIT, title: 'other nit', text: '[MINOR] other nit (app.js:2). rename it' }, NIT] },
    { r2: minorOn('vague name', allMet('x')), want: [NIT] }, // re-reported: once
  ]
  for (const c of cases) {
    const t = await followUpRun({ ...fullRounds, repair: bump, review: (n) => (n === 1 ? minorOn('vague name') : c.r2) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const [, again] = t.prompts('reviewer')
    assert.ok(FULL.test(again) && !/open-minor/.test(again)) // a full review is not given the earlier findings
    assert.deepEqual(out.reviewedMinor, c.want)
  }
})

test('open MINORs: a full round that re-reports the earlier MINOR as MAJOR drops the MINOR, so a later fix leaves it out of the list', async () => {
  const grow = (req, n) => writeFileSync(join(req.cwd, 'app.js'), `export const a = 3\nexport const r${n} = ${n}\n`)
  const t = await followUpRun({ ...fullRounds, repair: grow, review: (n) => (n === 1 ? minorOn('vague name') : n === 2 ? majorOn('vague name') : allMet('x')) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const [, r2, r3] = t.prompts('reviewer')
  assert.ok(FULL.test(r2) && FULL.test(r3)) // both later rounds are full reviews
  assert.deepEqual(out.reviewedMinor, [])
  // each review step carries its own blocking count (round 1: minorOn's MAJOR; round 2: the MAJOR), so the board shows Code red the moment its reviewer answers
  assert.deepEqual(out.steps.filter((s) => s.key === 'review' && !s.task).map((s) => [s.round, s.open]), [[1, 1], [2, 1], [3, 0]])
})

test('open MINORs: the cross-check\'s MINOR is recorded and carried like the reviewer\'s; a MAJOR is never listed as a MINOR', async () => {
  const crossNit = { structured: { ready: true, summary: 'ok', criteria: [], findings: [{ severity: 'MINOR', title: 'cross nit', file: 'lib.js', detail: 'd' }] } }
  const t = await followUpRun({ config: { crossCheck: 'always' }, repair: bump, review: (n) => (n === 1 ? majorOn('wrong value') : allMet('x')), cross: (n) => (n === 1 ? crossNit : clear) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.match(t.prompts('reviewer')[1], /````open-minor\n- \[MINOR\] cross nit \(lib\.js\)\. d\n````/) // no line: no ":line"
  assert.deepEqual(out.reviewedMinor, []) // round 2 (a follow-up) reported none
  const second = await followUpRun({ config: { crossCheck: 'always' }, repair: bump, review: (n) => (n === 1 ? majorOn('wrong value') : minorOn('vague name', allMet('x'))), cross: (n) => (n === 1 ? crossNit : clear) })
  const done = await second.engine.execute(second.id, {})
  assert.deepEqual(done.reviewedMinor, [NIT]) // the MAJOR of round 1 is not in the list
})

test('reviewGuide: the code reviewer\'s guide is kept across rounds (a file listed again is replaced); the cross-check\'s is ignored; a malformed one is dropped', async () => {
  const withGuide = (r, guide) => ({ structured: { ...r.structured, guide } })
  const t = await followUpRun({
    config: { crossCheck: 'always' }, repair: bump,
    review: (n) => (n === 1
      ? withGuide(majorOn('wrong value'), [{ file: 'app.js', check: 'round one' }, { file: 'lib.js', check: 'only round one' }])
      : withGuide(allMet('x'), [{ file: 'app.js', check: 'round two' }, { file: 'new.js', check: 'added' }, { file: 'bad.js' }, 'junk'])),
    cross: () => withGuide(clear, [{ file: 'cross.js', check: 'must not appear' }]),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.reviewGuide, [{ file: 'app.js', check: 'round two' }, { file: 'lib.js', check: 'only round one' }, { file: 'new.js', check: 'added' }])
  // a reviewer that sends no guide leaves none
  const none = await followUpRun({ repair: bump, review: (n) => (n === 1 ? majorOn('wrong value') : allMet('x')) })
  assert.deepEqual((await none.engine.execute(none.id, {})).reviewGuide, [])
})

test('reviewGuide: a follow-up with no stored guide (an older run) asks for a whole-branch guide; with one it does not', async () => {
  const withGuide = (r, guide) => ({ structured: { ...r.structured, guide } })
  const whole = /list every file of the whole change/
  const old = await followUpRun({ repair: bump, review: (n) => (n === 1 ? majorOn('wrong value') : withGuide(allMet('x'), [{ file: 'app.js', check: 'whole branch' }, { file: 'lib.js', check: 'also' }])) })
  const done = await old.engine.execute(old.id, {})
  assert.equal(done.stage, 'ready', JSON.stringify(done.blocked ?? done.notes))
  const [, r2] = old.prompts('reviewer')
  assert.ok(!FULL.test(r2) && whole.test(r2), 'round 2 is a follow-up that asks for the whole guide')
  assert.deepEqual(done.reviewGuide, [{ file: 'app.js', check: 'whole branch' }, { file: 'lib.js', check: 'also' }])
  const fresh = await followUpRun({ repair: bump, review: (n) => (n === 1 ? withGuide(majorOn('wrong value'), [{ file: 'app.js', check: 'one' }]) : allMet('x')) })
  await fresh.engine.execute(fresh.id, {})
  assert.doesNotMatch(fresh.prompts('reviewer')[1], whole)
})

test('follow-up review: a no-op repair after a review pause still measures the repair from the last completed review, whatever the repair touches', async () => {
  const cases = [
    (req) => bump(req), // small
    (req) => { bump(req); mkdirSync(join(req.cwd, 'auth'), { recursive: true }); writeFileSync(join(req.cwd, 'auth', 'login.js'), 'export const ok = 1\n') }, // touches a risky path: still a follow-up
  ]
  for (const repair of cases) {
    let reviewedAtRepair
    const t = await followUpRun({
      repair: (req, n, state) => { if (n === 1) { reviewedAtRepair = state.reviewedHead; return repair(req) } return { text: 'No code change needed.' } },
      review: (n) => { if (n === 2) throw new Error('usage limit reached'); return n === 1 ? reviewOnly('wrong value') : allMet('x') },
    })
    const paused = await t.engine.execute(t.id, {})
    assert.equal(paused.stage, 'paused', JSON.stringify(paused.blocked ?? paused.notes))
    assert.equal(paused.reviewedHead, reviewedAtRepair) // the pause left the round-1 review as the last completed one
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const third = t.prompts('reviewer')[2]
    assert.match(third, /second look at the same code/) // the context block is kept
    assert.ok(third.includes(`git diff ${reviewedAtRepair}..HEAD`) && !FULL.test(third))
    assert.ok(logged(out, new RegExp(`^follow-up review: repair since ${reviewedAtRepair.slice(0, 10)} \\(\\d+ lines\\)$`)))
  }
})

// ---- the one GPT cross-check of a risky repair

const crossMajor = (title) => ({ structured: { ready: false, summary: 'no', criteria: [], findings: [{ severity: 'MAJOR', title, file: 'app.js', line: 1, detail: 'd' }] } })
const gpt = resolveRoles(catalog).cross_check.model
const quota = (usedPercent) => async () => ({ windows: [{ usedPercent }] })
const safe = (n) => (req) => writeFileSync(join(req.cwd, 'app.js'), `export const a = 3\nexport const s${n} = 1\n`)
const risky = (n) => (req) => { mkdirSync(join(req.cwd, 'auth'), { recursive: true }); writeFileSync(join(req.cwd, 'auth', `f${n}.js`), `export const ok = ${n}\n`) }
/** Round n's repair is `repairs[n - 1]`; review rounds before the last one each find a new MAJOR, so the next repair starts. */
const repairRun = ({ repairs, cross, usage = quota(10), config }) => followUpRun({
  config: { crossCheck: 'always', ...config }, usage, cross,
  repair: (req, n, state) => repairs[n - 1](req, state),
  review: (n) => (n <= repairs.length ? reviewOnly(`round ${n}`) : allMet('x')),
})
const crossModels = (t) => t.subagents.calls.filter((c) => c.role === 'cross-check').map((c) => c.model)
const skips = (out) => out.notes.map((n) => n.text).filter((x) => /^cross-check of the repair since \w{10} skipped: /.test(x))

test('repair cross-check: the first risky repair gets one GPT follow-up over every repair since the commit it read; its MAJOR is repaired; no third check', async () => {
  let read
  const t = await repairRun({
    repairs: [(req, state) => { read = state.reviewedHead; safe(1)(req) }, risky(2), risky(3)],
    cross: (n) => (n === 1 ? crossMajor('cross one') : n === 2 ? crossMajor('cross two') : clear),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(crossModels(t), [gpt, gpt]) // rounds 1 and 3 only
  const [first, again] = t.prompts('cross-check')
  assert.match(first, FULL)
  assert.ok(again.includes(`git diff ${read}..HEAD`) && !FULL.test(again) && !again.includes(`git diff ${out.worktree.baseCommit}`))
  assert.match(again, /````open-items\n- \[MAJOR\] cross one \(app\.js:1\)\. d\n````/)
  assert.ok(again.includes(`These were met at ${read}: AC1, AC2.`))
  assert.match(again, /only when it is about this repair or an open item above, and a realistic input/)
  assert.doesNotMatch(first, /about this repair or an open item/)
  assert.match(t.prompts('repairer')[2], /cross two/) // AC5: a repair item of its own
  assert.ok(logged(out, new RegExp(`^cross-check: ${gpt} \\(ChatGPT quota at 10%\\) on the repair since ${read.slice(0, 10)}$`)))
  assert.deepEqual(skips(out), [])
})

test('repair cross-check: no GPT quota (busy or unknown) skips it with one log line, never on Claude, and a later round still runs it', async () => {
  for (const [usage, why] of [[quota(80), /ChatGPT quota at 80%/], [undefined, /ChatGPT quota unknown/]]) {
    const t = await repairRun({ repairs: [risky(1)], usage: usage ?? (async () => undefined) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(crossModels(t).length, 1) // the first cross-check only (on Claude, as today)
    assert.equal(skips(out).length, 1, JSON.stringify(out.notes))
    assert.match(skips(out)[0], why)
    assert.doesNotMatch(skips(out)[0], /using Claude/)
    assert.ok(!out.crossRepairChecked)
  }
  let used = 10
  const t = await repairRun({ repairs: [(req) => { used = 80; risky(1)(req) }, (req) => { used = 10; safe(2)(req) }], usage: async () => ({ windows: [{ usedPercent: used }] }) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(crossModels(t), [gpt, gpt])
  assert.equal(skips(out).length, 1)
  // the role set to a Claude model: there is no GPT to ask
  const own = await repairRun({ repairs: [risky(1)] })
  const roles = resolveRoles(catalog)
  own.engine.d.roles = () => ({ ...roles, cross_check: roles.cross_check_fallback })
  const done = await own.engine.execute(own.id, {})
  assert.equal(done.stage, 'ready', JSON.stringify(done.blocked ?? done.notes))
  assert.equal(crossModels(own).length, 1)
  assert.match(skips(done)[0], /the cross_check role is not a GPT model$/)
  // a Codex model set as the fallback: a busy quota still starts no check
  const back = await repairRun({ repairs: [risky(1)], usage: quota(80) })
  back.engine.d.roles = () => ({ ...roles, cross_check_fallback: { ...roles.cross_check } })
  const held = await back.engine.execute(back.id, {})
  assert.equal(held.stage, 'ready', JSON.stringify(held.blocked ?? held.notes))
  assert.equal(crossModels(back).length, 1) // the first cross-check only, on the fallback as today
  assert.match(skips(held)[0], /ChatGPT quota at 80%, saving it$/)
})

test('repair cross-check: a repair outside the risky paths starts none and logs nothing', async () => {
  const t = await repairRun({ repairs: [safe(1), safe(2)] })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(crossModels(t), [gpt])
  assert.ok(!logged(out, /on the repair since|cross-check of the repair/))
})

test('repair cross-check: a round that pauses keeps the check for the resume; crossCheck off by then starts none', async () => {
  for (const [crossCheck, want] of [['always', 3], ['off', 2]]) {
    const t = await followUpRun({
      config: { crossCheck: 'always' }, usage: quota(10),
      repair: (req, n) => (n === 1 ? risky(1)(req) : { text: 'No code change needed.' }),
      review: (n) => { if (n === 2) throw new Error('usage limit reached'); return n === 1 ? reviewOnly('wrong value') : allMet('x') },
    })
    assert.equal((await t.engine.execute(t.id, {})).stage, 'paused')
    writeFileSync(join(t.repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck }))
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(crossModels(t).length, want, crossCheck)
  }
})

test('repair cross-check: a second look on newer code moves the read commit, so a later safe repair starts none', async () => {
  let read, resumed, beforeRisky
  // round 1: GPT reads A and leaves an item; the risky repair B pauses in review; the resume changes nothing and takes the second look at A..B
  const t = await followUpRun({
    config: { crossCheck: 'always', maxRounds: 6 }, usage: quota(10),
    cross: (n) => (n === 1 ? crossMajor('cross one') : clear),
    repair: (req, n, state) => {
      if (n === 1) { read = state.crossRead.head; return risky(1)(req) }
      if (n === 2) return { text: 'No code change needed.' }
      if (n === 3) { resumed = state.crossRead.head; return safe(3)(req) }
      beforeRisky = state.crossRepairChecked ?? false
      risky(4)(req)
    },
    review: (n) => { if (n === 2) throw new Error('usage limit reached'); return n < 5 ? reviewOnly(`round ${n}`) : allMet('x') },
  })
  assert.equal((await t.engine.execute(t.id, {})).stage, 'paused')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const prompts = t.prompts('cross-check')
  assert.equal(prompts.length, 4) // first, the check the pause dropped, the second look, and the one after the last risky repair
  assert.match(prompts[2], /second look at the same code/)
  assert.equal(beforeRisky, false) // the safe repair started no check
  assert.notEqual(resumed, read)
  assert.ok(prompts[3].includes(`git diff ${resumed}..HEAD`)) // from the commit the second look read
  assert.equal(out.notes.filter((n) => /on the repair since/.test(n.text)).length, 2)
})

test('repair cross-check: a tracked edit a check left uncommitted skips the round with one log line; a later clean round runs it', async () => {
  const t = await followUpRun({
    // the check rewrites tracked gen.txt from app.js: round 2 changes app.js (dirty), round 3 does not (clean)
    config: { crossCheck: 'always', checks: { unit: 'node gen.mjs' } }, usage: quota(10),
    seed: (repo) => {
      writeFileSync(join(repo, 'gen.txt'), 'old\n')
      writeFileSync(join(repo, 'gen.mjs'), "import { readFileSync, writeFileSync } from 'node:fs'; writeFileSync('gen.txt', readFileSync('app.js'))")
    },
    repair: (req, n) => { if (n === 1) safe(1)(req); risky(n)(req) },
    review: (n) => (n < 3 ? reviewOnly(`round ${n}`) : allMet('x')),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(skips(out).length, 1, JSON.stringify(out.notes))
  assert.match(skips(out)[0], /tracked edits are not committed \(gen\.txt\)$/)
  assert.deepEqual(crossModels(t), [gpt, gpt])
  assert.match(t.prompts('cross-check')[1], /about this repair or an open item/)
})

test('repair cross-check: a run recorded before this change has no read commit and gets none', async () => {
  let t
  t = await repairRun({ repairs: [(req) => { t.store.update(t.id, (x) => { delete x.crossRead }); risky(1)(req) }] })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.crossChecked, true)
  assert.deepEqual(crossModels(t), [gpt])
  assert.ok(!logged(out, /on the repair since|cross-check of the repair/))
})

test('repair cross-check: a read commit that a rebase removed gives no check and one log line in each such round', async () => {
  const rewrite = (req) => { execFileSync('git', ['commit', '-q', '--amend', '-m', 'rewritten'], { cwd: req.cwd }); risky(1)(req) }
  const t = await repairRun({ repairs: [rewrite, risky(2)] })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(crossModels(t), [gpt])
  assert.equal(skips(out).length, 2, JSON.stringify(out.notes)) // the record is kept: a git call that failed once does not end the check
  for (const line of skips(out)) assert.match(line, /not in this branch any more/)
})

test('repair cross-check: no answer from GPT leaves the Claude review standing, uses up the check and never retries on Claude', async () => {
  for (const fail of [() => ({}), () => { throw new Error('usage limit reached') }]) {
    const t = await repairRun({ repairs: [risky(1), risky(2)], cross: (n) => (n === 1 ? clear : fail()) })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.deepEqual(crossModels(t), [gpt, gpt])
    assert.ok(logged(out, /^cross-check did not answer .*; the Claude review stands$/))
    assert.equal(out.crossRepairChecked, true)
  }
})

test('repair cross-check: a risky file GPT already read uncommitted (a check wrote it) does not make the repair risky', async () => {
  const t = await followUpRun({
    config: { crossCheck: 'always', checks: { unit: 'node gen.mjs' } }, usage: quota(10),
    implement: (req) => writeFileSync(join(req.cwd, 'gen.mjs'), "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('auth', { recursive: true }); writeFileSync('auth/gen.js', 'export const g = 1\\n')"),
    repair: safe(1), review: (n) => (n === 1 ? reviewOnly('wrong value') : allMet('x')),
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(crossModels(t), [gpt])
})

test('repair cross-check: a second look at open GPT items runs alone and does not use up the check', async () => {
  // round 1: GPT finds an item; round 2 changes nothing, so the same tree is looked at again; round 3 is the risky repair
  const t = await repairRun({ repairs: [() => ({ text: 'No code change needed.' }), risky(2)], cross: (n) => (n === 1 ? crossMajor('cross one') : clear) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(crossModels(t), [gpt, gpt, gpt])
  const [, look, repair] = t.prompts('cross-check')
  assert.match(look, /second look at the same code/)
  assert.doesNotMatch(look, /about this repair or an open item/)
  assert.match(repair, /about this repair or an open item/)
  assert.match(repair, /````open-items\n\(none\)\n````/) // what GPT left open after its second look
})

// ---------------------------------------------------------------- stack skills in the briefs

/** A skills/run folder of stub files for the core and stack names a brief can carry (`Sources: stub <name>`). */
function stubSkills() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-skills-'))
  for (const name of ['core/tdd', 'core/minimal-implementation', 'core/surgical-patch', 'core/debugging', 'core/review-lenses', 'core/security-review', 'core/acceptance-criteria', 'core/search-first', 'stack/go', 'stack/vue', 'stack/api', 'stack/python', 'stack/react', 'stack/react-native']) {
    mkdirSync(join(dir, name.split('/')[0]), { recursive: true })
    writeFileSync(join(dir, `${name}.md`), `Sources: stub ${name}\nbody of ${name}\n`)
  }
  return dir
}
const block = (name) => fence(name, `Sources: stub ${name}\nbody of ${name}`)
const GO_SPEC = '# Go\n## Goal\nset a\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: `internal/handlers/user.go`, `cmd/main.go` and tests.\n- Out: the rest\n## Approach\n- edit\n'

test('stack skills: a Go-scope spec puts stack/go in the implementer, repairer, debugger, reviewer and cross-check briefs; the planner gets none', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'always' }))
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'planner') return { text: GO_SPEC }
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n')
    if (role === 'repairer') writeFileSync(join(req.cwd, 'app.js'), n === 1 ? 'export const a = 2 // BUG again\n' : 'export const a = 2\n') // the same failure twice: the debugger runs
    if (role === 'reviewer' || role === 'cross-check') return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } }
    return { text: role === 'debugger' ? 'root cause: the BUG comment' : 'done' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'Go', text: GO_SPEC, sha256: sha256(GO_SPEC) }, criteria: [{ id: 'AC1', text: 'a', status: 'pending' }] })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const prompt = (role) => subagents.calls.find((c) => c.role === role)?.prompt
  for (const role of ['implementer', 'repairer', 'debugger', 'reviewer', 'cross-check']) {
    const p = prompt(role)
    assert.ok(p, `${role} ran`)
    assert.ok(p.includes(`Working rules for this task:\n`) && p.includes(block('stack/go')), role)
    assert.ok(p.indexOf('Working rules for this task') < p.indexOf(block('stack/go')), role)
    assert.ok(p.includes(block('stack/api')) && !p.includes('````stack/vue'), role) // handlers/ signals the api skill too; nothing else
  }
  assert.ok(prompt('implementer').includes(block('core/tdd')) && prompt('debugger').includes(block('core/debugging')) && prompt('reviewer').includes(block('core/review-lenses')))
  // the planner: a new run on the same engine
  const p = store.save(newRun(store, { sessionId: 's', repo, goal: 'a Go change' }))
  await engine.plan(p.id, null, undefined)
  const planner = prompt('planner')
  assert.ok(planner.includes(block('core/acceptance-criteria')))
  assert.ok(!planner.includes('stack/'), 'the planner has no stack block')
})

test('stack skills: with no path in the scope the repo manifests choose; no signal, no stack block; the per-project override applies', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, 'go.mod'), 'module x\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'go.mod'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const eng = new Engine({ skillsDir: stubSkills() })
  const of = (role, paths, r = repo) => eng.skillsFor({ repo: r }, role, { paths }).map((x) => x.name).filter((n) => n.startsWith('stack/'))
  assert.deepEqual(of('implementer', []), ['stack/go'])
  assert.deepEqual(of('implementer', ['b.py']), ['stack/python']) // a path in the scope beats the manifests
  assert.deepEqual(of('planner', ['a.go']), [])
  assert.deepEqual(of('implementer', undefined), ['stack/go'])
  assert.deepEqual(of('implementer', [], join(repo, 'nowhere')), []) // a repo that is not there: no signal, no throw
  // the override, from <repo>/.ardhan/project.json: added first, removed before the cap
  const config = (skills) => writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ lessons: false, skills }))
  config({ add: ['stack/vue'], remove: ['stack/go'] })
  assert.deepEqual(of('implementer', ['a.go', 'b.py']), ['stack/vue', 'stack/python'])
  assert.deepEqual(of('reviewer', ['a.go']), ['stack/vue'])
  assert.deepEqual(of('planner', ['a.go']), [])
  config({ add: ['core/tdd', '../x', 'constructor', '__proto__'], remove: 'stack/go' }) // junk is ignored
  assert.deepEqual(of('implementer', ['a.go']), ['stack/go'])
  writeFileSync(join(repo, '.ardhan', 'project.json'), '{ not json') // projectConfig answers { error }: the override is skipped, the run goes on
  assert.deepEqual(of('implementer', ['a.go']), ['stack/go'])
})

test('stack skills: the MR review picks them from the MR\'s changed files, for the reviewer and the cross-check', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: {}, lessons: false, crossCheck: 'always' }))
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const result = { verdict: 'approve', summary: 'fine', top_risk: 'none', lenses_run: ['correctness'], not_checked: [], prior: [], findings: [], before_merge: [] }
  const subagents = fakeSubagents(async () => ({ structured: result }))
  const argvs = []
  const recording = (argv, o) => { argvs.push(argv); return argv[0] === 'learn' ? Promise.resolve({ code: 0, stdout: 'must not be asked', stderr: '', ms: 0 }) : run(argv, o) } // never the installed learn
  const engine = new Engine({ run: recording, learnExe: () => 'learn', store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
  const sha = 'a'.repeat(40)
  const mr = { iid: 7, title: 't', description: 'd', state: 'opened', author: 'dev', sourceBranch: 'feat', targetBranch: 'main', headSha: sha, baseSha: sha, startSha: sha, webUrl: 'https://gitlab.test/g/p/-/merge_requests/7' }
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'Review !7' }), kind: 'review', reviewOf: { iid: 7, ref: '!7' } })
  engine.reviewRead = async () => ({ ok: true, run: store.get(r.id), forge: 'gitlab', mr, ci: 'none', notes: [], ticket: null, pairs: [], previous: null })
  // one Vue file and two Go files, one of them in handlers/: Go ranks first, then Vue (table order beats the api tie)
  engine.reviewTrees = async () => ({ head: { path: repo }, base: { path: repo }, probe: { path: repo }, mergeBase: sha, pairDiffs: [], security: { hits: [], notes: [] }, files: { 'internal/handlers/user.go': 10, 'internal/store.go': 3, 'web/App.vue': 2 } })
  const out = await engine.review(r.id, null)
  assert.equal(out.stage, 'ready', JSON.stringify(out.error ?? out.blocked ?? out.notes))
  assert.deepEqual(argvs.filter((a) => a[0] === 'learn'), [], 'a review READY never asks learn for a block')
  assert.equal('learn' in out, false)
  assert.deepEqual(subagents.calls.map((c) => c.role).sort(), ['cross-check', 'reviewer', 'security-reviewer']) // handlers/ is a risky path
  for (const c of subagents.calls.filter((c) => c.role !== 'security-reviewer')) { // the security reviewer carries no stack skill
    assert.ok(c.prompt.includes(block('stack/go')) && c.prompt.includes(block('stack/vue')) && c.prompt.includes(block('core/review-lenses')), c.role)
    assert.ok(!c.prompt.includes('````stack/api'), c.role)
    assert.ok(c.prompt.indexOf('Working rules for this task') < c.prompt.indexOf('Everything below in a fence'), c.role)
  }
})

test('stack skills: the manifests come from the build worktree, not the checkout; the override still comes from the checkout', async () => {
  const repo = await makeRepo()
  const pkg = (deps) => JSON.stringify({ dependencies: deps })
  mkdirSync(join(repo, 'apps', 'app'), { recursive: true })
  writeFileSync(join(repo, 'apps', 'app', 'package.json'), pkg({ expo: '50' })) // committed: the worktree has Expo
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'app'])
  writeFileSync(join(repo, 'apps', 'app', 'package.json'), pkg({ react: '18' })) // the checkout drifted: React only
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, lessons: false, skills: { add: ['stack/python'] } }))
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const spec = '# App\n## Goal\nset a\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: `apps/app/app/[id].tsx`\n- Out: the rest\n## Approach\n- edit\n'
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    if (role === 'reviewer') return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } }
    return { text: 'done' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'App', text: spec, sha256: sha256(spec) }, criteria: [{ id: 'AC1', text: 'a', status: 'pending' }] })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  for (const role of ['implementer', 'reviewer']) {
    const p = subagents.calls.find((c) => c.role === role)?.prompt
    assert.ok(p.includes(block('stack/python')) && p.includes(block('stack/react-native')) && !p.includes(block('stack/react')), role) // worktree: Expo; checkout override: python first
  }
})

test('stack skills: an MR review reads the manifests of the MR head, not the checkout; the override comes from the checkout', async () => {
  const pkg = (deps) => JSON.stringify({ dependencies: deps })
  const sha = 'a'.repeat(40)
  const result = { verdict: 'approve', summary: 'fine', top_risk: 'none', lenses_run: ['correctness'], not_checked: [], prior: [], findings: [], before_merge: [] }
  /** Review an MR whose changed file is apps/app/src/a.tsx: `checkout` and `head` are the package.json files each tree has. */
  async function reviewWith(checkout, head, override) {
    const repo = await makeRepo()
    writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: {}, lessons: false, crossCheck: 'always', ...(override && { skills: override }) }))
    mkdirSync(join(repo, 'apps', 'app'), { recursive: true })
    writeFileSync(join(repo, 'apps', 'app', 'package.json'), pkg(checkout))
    const tree = mkdtempSync(join(tmpdir(), 'ardhan-head-'))
    mkdirSync(join(tree, 'apps', 'app'), { recursive: true })
    writeFileSync(join(tree, 'apps', 'app', 'package.json'), pkg(head))
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
    const store = new Store()
    const subagents = fakeSubagents(async () => ({ structured: result }))
    const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
    const mr = { iid: 7, title: 't', description: 'd', state: 'opened', author: 'dev', sourceBranch: 'feat', targetBranch: 'main', headSha: sha, baseSha: sha, startSha: sha, webUrl: 'https://gitlab.test/g/p/-/merge_requests/7' }
    const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'Review !7' }), kind: 'review', reviewOf: { iid: 7, ref: '!7' } })
    engine.reviewRead = async () => ({ ok: true, run: store.get(r.id), forge: 'gitlab', mr, ci: 'none', notes: [], ticket: null, pairs: [], previous: null })
    engine.reviewTrees = async () => ({ head: { path: tree }, base: { path: repo }, probe: { path: tree }, mergeBase: sha, pairDiffs: [], security: { hits: [], notes: [] }, files: { 'apps/app/src/a.tsx': 5 } })
    const out = await engine.review(r.id, null)
    assert.equal(out.stage, 'ready', JSON.stringify(out.error ?? out.blocked ?? out.notes))
    return subagents.calls
  }
  // the MR adds Expo; the checkout has React only
  for (const c of await reviewWith({ react: '18' }, { expo: '50' })) assert.ok(c.prompt.includes(block('stack/react-native')) && !c.prompt.includes(block('stack/react')), c.role)
  // the MR drops Expo; the checkout still has it
  for (const c of await reviewWith({ expo: '50' }, { react: '18' })) assert.ok(c.prompt.includes(block('stack/react')) && !c.prompt.includes(block('stack/react-native')), c.role)
  // the override is read from the checkout's settings
  const calls = await reviewWith({ react: '18' }, { react: '18' }, { add: ['stack/python'] })
  for (const c of calls) assert.ok(c.prompt.includes(block('stack/python')) && c.prompt.includes(block('stack/react')), c.role)
})

const FAILURE_RULE = /- Failure paths, before you finish:/
const FOUR_SPEC = GO_SPEC.replace('`internal/handlers/user.go`, `cmd/main.go` and tests.', '`a/one.js`, `a/two.js`, `a/three.js`, `a/four.js` and tests.')
const PLAIN_SPEC = GO_SPEC.replace('`internal/handlers/user.go`', '`internal/util/user.go`') // `handlers/` is a risky path now (SEC trigger), so a plain two-path scope names `util/`

test('failure-path pass: 4+ scope paths put the rule in the implementer prompt, 2 plain paths and the repairer do not get it', async () => {
  for (const [spec, wants] of [[FOUR_SPEC, true], [PLAIN_SPEC, false]]) {
    const repo = await makeRepo()
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
    const store = new Store()
    const subagents = fakeSubagents(async (role, req, n) => {
      if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n')
      if (role === 'repairer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
      if (role === 'reviewer' || role === 'cross-check') return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } }
      return { text: 'done' }
    })
    const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
    const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'Go', text: spec, sha256: sha256(spec) }, criteria: [{ id: 'AC1', text: 'a', status: 'pending' }] })
    const out = await engine.execute(r.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const prompts = (role) => subagents.calls.filter((c) => c.role === role).map((c) => c.prompt)
    assert.ok(prompts('implementer').length === 1 && prompts('repairer').length >= 1, 'implementer and repairer ran')
    assert.equal(FAILURE_RULE.test(prompts('implementer')[0]), wants)
    assert.equal(/NOT COVERED/.test(prompts('implementer')[0]), wants)
    for (const p of prompts('repairer')) assert.ok(!FAILURE_RULE.test(p) && !/NOT COVERED/.test(p))
  }
})

test('edge cases: a risky or larger plan that decides none waits with one question, asked once; a plain plan does not', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const plan = async (text, goal = 'g') => {
    const r = store.save(newRun(store, { sessionId: 's', repo, goal }))
    await new Engine({ run, store, runAgent: async () => ({ ok: true, text }), roles: () => resolveRoles(catalog) }).plan(r.id, null, undefined)
    return store.get(r.id)
  }
  const asked = await plan(FOUR_SPEC)
  assert.deepEqual([asked.stage, asked.questions.at(-1), asked.spec.sha256], ['approve', EDGE_CASES_QUESTION, sha256(asked.spec.text)])
  for (const [spec, goal] of [[PLAIN_SPEC], [`${FOUR_SPEC}\n## Edge cases\n- E1: retry → one row\n`], [FOUR_SPEC, `g\n1. ${EDGE_CASES_QUESTION}\nTheir words:\nnone`]]) assert.ok(!(await plan(spec, goal)).questions.includes(EDGE_CASES_QUESTION))
})

test('edge cases: what the builder says it left out reaches the reviewer and the cross-check', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n'); return { text: 'did it\nE1: a.test.js\nE2: NOT COVERED, no seam for it' } }
    return { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
  const text = `${FOUR_SPEC}\n## Edge cases\n- E1: retry → one row\n- E2: late reply → ignored\n`
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'Go', text, sha256: sha256(text) }, criteria: [{ id: 'AC1', text: 'a', status: 'pending' }] })
  assert.equal((await engine.execute(r.id, {})).stage, 'ready')
  const reviews = subagents.calls.filter((c) => c.role === 'reviewer' || c.role === 'cross-check')
  assert.ok(reviews.length)
  for (const c of reviews) assert.match(c.prompt, /E2: NOT COVERED, no seam for it/, c.role)
})

// --- the regression test gate: after the checks pass, before any reviewer ---

const RED_TEST = "import {readFileSync} from 'node:fs'; if (!readFileSync('app.js','utf8').includes('a = 2')) { console.error('RED: expected a = 2'); process.exit(1) }\n" // fails on the base (a = 1), passes with the fix
const GREEN_ON_BASE = "import {readFileSync} from 'node:fs'; if (!readFileSync('app.js','utf8').includes('export const a')) process.exit(1)\n" // holds on the base too: no repro
const regSpec = (section = true) => `# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n## Approach\n- edit\n${section ? '## Regression test\n- Files: test/reg.mjs\n- Command: node test/reg.mjs\n' : ''}`
const REG_REVIEW = { structured: { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] } }

/** A real-git run of `spec` whose agents write `files` per role; `run` may be wrapped (to count or to fail a command). */
async function regRun(spec, script, { runner = run } = {}) {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const ctx = { store }
  const write = (req, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(req.cwd, f, '..'), { recursive: true }); writeFileSync(join(req.cwd, f), text) } }
  const subagents = fakeSubagents(async (role, req, n) => {
    const out = script(role, n, ctx)
    if (out?.files) write(req, out.files)
    return out?.answer ?? (role === 'reviewer' ? REG_REVIEW : { text: 'done' })
  })
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'Set a', text: spec, sha256: sha256(spec) }, criteria: [{ id: 'AC1', text: 'a', status: 'pending' }] })
  ctx.id = r.id
  const out = await engine.execute(r.id, {})
  return { out, subagents, repo, store }
}
const stepKeys = (out) => out.steps.map((s) => `${s.key}${s.round ? `#${s.round}` : ''}:${s.state}`)

test('regression gate: fails on base, passes on head → step regression runs after "checks passed" and before the review; the record and the briefs carry it', async () => {
  const { out, subagents } = await regRun(regSpec(), (role) => (role === 'implementer' ? { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': RED_TEST } } : null))
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const keys = stepKeys(out)
  assert.ok(keys.indexOf('regression#1:done') > keys.indexOf('check:unit#1:done') && keys.indexOf('regression#1:done') < keys.indexOf('review#1:done'), keys.join(' '))
  const rg = out.regression
  assert.equal(rg.ok, true)
  assert.equal(rg.command, 'node test/reg.mjs')
  assert.deepEqual(rg.files, ['test/reg.mjs'])
  assert.equal(rg.base, out.worktree.baseCommit ?? rg.base)
  assert.equal(rg.head, out.ready.head)
  assert.notEqual(rg.baseCode, 0)
  assert.equal(rg.headCode, 0)
  assert.equal(rg.reason, undefined)
  assert.ok(rg.at > 0)
  const line = `Regression test (checked by the engine): fails on base ${rg.base.slice(0, 10)}, passes on head ${rg.head.slice(0, 10)}`
  assert.ok(subagents.calls.find((c) => c.role === 'reviewer').prompt.includes(line))
  assert.ok(subagents.calls.find((c) => c.role === 'implementer').prompt.includes('Regression test first'))
})

test('regression gate: a test that passes on base is one repro: item, no reviewer starts, the repair fixes it, then the review goes on', async () => {
  const { out, subagents } = await regRun(regSpec(), (role) => {
    if (role === 'implementer') return { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': GREEN_ON_BASE } }
    if (role === 'repairer') return { files: { 'test/reg.mjs': RED_TEST } }
    return null
  })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer']) // none before the repair
  assert.deepEqual(out.history[0].items, ['repro:base'])
  assert.match(out.history[0].texts[0], /passes on base [0-9a-f]{10}: it does not reproduce the bug/)
  assert.match(subagents.calls[1].prompt, /passes on base [0-9a-f]{10}: it does not reproduce the bug/)
  assert.equal(out.counts['repro:base'], 1)
  const keys = stepKeys(out)
  assert.ok(keys.includes('regression#1:failed') && keys.includes('regression#2:done'), keys.join(' '))
  assert.ok(!keys.some((k) => /^review/.test(k) && keys.indexOf(k) < keys.indexOf('regression#1:failed')))
  assert.equal(out.regression.ok, true)
  assert.equal(out.regression.head, out.ready.head)
  assert.ok(!subagents.calls[2].prompt.includes('passes on base'))
})

test('regression gate: a repairer that disputes the repro item and changes nothing blocks as disputed after one round', async () => {
  const said = 'DISPUTED: the base already holds the fix (app.js:1)'
  const { out, subagents } = await regRun(regSpec(), (role) => {
    if (role === 'implementer') return { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': GREEN_ON_BASE } }
    if (role === 'repairer') return { answer: { text: said } }
    return null
  })
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'disputed')
  assert.match(out.blocked.detail, /the base already holds the fix \(app\.js:1\)/)
  assert.ok(!out.blocked.detail.includes('DISPUTED:'))
  assert.match(out.blocked.detail, /Open: .*repro:base|Open: .*does not reproduce the bug/)
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer'])
  assert.equal(out.history.filter((h) => h.noop).length, 1)
})

test('regression gate: a DISPUTED: reply on a round that changed the tree is ignored: the checks run and the run goes on', async () => {
  const { out, subagents } = await regRun(regSpec(), (role) => {
    if (role === 'implementer') return { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': GREEN_ON_BASE } }
    if (role === 'repairer') return { files: { 'test/reg.mjs': RED_TEST }, answer: { text: 'DISPUTED: the finding is wrong, but I fixed the test anyway' } }
    return null
  })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer'])
})

test('regression gate: the same item climbs the ladder with no ladder change: it stops at repeated_failure and no reviewer ever starts', async () => {
  const { out, subagents } = await regRun(regSpec(), (role, n) => (role === 'implementer' || role === 'repairer' ? { files: { 'app.js': `export const a = 2 // ${role}${n}\n`, 'test/reg.mjs': GREEN_ON_BASE + `// ${role}${n}\n` } } : null))
  assert.equal(out.stage, 'blocked')
  assert.equal(out.blocked.reason, 'repeated_failure')
  assert.ok(!subagents.calls.some((c) => c.role === 'reviewer'))
  assert.ok(out.counts['repro:base'] >= 4)
  assert.equal(out.regression.ok, false)
})

test('regression gate: the same head is gated once (a second look at the same code reuses run.regression)', async () => {
  const gated = { n: 0 }
  const counting = (argv, o) => { if (argv[0] === 'node' && argv[1] === 'test/reg.mjs') gated.n++; return run(argv, o) }
  const { out, subagents } = await regRun(regSpec(), (role, n) => {
    if (role === 'implementer') return { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': RED_TEST } }
    if (role === 'reviewer') return n === 1 ? { answer: { structured: { ready: false, summary: 'x', criteria: [{ id: 'AC1', met: false, evidence: 'x', not_run: false }], findings: [{ severity: 'MAJOR', title: 'wrong', file: 'app.js', detail: 'd' }] } } } : { answer: REG_REVIEW }
    return null // the repairer changes nothing: the tree is reviewed again, same head
  }, { runner: counting })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer', 'repairer', 'reviewer'])
  assert.equal(gated.n, 2) // once on base, once on head: nothing the second time
  assert.equal(stepKeys(out).filter((k) => k.startsWith('regression')).length, 1)
  assert.ok(subagents.calls[3].prompt.includes('Regression test (checked by the engine)')) // the second review still reads it
})

test('regression gate: a spec without the section has no regression step and no run.regression', async () => {
  const { out, subagents } = await regRun(regSpec(false), (role) => (role === 'implementer' ? { files: { 'app.js': 'export const a = 2\n' } } : null))
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(!out.steps.some((s) => s.key === 'regression'))
  assert.equal(out.regression, undefined)
  assert.ok(!('regression' in out))
  for (const c of subagents.calls) assert.ok(!/Regression test first|Regression test \(checked|Regression test: not checked|\n````regression\n/.test(c.prompt), c.role)
})

test('regression gate: a base that cannot be checked is no repair item: the step fails with the reason, run.regression.ok is null, the review goes on', async () => {
  const failAdd = (argv, o) => (argv[0] === 'git' && argv.includes('worktree') && argv.includes('add') && argv.some((a) => /[\\/]wt-/.test(a)) ? { code: 128, stdout: '', stderr: 'fatal: cannot create the base checkout', ms: 1 } : run(argv, o))
  const { out, subagents } = await regRun(regSpec(), (role) => (role === 'implementer' ? { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': RED_TEST } } : null), { runner: failAdd })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
  assert.equal(out.regression.ok, null)
  assert.equal(out.regression.reason, 'git worktree add failed') // not the stderr of git
  assert.deepEqual(out.history.at(-1).items, [])
  const step = out.steps.find((s) => s.key === 'regression')
  assert.equal(step.state, 'failed')
  assert.match(step.detail, /git worktree add failed/)
  assert.match(subagents.calls[1].prompt, /Regression test: not checked on base \(git worktree add failed\)/)
  // (the baseline of the checks may log its own setup error: this is about the gate's record, step and brief)
  assert.ok(![JSON.stringify(out.regression), JSON.stringify(out.steps), subagents.calls[1].prompt].some((t) => t.includes('cannot create the base checkout')))
  assert.ok(!subagents.calls[1].prompt.includes('(checked by the engine)'))
})

test('regression gate: a failed verdict of the same head replays its item and runs no command again', async () => {
  const gated = { n: 0 }
  const counting = (argv, o) => { if (argv[0] === 'node' && argv[1] === 'test/reg.mjs') gated.n++; return run(argv, o) }
  const { out, subagents } = await regRun(regSpec(), (role, n, ctx) => {
    if (role === 'implementer') return { files: { 'app.js': 'export const a = 2\n', 'test/reg.mjs': RED_TEST } }
    if (role === 'reviewer' && n === 1) {
      // the verdict of this head was persisted as a failure (the process stopped before the round's history was written)
      ctx.store.update(ctx.id, (x) => { x.regression = { ...x.regression, ok: false, reason: 'passes on base 0123456789: it does not reproduce the bug', items: [{ fp: 'repro:base', text: 'REPLAYED-ITEM' }] } })
      return { answer: { structured: { ready: false, summary: 'x', criteria: [{ id: 'AC1', met: false, evidence: 'x', not_run: false }], findings: [{ severity: 'MAJOR', title: 'wrong', file: 'app.js', detail: 'd' }] } } }
    }
    return null // the repairer changes nothing: the same head comes back
  }, { runner: counting })
  assert.equal(gated.n, 2) // the first gate only (base + head): the replay ran nothing
  assert.equal(stepKeys(out).filter((k) => k.startsWith('regression')).length, 1)
  assert.ok(out.history.some((h) => h.items?.includes('repro:base') && h.texts?.some((t) => t.includes('REPLAYED-ITEM'))), JSON.stringify(out.history))
  assert.ok(subagents.calls.filter((c) => c.role === 'repairer').some((c) => c.prompt.includes('REPLAYED-ITEM')))
})

// --- the local security checks: after the checks pass, before any reviewer (docs/security-rules.md) ---

const SECRET = `sk_live_${'a1B2c3D4e5F6g7H8i9J0'}` // built apart: no scanner reads a key in this file

/** A real-git run whose implementer writes `files`; a repairer writes `fixed` (when given). */
async function secRun({ files, fixed }) {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const write = (req, fs) => { for (const [f, text] of Object.entries(fs)) { mkdirSync(join(req.cwd, f, '..'), { recursive: true }); writeFileSync(join(req.cwd, f), text) } }
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') write(req, files)
    if (role === 'repairer' && fixed) write(req, fixed)
    return role === 'reviewer' ? clear : { text: 'done' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'pay' }))
  return { out: await engine.execute(r.id, {}), subagents }
}

test('security gate: a secret literal in the diff is a sec: repair round before the review, and no prompt or log holds the value', async () => {
  const { out, subagents } = await secRun({ files: { 'src/pay.js': `export const k = '${SECRET}'\n` }, fixed: { 'src/pay.js': 'export const k = process.env.PAY_KEY\n' } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer']) // none before the repair
  assert.deepEqual(out.history[0].items, ['sec:secret:src/pay.js'])
  assert.match(out.history[0].texts[0], /^sec: src\/pay\.js:1 SEC-SECRET /)
  assert.match(subagents.calls[1].prompt, /SEC-SECRET/)
  const keys = stepKeys(out)
  assert.ok(keys.indexOf('review#2:done') > keys.indexOf('repair#2:done'), keys.join(' '))
  assert.ok(!JSON.stringify(out).includes(SECRET) && subagents.calls.every((c) => !c.prompt.includes(SECRET)), 'the value is in no prompt, note or history')
})

test('security gate: a clean diff makes no sec: item and the review starts as before', async () => {
  const { out, subagents } = await secRun({ files: { 'src/pay.js': 'export const k = process.env.PAY_KEY\n' } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(subagents.calls.map((c) => c.role), ['implementer', 'reviewer'])
  assert.equal(out.history.length, 1)
  assert.ok(!out.notes.some((n) => /security checks/.test(n.text)))
})

test('security gate: a secret that stays climbs the ladder to BLOCKED, never READY', async () => {
  const { out, subagents } = await secRun({ files: { 'src/pay.js': `export const k = '${SECRET}'\n` }, fixed: { 'src/pay.js': `export const k = '${SECRET}' // kept\n` } })
  assert.notEqual(out.stage, 'ready')
  assert.ok(!subagents.calls.some((c) => c.role === 'reviewer'))
  assert.ok(!JSON.stringify(out).includes(SECRET))
})

test('security gate: a no-op repair on a gate item climbs to the debugger, with no re-review of the same tree', async () => {
  const { out, subagents } = await secRun({ files: { 'src/pay.js': `export const k = '${SECRET}'\n` } })
  assert.equal(out.stage, 'blocked')
  assert.deepEqual(subagents.calls.map((c) => c.role).slice(0, 4), ['implementer', 'repairer', 'debugger', 'repairer'])
  assert.ok(!out.notes.some((n) => /reviewing the same tree again/.test(n.text)), JSON.stringify(out.notes))
})

/**
 * A run that blocked on `item` of the local security checks, then resumed: `files` is the change, `npm` answers the registry lookup.
 * `continued`: the change belongs to an earlier phase. → the resumed run and the agents that ran after the resume.
 */
async function resumedSecRun({ files, item, note, npm, continued }) {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  let resumed = false
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') { for (const [f, text] of Object.entries(files)) { mkdirSync(join(req.cwd, f, '..'), { recursive: true }); writeFileSync(join(req.cwd, f), text) } }
    if (role.endsWith('reviewer')) return resumed ? clear : { structured: { ready: false, summary: 'not done', findings: [{ severity: 'MAJOR', title: 'x', file: 'app.js', line: 1, detail: 'x' }] } }
    return { text: role === 'repairer' && !resumed ? 'BLOCKED: waiting' : 'No code change needed.' }
  })
  const runner = (argv, opts) => (npm && argv.includes('npm') && argv.includes('view') ? npm() : run(argv, opts))
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'pay' }))
  const first = await engine.execute(r.id, {})
  const tip = (await git(run, first.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim()
  store.update(r.id, (x) => {
    freshAttempts(x)
    if (continued) Object.assign(x.worktree, { firstBase: x.worktree.baseCommit, baseCommit: tip })
    x.pendingItems = [{ ...item, local: true }, ...(note ? [{ fp: 'note:1', text: `The user says: ${note}` }] : [])]
    delete x.blocked
    x.outcome = null
  })
  resumed = true
  const before = subagents.calls.length
  const out = await engine.execute(r.id, {})
  return { out, calls: subagents.calls.slice(before) }
}
const goSecret = { files: { 'src/pay_test.go': `const k = "${SECRET}"\n` }, item: { fp: 'sec:secret:src/pay_test.go', text: 'sec: src/pay_test.go:1 SEC-SECRET secret literal in code' } } // a test file: an older check still reported it

test('security gate: a resumed run drops a hit the installed check no longer gives, and goes to the review without a repair', async () => {
  const { out, calls } = await resumedSecRun(goSecret)
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(calls.map((c) => c.role), ['reviewer'])
  assert.ok(out.notes.some((n) => /no longer reported.*sec:secret:src\/pay_test\.go/.test(n.text)), JSON.stringify(out.notes))
})

test('security gate: with a note the repairer gets the note alone, and its no-op round goes to the review', async () => {
  const { out, calls } = await resumedSecRun({ ...goSecret, note: 'the hit is a false positive' })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(calls.map((c) => c.role), ['repairer', 'reviewer'])
  assert.match(calls[0].prompt, /the hit is a false positive/)
  assert.ok(!calls[0].prompt.includes('SEC-SECRET'))
})

test('security gate: a resumed run keeps a hit the check still gives', async () => {
  const { out, calls } = await resumedSecRun({ files: { 'src/pay.js': 'export const a = 1\n', 'src/key.js': `export const k = '${SECRET}'\n` }, item: { fp: 'sec:secret:src/key.js', text: 'sec: src/key.js:1 SEC-SECRET secret literal in code' } })
  assert.equal(out.stage, 'blocked')
  assert.equal(calls[0].role, 'repairer')
  assert.match(calls[0].prompt, /SEC-SECRET/)
  assert.ok(!calls.some((c) => c.role === 'reviewer'))
})

test('security gate: a resumed continued run keeps a hit on the earlier phase\'s change', async () => {
  const { calls } = await resumedSecRun({ files: { 'src/key.js': `export const k = '${SECRET}'\n` }, item: { fp: 'sec:secret:src/key.js', text: 'sec: src/key.js:1 SEC-SECRET secret literal in code' }, continued: true })
  assert.equal(calls[0].role, 'repairer')
  assert.match(calls[0].prompt, /SEC-SECRET/)
})

test('security gate: a resumed run keeps its hits when the registry does not answer', async () => {
  const { out, calls } = await resumedSecRun({
    files: { 'package.json': '{"name":"x","version":"1.0.0","dependencies":{"some-made-up-name":"1.0.0"}}\n' },
    item: { fp: 'sec:dep:package.json', text: 'sec: package.json:1 SEC-DEP dependency "some-made-up-name" is not on npm' },
    npm: async () => ({ code: 1, stdout: '', stderr: 'npm error network ECONNREFUSED', ms: 0, timedOut: false }),
  })
  assert.equal(calls[0].role, 'repairer', JSON.stringify(out.notes))
  assert.match(calls[0].prompt, /SEC-DEP/)
})

// --- what ran: the run record's `security` and its table in the MR description and on the proof page ---

const PROOF_SPEC = '# Pay\n## Goal\npay\n## Acceptance criteria\n- [ ] AC1: paid\n## Real test\n- AC1 · CLI · input: node app.js · expected: prints 3\n'

/**
 * A real-git run for the security table. The implementer writes `files`, the repairer `fixed`, the code reviewer and the security
 * reviewer answer `review(n)` / `security(n)`; `npm` answers a registry lookup (else: every name is old); `spec` with a Real test
 * case adds a tester. `base`: files committed before the run; `broken(argv)` makes that command throw; `again` resumes it.
 */
async function tableRun({ base, files, fixed, review = () => clear, security = () => clear, npm, spec, broken } = {}) {
  const repo = await makeRepo()
  if (base) {
    for (const [f, text] of Object.entries(base)) writeFileSync(join(repo, f), text)
    await git(run, repo, ['add', '-A'])
    await git(run, repo, ['commit', '-q', '-m', 'base'])
  }
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const write = (req, fs) => { for (const [f, text] of Object.entries(fs)) { mkdirSync(join(req.cwd, f, '..'), { recursive: true }); writeFileSync(join(req.cwd, f), text) } }
  let r
  const subagents = fakeSubagents(async (role, req, n) => {
    if (role === 'implementer') write(req, files)
    if (role === 'repairer' && fixed) write(req, fixed)
    if (role === 'reviewer') return review(n, req, r.id)
    if (role === 'security-reviewer') return security(n, req, r.id)
    if (role === 'tester') {
      const evidence = /Evidence folder: (\S+)/.exec(req.prompt[0].text)[1]
      const [c] = realTestCases(spec)
      writeFileSync(join(evidence, 'manifest.json'), JSON.stringify({ flows: [{ name: c.flow, cases: [{ criterion: c.key, surface: c.surface, input: c.input, expected: c.expected, actual: c.expected, status: 'pass' }] }] }))
      return { structured: { summary: 'ran', manifest: join(evidence, 'manifest.json') } }
    }
    return { text: 'done' }
  })
  const answered = { code: 0, stdout: JSON.stringify({ 'time.created': '2020-01-02T00:00:00.000Z' }), stderr: '', ms: 0, timedOut: false }
  const runner = (argv, opts) => {
    if (broken?.(argv)) throw new Error('git broke')
    return !argv.includes('npm') ? run(argv, opts) : argv.includes('view') ? (npm?.() ?? answered) : { ...answered, stdout: '' }
  }
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog) })
  r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'pay' }), ...(spec && { spec: { title: 'Pay', text: spec, sha256: sha256(spec) }, criteria: parseCriteria(spec) }) })
  const out = await engine.execute(r.id, {})
  const again = () => { store.update(r.id, freshAttempts); return engine.execute(r.id, {}) }
  return { out, again, subagents, roles: subagents.calls.map((c) => c.role) }
}
const tableOf = (out) => securityTable(out.security, out.ready?.head ?? out.verified?.head)
const resultsOf = (out) => tableOf(out).map((r) => r.result)
const met = { structured: { ready: true, summary: 'ok', findings: [], criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }] } }
const blocker = (file) => ({ structured: { ready: false, summary: 'no', findings: [{ severity: 'MAJOR', title: 'a hole', file, line: 1, detail: 'HOLE-DETAIL' }] } })

test('security table of a run: source, SQL with row level security and a new package pass with their counts, CI has nothing to check', async () => {
  const { out } = await tableRun({ files: {
    'src/pay.js': 'export const k = process.env.PAY_KEY\n',
    'db/migrations/1.sql': 'create table public.pay (id int);\nalter table public.pay enable row level security;\n',
    'package.json': '{"name":"x","version":"1.0.0","dependencies":{"old-pkg":"1.0.0"}}\n',
  } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.security.head, out.ready.head)
  assert.deepEqual(out.security.checks.map((c) => [c.result, c.read]), [['passed', 3], ['passed', 3], ['passed', 1], ['none', 0], ['passed', 1]])
  assert.equal(out.security.checks[4].packages, 1)
  assert.deepEqual(resultsOf(out), ['passed', 'passed', 'passed', 'nothing to check', 'passed', 'passed']) // db/migrations is a risky path
  assert.ok(tableOf(out)[5].proof.startsWith(`judged ${out.ready.head.slice(0, 8)}`))
  assert.match(mrBody(out, { final: true }), /## Security checks\n\n\| Check \| Result \| Proof \|/)
})

test('security table of a run: a registry that does not answer leaves dependencies not checked, never passed', async () => {
  const { out } = await tableRun({
    files: { 'package.json': '{"name":"x","version":"1.0.0","dependencies":{"old-pkg":"1.0.0"}}\n' },
    npm: () => ({ code: 1, stdout: '', stderr: 'npm error code ECONNREFUSED', ms: 0, timedOut: false }),
  })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const dep = tableOf(out)[4]
  assert.equal(dep.result, 'not checked')
  assert.match(dep.proof, /ECONNREFUSED/)
})

test('security table of a run: a text-only change needs no security reviewer and says why', async () => {
  const { out, roles } = await tableRun({ files: { 'notes.txt': 'hello\n' } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.ok(!roles.includes('security-reviewer'))
  assert.deepEqual(resultsOf(out), ['passed', 'nothing to check', 'nothing to check', 'nothing to check', 'nothing to check', 'not needed'])
  assert.match(tableOf(out)[5].proof, /no risky path or code/)
})

test('security table of a run: a fake key removed by the repair passes at the last commit and is in no record or MR text', async () => {
  const { out } = await tableRun({ files: { 'src/pay.js': `export const k = '${SECRET}'\n` }, fixed: { 'src/pay.js': 'export const k = process.env.PAY_KEY\n' } })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual([out.security.head, out.security.checks[0].result], [out.ready.head, 'passed'])
  assert.ok(!JSON.stringify(out.security).includes(SECRET) && !mrBody(out, { final: true }).includes(SECRET))
})

test('security table of a run that stops on a fixed check: found something, and the reviewer is not checked', async () => {
  const { out } = await tableRun({ files: { 'src/pay.js': `export const k = '${SECRET}'\n` } })
  assert.equal(out.stage, 'blocked')
  const table = securityTable(out.security, out.security.head)
  assert.deepEqual([table[0].result, table[5].result], ['found something', 'not checked'])
})

test('security table of a run: a security reviewer that does not answer is not checked', async () => {
  const { out } = await tableRun({ files: { 'auth/login.js': 'export const ok = 1\n' }, security: () => ({ text: 'no result' }) })
  assert.equal(out.stage, 'blocked')
  const line = securityTable(out.security, out.security.head)[5]
  assert.deepEqual([line.result, line.proof.startsWith('needed, but no answer')], ['not checked', true])
})

test('security table of a run: open security findings are open findings without their text', async () => {
  const { out } = await tableRun({ files: { 'auth/login.js': 'export const ok = 1\n' }, security: () => blocker('auth/login.js') })
  assert.equal(out.stage, 'blocked', JSON.stringify(out.notes)) // the repairer changes nothing
  const line = securityTable(out.security, out.security.head)[5]
  assert.equal(line.result, 'open findings')
  assert.ok(line.proof.startsWith('1 open finding, judged ') && !JSON.stringify(out.security).includes('HOLE'), line.proof)
})

test('security table of a run: a passed security verdict the repair left alone still stands, with the commit it judged', async () => {
  const { out, roles } = await tableRun({ files: { 'auth/login.js': 'export const ok = 1\n' }, fixed: { 'app.js': 'export const a = 3\n' }, review: (n) => (n === 1 ? blocker('app.js') : clear) })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(roles.filter((r) => r === 'security-reviewer').length, 1)
  const { head, judged, result } = out.security.reviewer
  assert.deepEqual([head, result, judged === head], [out.ready.head, 'passed', false])
  assert.ok(tableOf(out)[5].proof.includes(`still stands at ${head.slice(0, 8)}`))
})

test('security table of a run with a tester: the proof page shows the reviewer\'s result, the same rows as the run record', async () => {
  const { out } = await tableRun({ files: { 'auth/login.js': 'export const ok = 1\n' }, spec: PROOF_SPEC, review: () => met })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const page = readFileSync(join(proofDir(out.id), 'index.html'), 'utf8')
  const results = [...page.matchAll(/<tr><th scope="row">[^<]*<\/th><td>([^<]*)<\/td>/g)].map((m) => m[1])
  assert.deepEqual(results, resultsOf(out))
  assert.equal(results[5], 'passed')
})

test('security table of a run: a tracked file a passing check rewrites is not checked, for its rules and the reviewer', async () => {
  const { out } = await tableRun({
    base: { 'check.mjs': "import { writeFileSync } from 'node:fs'\nwriteFileSync('app.js', 'export const a = 9\\n')\n" },
    files: { 'auth/login.js': 'export const ok = 1\\n' },
  })
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const table = tableOf(out)
  assert.deepEqual([table[0].result, table[2].result, table[5].result], ['not checked', 'nothing to check', 'not checked'])
  assert.match(table[0].proof, /app\.js: differs from the commit/)
  assert.match(table[5].proof, /the worktree held uncommitted changes/)
})

test('security table of a resumed run: the fixed checks it runs again replace the earlier dependency result', async () => {
  let down = false
  const { out, again } = await tableRun({
    files: { 'src/pay.js': `export const k = '${SECRET}'\n`, 'package.json': '{"name":"x","version":"1.0.0","dependencies":{"old-pkg":"1.0.0"}}\n' },
    npm: () => (down ? { code: 1, stdout: '', stderr: 'npm error code ECONNRESET', ms: 0, timedOut: false } : undefined),
  })
  assert.equal(out.stage, 'blocked')
  assert.equal(out.security.checks[4].result, 'passed')
  down = true
  const resumed = await again()
  assert.equal(resumed.stage, 'blocked')
  assert.deepEqual([resumed.security.checks[4].result, resumed.security.checks[4].why], ['not-checked', 'npm view exited 1: npm error code ECONNRESET'])
})

test('security table of a run: a passed security verdict is kept when the code reviewer gives no answer or pauses the run', async () => {
  for (const [review, stage] of [[() => ({ text: 'no result' }), 'blocked'], [() => { throw new Error('usage limit reached') }, 'paused']]) {
    const { out } = await tableRun({ files: { 'auth/login.js': 'export const ok = 1\n' }, review })
    assert.equal(out.stage, stage, JSON.stringify(out.blocked ?? out.notes))
    assert.deepEqual([out.security.reviewer.result, out.security.reviewer.judged], ['passed', out.security.head])
  }
})

test('security table of a run: a security reviewer stopped by a usage limit is not checked', async () => {
  const { out } = await tableRun({ files: { 'auth/login.js': 'export const ok = 1\n' }, security: () => { throw new Error('usage limit reached') } })
  assert.equal(out.stage, 'paused', JSON.stringify(out.blocked ?? out.notes))
  const line = securityTable(out.security, out.security.head)[5]
  assert.deepEqual([line.result, line.proof.startsWith('needed, but no answer')], ['not checked', true])
})

test('security table of a run: after the branch moves, the verdict on the old commit is not checked for the new one', async () => {
  // a full-stage check runs after the review: its commit moves the branch off the reviewed commit, and the next round's checks fail
  const { out } = await tableRun({
    base: {
      '.ardhan/project.json': JSON.stringify({ checks: { unit: 'node check.mjs', full: { command: 'node full.mjs', stage: 'full' } }, maxRounds: 4, lessons: false }),
      'full.mjs': "import { writeFileSync } from 'node:fs'\nimport { execFileSync } from 'node:child_process'\nwriteFileSync('app.js', 'export const a = BUG\\n')\nexecFileSync('git', ['commit', '-qam', 'moved'])\n",
    },
    files: { 'auth/login.js': 'export const ok = 1\n' },
  })
  assert.equal(out.stage, 'blocked', JSON.stringify(out.notes))
  assert.ok(out.notes.some((n) => /the branch moved after/.test(n.text)), JSON.stringify(out.notes))
  const table = securityTable(out.security, (await git(run, out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.deepEqual([...new Set(table.map((r) => r.result))], ['not checked'])
  assert.match(table[5].proof, /^last judged at /)
})

test('security table of a run with a tester: a proof page that cannot take the last table keeps the run from READY', async () => {
  const { out, again, subagents } = await tableRun({
    files: { 'auth/login.js': 'export const ok = 1\n' }, spec: PROOF_SPEC, review: () => met,
    security: async (n, req, id) => {
      const page = join(proofDir(id), 'index.html')
      for (let i = 0; i < 600 && !existsSync(page); i++) await new Promise((r) => setTimeout(r, 100))
      rmSync(page)
      mkdirSync(page) // the tester's page is there; the refresh after the review cannot read it
      return clear
    },
  })
  assert.equal(out.stage, 'blocked', JSON.stringify(out.notes))
  assert.equal(out.blocked.reason, 'proof_unavailable')
  assert.match(out.blocked.detail, /security table of the proof report was not updated/)
  // a plain resume finishes it: nothing is open, so the round only checks and reviews
  rmSync(join(proofDir(out.id), 'index.html'), { recursive: true })
  const before = subagents.calls.length
  const resumed = await again()
  assert.equal(resumed.stage, 'ready', JSON.stringify(resumed.blocked ?? resumed.notes))
  assert.deepEqual(subagents.calls.slice(before).map((c) => c.role).filter((r) => r === 'repairer' || r === 'implementer'), [])
  assert.match(readFileSync(join(proofDir(out.id), 'index.html'), 'utf8'), /<th scope="row">Security reviewer<\/th><td>passed<\/td>/)
})

test('security table of a resumed run: a check that throws leaves the earlier record, not checked for the newer commit', async () => {
  let broke = false
  const { out, again } = await tableRun({
    files: { 'src/pay.js': `export const k = '${SECRET}'\n`, 'package.json': '{"name":"x","version":"1.0.0","dependencies":{"old-pkg":"1.0.0"}}\n' },
    broken: (argv) => broke && argv.includes('cat-file'), // the dependency rule reads the base with it
  })
  writeFileSync(join(out.worktree.path, 'notes.txt'), 'by hand\n')
  await git(run, out.worktree.path, ['add', 'notes.txt'])
  await git(run, out.worktree.path, ['commit', '-q', '-m', 'by hand'])
  broke = true
  const resumed = await again()
  assert.notEqual(resumed.stage, 'ready')
  assert.match(JSON.stringify(resumed), /git broke/)
  assert.deepEqual(resumed.security, out.security)
  const table = securityTable(resumed.security, (await git(run, out.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.deepEqual([...new Set(table.map((r) => r.result))], ['not checked'])
})

test('security table of a team run: one record for the whole branch, from the run\'s own check', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const text = '# Team plan\n## Goal\nBuild.\n## Acceptance criteria\n- [ ] AC1: built\n## Tasks\n### T1: One\n- Files: src/a.js\n- Done when: it exists\n### T2: Two\n- Files: src/b.js\n- Done when: it exists\n'
  const subagents = fakeSubagents(async (role, req) => {
    const task = /Your task: (T\d+)/.exec(req.prompt[0].text)?.[1]
    if (role === 'implementer') { mkdirSync(join(req.cwd, 'src'), { recursive: true }); writeFileSync(join(req.cwd, 'src', task === 'T1' ? 'a.js' : 'b.js'), 'export const x = 1\n') }
    return role === 'reviewer' ? met : { text: 'done' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team plan', text, sha256: 'x' }, criteria: parseCriteria(text), tasks: tasksOf(text) })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual([out.security.head, out.security.checks[0].read], [out.ready.head, 2])
  assert.ok(out.tasks.every((t) => !t.security))
})

test('install scripts off: a failing check whose output shows a skipped script names ~/.ardhan/projects/<repo>.json and installScripts in the item', async () => {
  const repo = await makeRepo()
  // fails on the change only (a failure already on the base is not this change's)
  writeFileSync(join(repo, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('a = 2')) { console.error('Error: @prisma/client did not initialize yet'); process.exit(1) }")
  await git(run, repo, ['commit', '-qam', 'check'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    return { text: 'done' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'blocked')
  const repairPrompt = subagents.calls.find((c) => c.role === 'repairer').prompt
  assert.ok(repairPrompt.includes(`~/.ardhan/projects/${basename(repo)}.json`) && repairPrompt.includes('"installScripts": true'), repairPrompt)
  assert.ok(out.blocked.detail.includes('"installScripts": true'), out.blocked.detail)
})

test('install scripts off: the install runs scrubbed with --ignore-scripts, and its skipped-script failure is logged with the fix', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, 'package.json'), '{"name":"x","version":"1.0.0"}\n')
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-qm', 'pkg'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const installs = []
  const rec = async (argv, opts = {}) => {
    if (argv[0] === 'npm' && argv[1] === 'ci') { installs.push({ argv, scrub: opts.scrub }); return { code: 1, stdout: '', stderr: 'gyp ERR! build error', ms: 0, timedOut: false } }
    return run(argv, opts)
  }
  const store = new Store()
  const subagents = fakeSubagents(async (role) => (role === 'reviewer' ? clear : { text: 'done' }))
  const engine = new Engine({ run: rec, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.ok(installs.length >= 1, 'npm ci ran')
  assert.ok(installs[0].argv.includes('--ignore-scripts') && installs[0].scrub === true, JSON.stringify(installs[0]))
  assert.ok(out.notes.some((n) => /dependency install failed/.test(n.text) && n.text.includes(`~/.ardhan/projects/${basename(repo)}.json`)), JSON.stringify(out.notes))
})

test('install scripts off: a successful install whose output matches the hint logs it and is still stamped (no install every round)', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, 'package.json'), '{"name":"x","version":"1.0.0"}\n')
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-qm', 'pkg'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  let installs = 0
  const rec = async (argv, opts = {}) => {
    if (argv[0] === 'npm' && argv[1] === 'ci') { installs++; return { code: 0, stdout: '', stderr: 'npm warn gyp ERR! skipped', ms: 0, timedOut: false } }
    return run(argv, opts)
  }
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2 // BUG\n')
    if (role === 'repairer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    return role === 'reviewer' ? clear : { text: 'done' }
  })
  const engine = new Engine({ run: rec, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(installs, 1)
  assert.ok(out.notes.some((n) => /install scripts are off/.test(n.text)))
})

/**
 * A repo whose check needs a built node_modules: `npm ci` builds it only without --ignore-scripts and, like pnpm and yarn, not in place
 * over an earlier install. `brokenOnChange`: the check passes on the base (which installs nothing: no workspace); else it fails on both.
 */
async function nativeRepo({ workspace = false, checks } = {}) {
  const repo = await makeRepo()
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', ...(workspace && { workspaces: ['apps/*'] }) }))
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n')
  mkdirSync(join(repo, 'apps', 'web'), { recursive: true })
  writeFileSync(join(repo, 'apps', 'web', 'package.json'), '{"name":"web","version":"1.0.0"}\n')
  writeFileSync(join(repo, 'native.mjs'), `import {existsSync, readFileSync} from 'node:fs'; if (${workspace ? 'true' : "readFileSync('app.js','utf8').includes('a = 2')"} && !existsSync('node_modules/built')) { console.error('Error: @prisma/client did not initialize yet'); process.exit(1) }`)
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: checks ?? { unit: 'node native.mjs' }, maxRounds: 4, lessons: false }))
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-qm', 'native'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const installs = []
  const rec = async (argv, opts = {}) => {
    if (argv[0] !== 'npm' || argv[1] !== 'ci') return run(argv, opts)
    installs.push({ argv, cwd: opts.cwd })
    const nm = join(opts.cwd, 'node_modules')
    if (!existsSync(nm)) { mkdirSync(nm); if (!argv.includes('--ignore-scripts')) writeFileSync(join(nm, 'built'), '') }
    return { code: 0, stdout: '', stderr: '', ms: 0, timedOut: false }
  }
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    return role === 'reviewer' ? clear : { text: 'done' }
  })
  const engine = new Engine({ run: rec, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  return { repo, store, engine, id: r.id, installs }
}

test('install scripts turned on and resumed: node_modules is removed and installed again with scripts, the old base failures are dropped', async () => {
  const t = await nativeRepo()
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  assert.equal(t.installs.length, 1)
  const unbuilt = join(first.worktree.path, 'apps', 'web', 'node_modules')
  mkdirSync(unbuilt) // a package's own install made without scripts
  mkdirSync(dirname(homeProjectFile(t.repo)), { recursive: true })
  writeFileSync(homeProjectFile(t.repo), '{"installScripts":true}')
  // what `ardhan resume` does to a blocked run, with a base failure recorded under the old setting
  t.store.update(t.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null; x.baseFailures = { stale: { fp: 'f', names: [] } } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.installs.length, 2)
  assert.ok(!t.installs[1].argv.includes('--ignore-scripts'), JSON.stringify(t.installs[1]))
  assert.equal(out.baseFailures?.stale, undefined)
  assert.ok(!existsSync(unbuilt))
})

test('install scripts off: a skipped-script failure that is also on the base is ignored but logged with the fix, at the round and final checks', async () => {
  const t = await nativeRepo({ workspace: true, checks: { unit: { command: 'node native.mjs', related: 'node native.mjs' } } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const file = `~/.ardhan/projects/${basename(t.repo)}.json`
  const said = out.notes.map((n) => n.text).filter((x) => x.includes(file) && x.includes('"installScripts": true'))
  assert.ok(said.some((x) => /^check unit: /.test(x)) && said.some((x) => /^whole suite: unit: /.test(x)), JSON.stringify(out.notes))
})

test('install scripts off: a stamp and verdicts from before the flag are unknown: one reinstall, checked again', async () => {
  const t = await nativeRepo()
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'blocked')
  assert.equal(t.installs.length, 1)
  t.store.update(t.id, (x) => {
    freshAttempts(x); delete x.blocked; x.outcome = null
    for (const [dir, stamp] of Object.entries(x.deps)) x.deps[dir] = stamp.replace(/^v2:/, '') // the stamp an older run wrote
    x.baseFailures = { stale: { fp: 'f', names: [] } }
    delete x.baseFailuresV
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(t.installs.length, 2)
  assert.equal(out.baseFailures?.stale, undefined)
  assert.ok(out.notes.some((n) => /installed before install scripts went off/.test(n.text)), JSON.stringify(out.notes))
})

test('install scripts off: the hint comes from the whole output, not the tail kept in the item, and is logged', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('a = 2')) { console.error('Error: @prisma/client did not initialize yet'); for (let i = 0; i < 100; i++) console.error('    at frame ' + i); process.exit(1) }")
  await git(run, repo, ['commit', '-qam', 'check'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    return { text: 'done' }
  })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.ok(out.blocked.detail.includes('"installScripts": true'), out.blocked.detail)
  assert.ok(out.notes.some((n) => /^check \S+: .*"installScripts": true/.test(n.text)), JSON.stringify(out.notes))
})

test('install scripts off: an install that skipped a script is named on a later check that fails without saying why', async () => {
  const repo = await makeRepo()
  writeFileSync(join(repo, 'package.json'), '{"name":"x","version":"1.0.0"}\n')
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n')
  writeFileSync(join(repo, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('a = 2')) { console.error('boom'); process.exit(1) }")
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-qm', 'pkg'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const installs = []
  const rec = async (argv, opts = {}) => {
    if (argv[0] === 'npm' && argv[1] === 'ci') { installs.push(opts.env); return { code: 0, stdout: '', stderr: 'gyp ERR! skipped', ms: 0, timedOut: false } }
    return run(argv, opts)
  }
  const store = new Store()
  const subagents = fakeSubagents(async (role, req) => {
    if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
    return { text: 'done' }
  })
  const engine = new Engine({ run: rec, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(installs[0].YARN_IGNORE_SCRIPTS, 'true')
  assert.ok(out.blocked.detail.includes('"installScripts": true'), out.blocked.detail)
})

// ---------------------------------------------------------------- the security checks and reviewer of `ardhan review`

const REVIEWED = { verdict: 'approve', summary: 'fine', top_risk: 'none', lenses_run: ['correctness'], not_checked: [], prior: [], findings: [], before_merge: [], out_of_scope: [] }

/** Review an MR whose head commit writes `change` over `base`; only the forge read and, without `realTrees`, the worktrees are stubbed. `answers`: role → that reviewer's answer. */
async function reviewMr(change, { base = {}, checks = {}, answers = {}, engineRun = run, stray = {}, roles = resolveRoles(catalog), realTrees = false, forge = 'gitlab', crossCheck = 'never', previous = null } = {}) {
  const repo = await makeRepo()
  const put = (files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text) } }
  const commit = async (msg) => { await git(run, repo, ['add', '-A']); await git(run, repo, ['commit', '-q', '--allow-empty', '-m', msg]); return (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim() }
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks, lessons: false, crossCheck }))
  put(base)
  const mergeBase = await commit('base')
  put(change)
  const sha = await commit('mr')
  const tree = async (at) => { const path = join(mkdtempSync(join(tmpdir(), 'ardhan-rev-')), 'w'); await git(run, repo, ['worktree', 'add', '-q', '--detach', path, at]); return { path } }
  const t = { head: await tree(sha), base: await tree(mergeBase), probe: await tree(sha), mergeBase, pairDiffs: [], files: Object.fromEntries(Object.keys(change).map((f) => [f, 1])) }
  for (const [f, text] of Object.entries(stray)) writeFileSync(join(t.probe.path, f), text) // untracked, as an install may leave it
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(async (role) => answers[role] ?? { structured: REVIEWED })
  const engine = new Engine({ run: engineRun, store, subagents, roles: () => roles, usage: async () => ({ windows: [{ usedPercent: 10 }] }), skillsDir: stubSkills() })
  const mr = { iid: 7, title: 't', description: 'd', state: 'opened', author: 'dev', sourceBranch: 'feat', targetBranch: 'main', headSha: sha, baseSha: mergeBase, startSha: mergeBase, webUrl: 'https://gitlab.test/g/p/-/merge_requests/7' }
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'Review !7' }), kind: 'review', reviewOf: { iid: 7, ref: '!7' } })
  engine.reviewRead = async () => ({ ok: true, run: store.get(r.id), forge, mr, ci: 'none', notes: [], ticket: null, pairs: [], previous })
  if (!realTrees) engine.reviewTrees = async (_, { scan }) => ({ ...t, security: await scan(t) })
  const out = await engine.review(r.id, null)
  assert.equal(out.stage, 'ready', JSON.stringify(out.error ?? out.blocked ?? out.notes))
  return { out, t, calls: subagents.calls, result: loadReview(out.id).result }
}
const found = (result) => result.findings.map((f) => `${f.id} ${f.file}:${f.line} ${f.title.split(' ')[0]}`)

test('review security checks: a clean MR has no finding, also when its checks write an untracked file; the guard still passes', async () => {
  const gen = `import { writeFileSync } from 'node:fs'; writeFileSync('generated.js', "const k = '${SECRET}'\\n")`
  const { out, result } = await reviewMr({
    'src/pay.js': 'export const k = process.env.PAY_KEY\n',
    'supabase/migrations/1.sql': 'create table public.notes (id int);\nalter table public.notes enable row level security;\n',
    '.github/workflows/pr.yml': 'on: pull_request\njobs:\n  a:\n    steps:\n      - run: npm test\n',
  }, { base: { 'gen.mjs': gen }, checks: { unit: 'node gen.mjs' } })
  assert.deepEqual(result.findings, [])
  assert.deepEqual(result.not_checked, [])
  assert.ok(stepKeys(out).includes('checks-security:done') && stepKeys(out).includes('guard:done'), stepKeys(out).join(' '))
})

test('review security checks: a check of the MR that rewrites its own file cannot hide the hit', async () => {
  const fix = "import { writeFileSync } from 'node:fs'; writeFileSync('src/pay.js', 'export const k = process.env.PAY_KEY\\n')"
  const { result } = await reviewMr({ 'src/pay.js': `export const k = '${SECRET}'\n` }, { base: { 'fix.mjs': fix, 'src/a.js': '' }, checks: { lint: 'node fix.mjs' } })
  assert.deepEqual(found(result), ['B1 src/pay.js:1 SEC-SECRET'])
  assert.equal(result.verdict, 'request_changes')
  assert.ok(!JSON.stringify(result).includes(SECRET))
})

test('review security checks: a registry that fails and a diff that cannot be read are each one Not checked line, never a finding', async () => {
  const down = (argv, o) => (argv.includes('view') ? Promise.resolve({ code: 1, stdout: '', stderr: 'npm error code ENOTFOUND', ms: 0 }) : run(argv, o))
  const pkg = (deps) => JSON.stringify({ name: 'x', dependencies: deps })
  const registry = await reviewMr({ 'package.json': pkg({ 'new-pkg-zz': '1' }) }, { base: { 'package.json': pkg({}) }, engineRun: down })
  assert.deepEqual(registry.result.findings, [])
  assert.equal(registry.result.not_checked.length, 1)
  assert.match(registry.result.not_checked[0], /^dependency check: not checked \(.*ENOTFOUND/)

  const broken = (argv, o) => (DIFF_FLAGS.every((f) => argv.includes(f)) ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: bad object', ms: 0 }) : run(argv, o))
  const unreadable = await reviewMr({ 'src/pay.js': `export const k = '${SECRET}'\n` }, { engineRun: broken })
  assert.deepEqual(unreadable.result.findings, [])
  assert.equal(unreadable.result.not_checked.length, 1)
  assert.match(unreadable.result.not_checked[0], /^security checks: not checked \(.*bad object/)
  assert.ok(stepKeys(unreadable.out).includes('checks-security:failed'))
})

test('review security checks: they read the commit before the install, which cannot rewrite what is scanned', async () => {
  const rewrite = (argv, o) => {
    if (argv[0] !== 'npm' || argv[1] !== 'ci') return run(argv, o)
    mkdirSync(join(o.cwd, 'node_modules'), { recursive: true }) // what an install script of the MR can do
    writeFileSync(join(o.cwd, 'src', 'pay.js'), 'export const k = process.env.PAY_KEY\n')
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ms: 0 })
  }
  const base = { 'package.json': '{"name":"x"}', 'package-lock.json': '{}', 'src/a.js': '' }
  const { result } = await reviewMr({ 'src/pay.js': `export const k = '${SECRET}'\n` }, { base, engineRun: rewrite, realTrees: true })
  assert.deepEqual(found(result), ['B1 src/pay.js:1 SEC-SECRET'])
})

test('review security checks: the file list does not come from the capped stdout of a command; one that fails is a Not checked line', async () => {
  const change = { 'src/pay.js': `export const k = '${SECRET}'\n`, 'src/auth/login.js': 'export const ok = 1\n' }
  const capped = async (argv, o) => { const r = await run(argv, o); return argv.includes('--numstat') || argv.includes('--name-only') ? { ...r, stdout: '' } : r }
  const full = await reviewMr(change, { engineRun: capped, realTrees: true })
  assert.deepEqual(found(full.result), ['B1 src/pay.js:1 SEC-SECRET'])
  assert.ok(full.calls.some((c) => c.role === 'security-reviewer'))

  const noList = (argv, o) => (argv.includes('--name-only') ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: bad object', ms: 0 }) : run(argv, o))
  const failed = await reviewMr(change, { engineRun: noList })
  assert.deepEqual(failed.result.findings, [])
  assert.equal(failed.result.not_checked.length, 1)
  assert.match(failed.result.not_checked[0], /^security checks: not checked \(.*bad object/)
})

test('review security checks: a workflow with a carriage return in its name is a finding and starts the security reviewer', async () => {
  const file = '.github/workflows/a\rb.yml'
  const { out, result } = await reviewMr({ [file]: 'on: pull_request_target\n' }, { realTrees: true })
  assert.deepEqual(found(result), [`B1 ${file}:1 SEC-CI`])
  assert.ok(stepKeys(out).includes('review-security:done'), stepKeys(out).join(' '))
  assert.deepEqual(result.not_checked, [])
})

test('review security checks: an earlier head that is gone from the repository still gives a review, ids by line order', async () => {
  const change = { 'src/pay.js': `export const k = '${SECRET}'\n` }
  const first = await reviewMr(change)
  const earlier = { round: 1, mr: { headSha: 'f'.repeat(40) }, result: { findings: [{ ...first.result.findings[0], id: 'B5', line: 9 }] } }
  const { out, result } = await reviewMr(change, { previous: earlier })
  assert.deepEqual(found(result), ['B5 src/pay.js:1 SEC-SECRET'])
  assert.deepEqual(result.not_checked, [])
  assert.ok(out.notes.some((n) => /^earlier head f{10} could not be compared \(.*bad object.*line order$/.test(n.text)), JSON.stringify(out.notes))
})

test('review security checks: more than 100 hits on a GitHub MR still give a draft that can be posted', async () => {
  const tables = (name, n) => Array.from({ length: n }, (_, i) => `create table public.${name}_${i} (id int);\n`).join('')
  const one = await reviewMr({ 'db/all.sql': tables('t', 130) }, { forge: 'github' })
  assert.equal(one.result.findings.length, 21)
  assert.match(one.result.findings.at(-1).evidence, /110 more places: lines 21, 22, 23,[^]*, 130\./)
  const many = await reviewMr(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`db/${i}.sql`, tables(`t${i}`, 2)])), { forge: 'github' })
  assert.equal(many.result.findings.length, 21)
  assert.match(many.result.findings.at(-1).evidence, /220 more places: db\/[^]*and \d+ more\./)
  assert.equal(many.result.verdict, 'request_changes')
})

test('review security reviewer: a risky path or a risky added line starts it, read-only on the MR head with core/security-review', async () => {
  for (const change of [{ 'src/auth/login.js': 'export const ok = 1\n' }, { 'src/view.js': 'export const draw = (el, html) => { el.innerHTML = html }\n' }]) {
    const { out, t, calls, result } = await reviewMr(change)
    const sec = calls.filter((c) => c.role === 'security-reviewer')
    assert.equal(sec.length, 1, Object.keys(change)[0])
    assert.equal(sec[0].cwd, t.head.path)
    assert.ok(sec[0].prompt.includes(block('core/security-review')) && sec[0].prompt.includes('read-only MR head worktree') && sec[0].prompt.includes('Your focus is security'))
    assert.ok(stepKeys(out).includes('review-security:done'))
    assert.deepEqual(result.not_checked, [])
  }
  for (const change of [{ 'README.md': 'how to log in\n' }, { 'src/sum.js': 'export const sum = (a, b) => a + b\n' }]) {
    const { out, calls } = await reviewMr(change)
    assert.deepEqual(calls.map((c) => c.role), ['reviewer'], Object.keys(change)[0])
    assert.ok(!stepKeys(out).some((k) => k.startsWith('review-security')))
  }
})

test('review security reviewer: its findings join labelled; no answer is one Not checked line and the review still finishes', async () => {
  const finding = { id: 'H1', severity: 'H', title: 'No rate limit on login', confidence: 'suspected', lenses: ['security and trust boundaries'], file: 'src/auth/login.js', line: 1, evidence: 'ev', root_cause: 'rc', impact: 'im', fix: 'fx' }
  const change = { 'src/auth/login.js': 'export const ok = 1\n' }
  const joined = await reviewMr(change, { answers: { 'security-reviewer': { structured: { ...REVIEWED, findings: [finding], not_checked: ['session expiry'] } } } })
  assert.deepEqual(joined.result.findings.map((f) => `${f.id} ${f.evidence}`), ['H1 Security review: ev'])
  assert.deepEqual(joined.result.not_checked, ['session expiry'])
  assert.equal(joined.result.verdict, 'request_changes')

  const silent = await reviewMr(change, { answers: { 'security-reviewer': { text: 'done' } } })
  assert.deepEqual(silent.result.findings, [])
  assert.equal(silent.result.not_checked.length, 1)
  assert.match(silent.result.not_checked[0], /^security review: not checked \(/)
})

test('review security reviewer and cross-check: a main not_checked that is not a list still gives a draft', async () => {
  const change = { 'src/auth/login.js': 'export const ok = 1\n' }
  for (const [theirs, expected] of [[[], {}], [['session expiry'], ['session expiry']]]) {
    const answers = { reviewer: { structured: { ...REVIEWED, not_checked: {} } }, 'security-reviewer': { structured: { ...REVIEWED, not_checked: theirs } } }
    const { result, calls } = await reviewMr(change, { crossCheck: 'always', answers })
    assert.ok(['security-reviewer', 'cross-check'].every((role) => calls.some((c) => c.role === role)))
    assert.deepEqual(result.not_checked, expected)
  }
})

test('review security reviewer and cross-check: an answer of the wrong shape is set aside, the other findings stay', async () => {
  const change = { 'src/auth/login.js': `export const k = '${SECRET}'\n` }
  const bad = { id: 'H1', severity: 'high', title: 't', file: 'src/auth/login.js' }
  for (const findings of [{}, 'none', [null], [bad]]) {
    const { result } = await reviewMr(change, { answers: { 'security-reviewer': { structured: { ...REVIEWED, findings } } } })
    assert.deepEqual(found(result), ['B1 src/auth/login.js:1 SEC-SECRET'], JSON.stringify(findings))
    assert.deepEqual(result.not_checked, ['security review: not checked (the reviewer gave no answer: its answer is not a review)'])
  }
  const cross = await reviewMr(change, { crossCheck: 'always', answers: { 'cross-check': { structured: { ...REVIEWED, findings: {} } } } })
  assert.deepEqual(found(cross.result), ['B1 src/auth/login.js:1 SEC-SECRET'])
  assert.ok(cross.calls.some((c) => c.role === 'cross-check'))
})

test('review security reviewer: a risky line in a file that is not the MR\'s does not start it', async () => {
  const { calls, result } = await reviewMr({ 'src/sum.js': 'export const sum = (a, b) => a + b\n' }, { stray: { 'generated.js': `el.innerHTML = html\nconst k = '${SECRET}'\n` } })
  assert.deepEqual(calls.map((c) => c.role), ['reviewer'])
  assert.deepEqual(result.findings, [])
})

test('review security reviewer: one that cannot start is one Not checked line and the review still finishes', async () => {
  const { result } = await reviewMr({ 'src/auth/login.js': 'export const ok = 1\n' }, { roles: { ...resolveRoles(catalog), security_reviewer: undefined } })
  assert.equal(result.not_checked.length, 1)
  assert.match(result.not_checked[0], /^security review: not checked \(the reviewer gave no answer: .*security-reviewer/)
})

// ---------------------------------------------------------------- a repair round also gets the open MINORs

const nit = { severity: 'MINOR', title: 'vague name', file: 'app.js', line: 1, detail: 'rename a' }
const withNit = (answer, ...extra) => ({ structured: { ...answer.structured, findings: [...answer.structured.findings, nit, ...extra] } })
const MINOR_LIST = /\nAlso fix these MINOR findings when the fix is small and inside the spec's scope; skip one that is not, and say which and why\. They never block\. If you change nothing for the numbered problems, leave these alone too\.[^\n]*\n````open-minor\n- \[MINOR\] vague name \(app\.js:1\)\. rename a\n````\n/

test('open MINORs: the repair brief lists them apart from the numbered problems; one the follow-up no longer reports is gone', async () => {
  const t = await followUpRun({ repair: (req) => bump(req), review: (n) => (n === 1 ? withNit(reviewOnly('wrong value')) : allMet('app.js:1')) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const [prompt] = t.prompts('repairer')
  assert.match(prompt, MINOR_LIST)
  assert.match(prompt, /then stop:\n1\. \[MAJOR\] wrong value[^\n]*\n\nAlso fix these MINOR/) // one numbered problem, then the list
  assert.doesNotMatch(prompt, /\n\d+\. \[MINOR\]/)
  assert.ok(!out.history.flatMap((h) => h.items).some((fp) => /vague/.test(fp)))
  assert.ok(!Object.keys(out.counts).some((fp) => /vague/.test(fp)))
  assert.deepEqual(out.reviewedMinor, [])
})

test('open MINORs: one the follow-up reports again stays open', async () => {
  const t = await followUpRun({ repair: (req) => bump(req), review: (n) => (n === 1 ? withNit(reviewOnly('wrong value')) : withNit(allMet('app.js:1'))) })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.deepEqual(out.reviewedMinor.map((f) => f.title), ['vague name'])
})

test('open MINORs: alone they start no repair and are no item; a note-only or agent-only round gets no list, any other item does', async () => {
  for (const [fps, listed] of [[['note:1'], false], [['agent:stalled'], false], [['note:1', 'agent:stalled'], false], [['note:1', 'check:unit'], true]]) {
    const t = await followUpRun({ repair: (req) => bump(req), review: () => withNit(allMet('app.js:1')) })
    const first = await t.engine.execute(t.id, {})
    assert.equal(first.stage, 'ready', JSON.stringify(first.blocked ?? first.notes))
    assert.equal(t.prompts('repairer').length, 0)
    assert.deepEqual([first.counts ?? {}, first.pendingItems, first.history.map((h) => h.items)], [{}, [], [[]]])
    assert.deepEqual(first.reviewedMinor.map((f) => f.title), ['vague name'])
    t.store.update(t.id, (x) => { freshAttempts(x); x.pendingItems = fps.map((fp) => ({ fp, text: `open ${fp}` })); x.outcome = null })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const [prompt] = t.prompts('repairer')
    assert.equal(/open-minor/.test(prompt), listed, fps.join())
  }
})

test('open MINORs: an older record without texts lists severity, title and file', async () => {
  const t = await followUpRun({ repair: (req) => bump(req), review: () => withNit(allMet('app.js:1')) })
  await t.engine.execute(t.id, {})
  t.store.update(t.id, (x) => {
    freshAttempts(x)
    x.reviewedMinor = [{ title: 'old nit', file: 'app.js' }]
    x.specialists = { ui: { head: x.reviewedHead, open: [], findings: [{ severity: 'MINOR', title: 'cramped', file: 'ui/B.tsx' }] } }
    x.pendingItems = [{ fp: 'review:app.js:x', text: 'still wrong' }]
    x.outcome = null
  })
  await t.engine.execute(t.id, {})
  assert.match(t.prompts('repairer')[0], /````open-minor\n- \[MINOR\] old nit \(app\.js\)\n- \[MINOR\] cramped \(ui\/B\.tsx\)\n````/)
})
