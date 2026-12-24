// Ardhan's model roles. A role names a family ("claude/sonnet@latest"), never a dated id, so a newer model in the
// live catalog is picked up without editing anything. Pure functions: no DSH imports, tested in test/models.test.mjs.

/** Default roles. Claude Max carries almost all work; ChatGPT Plus is a scarce cross-check. */
export const DEFAULT_ROLES = Object.freeze({
  planner: 'claude/opus@latest',
  implementer: 'claude/sonnet@latest',
  reviewer: 'claude/opus@latest',
  task_reviewer: 'claude/sonnet@latest',
  security_reviewer: 'claude/opus@latest',
  ui_reviewer: 'claude/sonnet@latest',
  ux_reviewer: 'claude/sonnet@latest',
  tester: 'claude/sonnet@latest',
  debugger: 'claude/opus@latest',
  escalation: 'claude/fable@latest',
  cheap: 'claude/haiku@latest',
  cross_check: 'codex/gpt@latest',
  cross_check_fallback: 'claude/opus@latest',
})

/** Default effort per role (adapter-owned ids; an unsupported effort is dropped by the caller). */
export const DEFAULT_EFFORT = Object.freeze({
  planner: 'high',
  implementer: 'high',
  reviewer: 'high',
  task_reviewer: 'high',
  security_reviewer: 'high',
  ui_reviewer: 'high',
  ux_reviewer: 'high',
  tester: 'medium',
  debugger: 'high',
  escalation: 'medium',
  cheap: 'low',
  cross_check: 'medium',
  cross_check_fallback: 'high',
})

/**
 * Parse a role spec. Forms: "provider/family@latest", "provider/family" (same as @latest),
 * "provider/exact-model-id@pin" or "provider/exact-model-id" when it contains a digit (a pin).
 * @param {string} spec
 * @returns {{provider: string, family: string, pinned: boolean}}
 */
export function parseSpec(spec) {
  const m = /^([a-z0-9_-]+)\/([A-Za-z0-9._-]+?)(?:@(latest|pin))?$/.exec(String(spec).trim())
  if (!m) throw new Error(`ardhan: bad model spec "${spec}" (use provider/family@latest or provider/model-id@pin)`)
  const [, provider, family, tag] = m
  const pinned = tag === 'pin' || (tag === undefined && /\d/.test(family))
  return { provider, family, pinned }
}

/**
 * Version of a model id as a number array, or null when it has none.
 * claude-opus-5-5 → [5,5]; claude-sonnet-4-5-20250929 → [4,5] (date dropped); gpt-6.1-sol → [6,1]; claude-opus-5 → [5].
 * @param {string} id
 */
export function versionOf(id) {
  const parts = String(id).toLowerCase().split(/[-_]/)
  const nums = []
  for (const p of parts) {
    if (/^\d{8}$/.test(p)) continue // a dated snapshot suffix is not a version
    if (/^\d+(\.\d+)*$/.test(p)) nums.push(...p.split('.').map(Number))
  }
  return nums.length ? nums : null
}

/** True for a dated snapshot id (…-20250929): the undated alias of the same version is preferred. */
export function isSnapshot(id) {
  return /(^|[-_])\d{8}($|[-_])/.test(String(id))
}

/** Compare version arrays; a longer equal-prefix version is newer (5.5 > 5). */
export function compareVersions(a, b) {
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? -1
    const y = b[i] ?? -1
    if (x !== y) return x - y
  }
  return 0
}

/** Does model id belong to family? Family "opus" matches claude-opus-5-5; "gpt" matches gpt-6.1-sol. */
export function inFamily(id, family) {
  const words = String(id).toLowerCase().split(/[-_.]/)
  return words.includes(String(family).toLowerCase())
}

/** Variant tie-break for the same version: Codex "sol" (flagship) first, then terra, luna; unknown last. */
const VARIANT_RANK = { sol: 3, terra: 2, astra: 2, luna: 1 }
function variantRank(id) {
  const last = String(id).toLowerCase().split(/[-_]/).pop()
  return VARIANT_RANK[last] ?? 0
}

/**
 * The newest model of a family among `models` (ids of one provider), or undefined.
 * Prefers the highest version, then a non-snapshot id, then the flagship variant.
 * @param {string[]} models
 * @param {string} family
 */
export function newestInFamily(models, family) {
  const candidates = models.filter((id) => inFamily(id, family) && versionOf(id))
  candidates.sort((a, b) =>
    compareVersions(versionOf(b), versionOf(a))
    || Number(isSnapshot(a)) - Number(isSnapshot(b))
    || variantRank(b) - variantRank(a))
  return candidates[0]
}

/**
 * Resolve a role spec against a catalog.
 * @param {string} spec
 * @param {Record<string, string[]>} catalog provider → model ids (live catalog)
 * @param {Set<string>|undefined} allowed "provider/model" routes subagents may use; undefined = no restriction
 * @returns {{provider: string, model: string, spec: string, allowed: boolean, newer?: string} | {error: string, spec: string}}
 *   `newer`: a newer family member exists in the catalog but is not allowed yet (run `/ardhan models sync`).
 */
export function resolveSpec(spec, catalog, allowed) {
  const { provider, family, pinned } = parseSpec(spec)
  const models = catalog[provider] ?? []
  if (pinned) {
    const ok = !allowed || allowed.has(`${provider}/${family}`)
    return { provider, model: family, spec, allowed: ok }
  }
  const newest = newestInFamily(models, family)
  if (!newest) return { error: `no ${family} model in the ${provider} catalog`, spec }
  if (!allowed || allowed.has(`${provider}/${newest}`)) return { provider, model: newest, spec, allowed: true }
  // The newest is not allowed yet: fall back to the newest allowed member, and say a newer one exists.
  const usable = newestInFamily(models.filter((id) => allowed.has(`${provider}/${id}`)), family)
  if (!usable) return { provider, model: newest, spec, allowed: false }
  return { provider, model: usable, spec, allowed: true, newer: newest }
}

/**
 * Resolve every role. Unknown roles in `overrides` are kept (a user may add their own).
 * @param {Record<string, string[]>} catalog
 * @param {Set<string>|undefined} allowed
 * @param {Record<string, string>} [overrides]
 */
export function resolveRoles(catalog, allowed, overrides = {}) {
  const roles = { ...DEFAULT_ROLES, ...overrides }
  const out = {}
  for (const [role, spec] of Object.entries(roles)) {
    try {
      out[role] = resolveSpec(spec, catalog, allowed)
    } catch (error) {
      out[role] = { error: error.message, spec }
    }
  }
  return out
}

/**
 * Routes a `models sync` should add to the subagent allow-list: the newest member of every family a role uses.
 * @returns {{provider: string, model: string}[]}
 */
export function syncRoutes(catalog, allowed, overrides = {}) {
  const want = new Map()
  for (const spec of Object.values({ ...DEFAULT_ROLES, ...overrides })) {
    let parsed
    try { parsed = parseSpec(spec) } catch { continue }
    const model = parsed.pinned ? parsed.family : newestInFamily(catalog[parsed.provider] ?? [], parsed.family)
    if (model) want.set(`${parsed.provider}/${model}`, { provider: parsed.provider, model })
  }
  return [...want.values()].filter((r) => !allowed || !allowed.has(`${r.provider}/${r.model}`))
}

/**
 * Pick the cross-check route given ChatGPT quota. GPT is used only when quota is known and its every window is under
 * `maxUsedPercent`; with unknown quota (no usage, or no windows) or a busy one the Claude fallback runs and the reason
 * is reported.
 * @param {object} roles resolveRoles output
 * @param {{windows?: {usedPercent: number}[]}|undefined} gptUsage
 * @param {number} maxUsedPercent
 */
export function crossCheckRoute(roles, gptUsage, maxUsedPercent = 70) {
  const primary = roles.cross_check
  const fallback = roles.cross_check_fallback
  if (!primary || primary.error || !primary.allowed) {
    return { route: fallback, reason: `GPT not usable (${primary?.error ?? 'not allowed for subagents'}), using Claude` }
  }
  if (!gptUsage?.windows?.length) return { route: fallback, reason: 'ChatGPT quota unknown, using Claude' }
  const worst = Math.max(0, ...gptUsage.windows.map((w) => w.usedPercent ?? 0))
  if (worst >= maxUsedPercent) return { route: fallback, reason: `ChatGPT quota at ${Math.round(worst)}%, saving it: using Claude` }
  return { route: primary, reason: `ChatGPT quota at ${Math.round(worst)}%` }
}
