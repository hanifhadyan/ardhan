// The comparison behind docs/plans/parallel-speed.md: should the real test wait for a clean review? The real engine runs each scenario
// with controlled agents. It has no deferred mode: the deferred column drops the tester from blocked rounds of what was observed, and
// where the tester would have failed a blocked revision, that failure is first answered on the next clean one. Durations are units,
// not clocks, so every run gives the same table.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, sha256 } from '../src/engine.js'
import { Store, newRun, parseCriteria, realTestCases, summary } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { proofDir } from '../src/proof-report.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const SPEC = '# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n## Real test\n### Web\n- AC1 · web browser · input: open the page · expected: the page shows 2\n'
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text) } }

/** Both arrive or it throws: a round whose reviewer and tester do not overlap fails instead of hanging. */
function meet() {
  let open
  let here = 0
  const all = new Promise((r) => { open = r })
  return () => {
    if (++here === 2) open()
    return Promise.race([all, new Promise((r, no) => setTimeout(() => no(new Error('review and real test did not overlap')), 20_000).unref())])
  }
}

/** One engine run. `blocks` / `fails`: the review / tester calls (1 = the first) that answer with a blocking finding / a failed case. */
async function build({ blocks = [], fails = [], check = 'process.exit(0)', first = 'export const a = 2\n' } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-scheduling-'))
  await git(run, repo, ['init', '-q', '-b', 'main'])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  put(repo, { 'check.mjs': check, 'app.js': 'export const a = 1\n', '.ardhan/project.json': JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 5, lessons: false, crossCheck: 'off' }) })
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const calls = { implementer: 0, reviewer: 0, tester: 0, repairer: 0 }
  const proofAtRepair = []
  const barriers = []
  const together = (n) => (barriers[n] ??= meet())()
  let id
  const runAgent = async (a) => {
    const n = calls[a.role] = (calls[a.role] ?? 0) + 1
    const answer = (structured) => ({ ok: true, text: 'done', structured, model: a.route.model })
    if (a.role === 'implementer') { put(a.cwd, { 'app.js': first }); return answer() }
    if (a.role === 'repairer') {
      proofAtRepair.push(existsSync(join(proofDir(id), 'manifest.json')))
      put(a.cwd, { 'app.js': `export const a = 2 // repair ${n}\n` })
      return answer()
    }
    if (a.role === 'reviewer') {
      await together(n)
      const blocked = blocks.includes(n)
      return answer({ ready: !blocked, summary: 'read', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: blocked ? [{ severity: 'MAJOR', title: `wrong ${n}`, file: 'app.js', line: 1, detail: 'd' }] : [] })
    }
    assert.equal(a.role, 'tester', 'no other agent is part of these scenarios')
    await together(n)
    const evidence = /Evidence folder: (\S+)/.exec(a.prompt)[1]
    const [c] = realTestCases(SPEC)
    put(evidence, { 'shot.png': PNG })
    const row = { criterion: c.key, surface: c.surface, input: c.input, expected: c.expected, actual: c.expected, status: fails.includes(n) ? 'fail' : 'pass', media: [{ path: `tester/${basename(evidence)}/shot.png`, caption: c.key }] }
    writeFileSync(join(evidence, 'manifest.json'), JSON.stringify({ flows: [{ name: c.flow, cases: [row] }] }))
    return answer({ summary: 'ran', manifest: join(evidence, 'manifest.json') })
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const saved = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }), spec: { title: 'Set a', text: SPEC, sha256: sha256(SPEC) }, criteria: parseCriteria(SPEC) })
  id = saved.id
  const out = await engine.execute(id, {})
  // every repair here touches app.js, so the case is run again and READY carries a pass on its own head (a docs- or test-only
  // repair would keep the earlier one)
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.tester.head, out.ready.head)
  assert.deepEqual(out.tester.cases['AC1#1'], { status: 'pass', head: out.ready.head, surface: 'web browser' })
  // the plan's elapsed time reads these two from `status --json`; unlike `execStartedAt`, no resume rewrites them
  const shown = summary(out)
  assert.ok(shown.ready.at >= shown.agents.find((a) => a.role === 'implementer').startedAt)
  return { calls, proofAtRepair }
}

const R = 10 // one review
const F = 10 // one repair
const TESTS = [5, 30] // one real test: half a review, three reviews

test('the documented blocked and clean scheduling comparison reproduces from engine runs', async () => {
  const doc = readFileSync(fileURLToPath(new URL('../docs/plans/parallel-speed.md', import.meta.url)), 'utf8')
  // [name, reviews that block, tester calls that fail: concurrent, tester calls that fail: deferred]
  const scenarios = [
    ['clean', [], [], []],
    ['review blocks once', [1], [], []],
    ['review and real test fail one revision', [1], [1], [2]],
    ['only the real test fails', [], [1], [1]],
    ['review blocks twice', [1, 2], [], []],
  ]
  const rows = []
  for (const [name, blocks, fails, deferredFails] of scenarios) {
    const now = (await build({ blocks, fails })).calls
    const later = String(fails) === String(deferredFails) ? now : (await build({ blocks, fails: deferredFails })).calls
    assert.equal(now.tester, now.reviewer, `${name}: today every reviewed round is tested`)
    const deferredTests = later.reviewer - blocks.length
    const time = (T) => `${now.reviewer * Math.max(R, T) + now.repairer * F} / ${later.reviewer * R + deferredTests * T + later.repairer * F}`
    rows.push(`| ${name} | ${now.reviewer} / ${later.reviewer} | ${now.tester} / ${deferredTests} | ${TESTS.map(time).join(' | ')} |`)
  }
  for (const row of rows) assert.ok(doc.includes(row), `docs/plans/parallel-speed.md lacks: ${row}\nmeasured:\n${rows.join('\n')}`)
})

test('a revision a check blocks is neither reviewed nor tested, and is never counted as tested', async () => {
  // passes on the base commit, so the failure is this change's
  const { calls, proofAtRepair } = await build({ first: 'export const a = 3\n', check: "import { readFileSync } from 'node:fs'\nprocess.exit(readFileSync('app.js', 'utf8').includes('= 3') ? 1 : 0)\n" })
  assert.deepEqual([calls.repairer, calls.reviewer, calls.tester], [1, 1, 1])
  assert.deepEqual(proofAtRepair, [false], 'the blocked revision has no proof')
})
