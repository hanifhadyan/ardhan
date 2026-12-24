import test from 'node:test'
import assert from 'node:assert/strict'
import { versionOf, newestInFamily, resolveSpec, resolveRoles, syncRoutes, crossCheckRoute, parseSpec, DEFAULT_EFFORT } from '../src/models.js'
import { READ_ONLY_ROLES } from '../src/cli-agents.js'

const catalog = {
  claude: ['claude-fable-5-2', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1', 'claude-opus-5',
    'claude-sonnet-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-opus-4-6',
    'claude-opus-4-5-20251101', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5-20250929'],
  codex: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
}

test('versionOf reads dotted and dashed versions and drops dates', () => {
  assert.deepEqual(versionOf('claude-opus-5-5'), [5, 5])
  assert.deepEqual(versionOf('claude-sonnet-4-5-20250929'), [4, 5])
  assert.deepEqual(versionOf('gpt-6.1-sol'), [6, 1])
  assert.deepEqual(versionOf('claude-opus-5'), [5])
  assert.equal(versionOf('codex-default'), null)
})

test('newest in family picks the highest version and the flagship variant', () => {
  assert.equal(newestInFamily(catalog.claude, 'opus'), 'claude-opus-5-5')
  assert.equal(newestInFamily(catalog.claude, 'sonnet'), 'claude-sonnet-5-5')
  assert.equal(newestInFamily(catalog.claude, 'haiku'), 'claude-haiku-5-5')
  assert.equal(newestInFamily(catalog.claude, 'fable'), 'claude-fable-5-2')
  assert.equal(newestInFamily(catalog.codex, 'gpt'), 'gpt-6.1-sol')
})

test('a future model is picked up automatically', () => {
  const next = { ...catalog, claude: [...catalog.claude, 'claude-sonnet-6'] }
  assert.equal(resolveSpec('claude/sonnet@latest', next).model, 'claude-sonnet-6')
})

test('a newer model that is not allowed yet falls back and reports it', () => {
  const next = { ...catalog, claude: [...catalog.claude, 'claude-opus-6'] }
  const allowed = new Set(['claude/claude-opus-5-5'])
  const r = resolveSpec('claude/opus@latest', next, allowed)
  assert.equal(r.model, 'claude-opus-5-5')
  assert.equal(r.newer, 'claude-opus-6')
  assert.deepEqual(syncRoutes(next, allowed, { implementer: 'claude/opus@latest' }).find((x) => x.model === 'claude-opus-6'),
    { provider: 'claude', model: 'claude-opus-6' })
})

test('pins: an id with a digit is pinned', () => {
  assert.deepEqual(parseSpec('claude/claude-opus-4-8'), { provider: 'claude', family: 'claude-opus-4-8', pinned: true })
  assert.equal(resolveSpec('claude/claude-opus-4-8', catalog).model, 'claude-opus-4-8')
  assert.throws(() => parseSpec('nonsense'))
})

test('default roles: Claude does the work, GPT only cross-checks', () => {
  const roles = resolveRoles(catalog)
  assert.equal(roles.implementer.model, 'claude-sonnet-5-5')
  assert.equal(roles.reviewer.model, 'claude-opus-5-5')
  assert.equal(roles.cross_check.provider, 'codex')
  for (const [role, r] of Object.entries(roles)) if (role !== 'cross_check') assert.equal(r.provider, 'claude', role)
})

test('cross-check saves ChatGPT quota', () => {
  const roles = resolveRoles(catalog)
  assert.equal(crossCheckRoute(roles, { windows: [{ usedPercent: 20 }, { usedPercent: 40 }] }).route.provider, 'codex')
  const busy = crossCheckRoute(roles, { windows: [{ usedPercent: 20 }, { usedPercent: 85 }] })
  assert.equal(busy.route.provider, 'claude')
  assert.match(busy.reason, /85%/)
  for (const unknown of [undefined, { windows: [] }]) {
    const r = crossCheckRoute(roles, unknown)
    assert.equal(r.route.provider, 'claude')
    assert.equal(r.reason, 'ChatGPT quota unknown, using Claude')
  }
  assert.equal(crossCheckRoute(roles, { windows: [{ usedPercent: 69 }] }).reason, 'ChatGPT quota at 69%')
  assert.equal(crossCheckRoute(roles, { windows: [{ usedPercent: 70 }] }).route.provider, 'claude')
  const blocked = crossCheckRoute(resolveRoles(catalog, new Set(['claude/claude-opus-5-5'])), undefined)
  assert.equal(blocked.route.provider, 'claude')
})

test('specialist reviewer roles: security on Opus, UI and UX on Sonnet, all high effort, each overridable', () => {
  const roles = resolveRoles(catalog)
  assert.deepEqual([roles.security_reviewer.provider, roles.security_reviewer.model], ['claude', 'claude-opus-5-5'])
  assert.equal(roles.ui_reviewer.model, 'claude-sonnet-5-5')
  assert.equal(roles.ux_reviewer.model, 'claude-sonnet-5-5')
  for (const role of ['security_reviewer', 'ui_reviewer', 'ux_reviewer']) assert.equal(DEFAULT_EFFORT[role], 'high', role)
  const over = resolveRoles(catalog, undefined, { security_reviewer: 'claude/sonnet@latest', ui_reviewer: 'claude/opus@latest', ux_reviewer: 'claude/haiku@latest' })
  assert.deepEqual([over.security_reviewer.model, over.ui_reviewer.model, over.ux_reviewer.model], ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'])
})

test('READ_ONLY_ROLES: the specialist reviewers cannot edit, the implementer can', () => {
  for (const role of ['security-reviewer', 'ui-reviewer', 'ux-reviewer']) assert.ok(READ_ONLY_ROLES.has(role), role)
  assert.ok(!READ_ONLY_ROLES.has('implementer'))
})

test('tester role: Sonnet at medium effort, overridable; it needs a shell, so it is not read-only', () => {
  const roles = resolveRoles(catalog)
  assert.deepEqual([roles.tester.provider, roles.tester.model], ['claude', 'claude-sonnet-5-5'])
  assert.equal(DEFAULT_EFFORT.tester, 'medium')
  assert.equal(resolveRoles(catalog, undefined, { tester: 'claude/haiku@latest' }).tester.model, 'claude-haiku-5-5')
  assert.ok(!READ_ONLY_ROLES.has('tester'))
})
