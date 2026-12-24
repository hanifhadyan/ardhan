import test from 'node:test'
import assert from 'node:assert/strict'
import { tokenSummary, usageReport, usageText } from '../src/usage.js'

const DAY = 86_400_000
const NOW = 1_800_000_000_000
const ag = (role, input, cacheRead, output, calls, over = {}) => ({ role, provider: 'claude', model: 'claude-sonnet-5-5', startedAt: 1, tokens: { input, output, cacheRead, calls }, ...over })

test('tokenSummary: new = input - cacheRead + output; missing fields count as 0', () => {
  assert.deepEqual(tokenSummary({ input: 1000, output: 50, cacheRead: 800 }), { new: 250, cached: 800, output: 50 })
  assert.deepEqual(tokenSummary({ input: 10, output: 5 }), { new: 15, cached: 0, output: 5 })
  assert.deepEqual(tokenSummary(undefined), { new: 0, cached: 0, output: 0 })
})

const runs = [
  { id: 'A-1', repo: '/p/shop', createdAt: NOW - 40 * DAY, agents: [ag('implementer', 100, 60, 10, 2), ag('reviewer', 50, 40, 5, 1, { startedAt: 2 })] },
  { id: 'A-2', repo: '/p/shop', createdAt: NOW - 3 * DAY, agents: [
    ag('implementer', 1000, 800, 100, 4), ag('reviewer', 500, 400, 50, 2, { startedAt: 2 }), ag('cross-check', 300, 200, 30, 1, { startedAt: 3, provider: 'codex', model: 'gpt-6.1-sol' }),
    ag('repairer', 200, 100, 20, 3, { startedAt: 4 }), ag('reviewer', 400, 300, 40, 2, { startedAt: 5 }), ag('planner', 1, 0, 1, 1, { tokens: undefined }) ] },
  { id: 'A-3', repo: '/q/api', createdAt: NOW - DAY, usage: { input: 9e9, output: 9e9 }, agents: [ag('debugger', 60, 10, 10, undefined), { role: 'retro' }] },
]

test('usageReport: sums per-agent tokens by project, role and model; repair share; date range', () => {
  const rep = usageReport(runs, { now: NOW })
  assert.equal(rep.runs, 3)
  assert.equal(rep.from, NOW - 40 * DAY)
  assert.equal(rep.to, NOW - DAY)
  // new = input - cacheRead + output; the run-level usage (A-3) is ignored; agents without tokens count as 0 tokens
  assert.deepEqual(rep.total, { new: 50 + 15 + 300 + 150 + 130 + 120 + 140 + 60, cached: 60 + 40 + 800 + 400 + 200 + 100 + 300 + 10, output: 10 + 5 + 100 + 50 + 30 + 20 + 40 + 10, calls: 2 + 1 + 4 + 2 + 1 + 3 + 2, agents: 10 }) // the planner and the retro agent have no tokens
  assert.deepEqual(Object.keys(rep.byProject).sort(), ['api', 'shop'])
  assert.equal(rep.byProject.api.new, 60)
  assert.equal(rep.byProject.api.agents, 2)
  assert.equal(rep.byProject.shop.agents, 8)
  assert.equal(rep.byRole.reviewer.agents, 3)
  assert.equal(rep.byModel['codex/gpt-6.1-sol'].new, 130)
  // repair = repairer (120) + debugger (60) + A-2's second reviewer (140); the first reviewer and first cross-check are not repair
  assert.equal(rep.repair.new, 120 + 60 + 140)
  assert.equal(rep.repair.share, rep.repair.new / rep.total.new)
})

test('usageReport --days: only runs created in the window; the range is of those runs', () => {
  const rep = usageReport(runs, { days: 7, now: NOW })
  assert.equal(rep.runs, 2)
  assert.equal(rep.from, NOW - 3 * DAY)
  assert.equal(usageReport([], { now: NOW }).runs, 0)
})

test('usageText: totals, the three groupings, the repair line and the date range', () => {
  const text = usageText(usageReport(runs, { now: NOW }))
  assert.match(text, /^3 runs, 2026-12-\d\d to 2027-01-\d\d/)
  for (const h of ['total', 'by project', 'by role', 'by model']) assert.match(text, new RegExp(`^${h}`, 'm'))
  assert.match(text, /^\s+shop\s+\d+/m)
  assert.match(text, /repair rounds: \d+\.\d% of new tokens/)
  assert.equal(usageText(usageReport([], {}), { days: 7 }), 'No runs in the last 7 days.')
})

test('usageReport: an unmetered first review does not make the metered retry the first; project names are plain keys', () => {
  const rep = usageReport([
    { id: 'B-1', repo: '/x/__proto__', createdAt: NOW, agents: [ag('reviewer', 0, 0, 0, 0, { tokens: undefined }), ag('reviewer', 100, 0, 10, 1, { startedAt: 2 })] },
    { id: 'B-2', repo: '/x/constructor', createdAt: NOW, agents: [ag('implementer', 10, 0, 5, 1)] },
  ], { now: NOW })
  assert.equal(rep.total.agents, 3)
  assert.equal(rep.repair.new, 110) // the second reviewer is a repair-round review even though the first has no tokens
  assert.deepEqual(Object.keys(rep.byProject).sort(), ['__proto__', 'constructor'])
  assert.equal(rep.byProject['__proto__'].agents, 2)
  assert.equal(rep.byProject.constructor.new, 15)
  assert.match(usageText(rep), /^\s+__proto__\s+110/m)
})

test('usageReport: a second specialist reviewer of its role counts as repair, the first does not', () => {
  const agents = ['security-reviewer', 'ui-reviewer', 'ux-reviewer'].flatMap((role, i) => [ag(role, 100, 0, 0, 1, { startedAt: 1 + i }), ag(role, 50, 0, 0, 1, { startedAt: 10 + i })])
  const rep = usageReport([{ id: 'S-1', repo: '/p/x', createdAt: NOW, agents }], { now: NOW })
  assert.equal(rep.repair.new, 150) // the three second reviews only
  assert.equal(rep.total.new, 450)
})

test('usageReport: a second tester run counts as repair, the first does not', () => {
  const agents = [ag('tester', 100, 0, 0, 1, { startedAt: 1 }), ag('tester', 50, 0, 0, 1, { startedAt: 10 })]
  const rep = usageReport([{ id: 'T-1', repo: '/p/x', createdAt: NOW, agents }], { now: NOW })
  assert.equal(rep.repair.new, 50)
  assert.equal(rep.total.new, 150)
})
