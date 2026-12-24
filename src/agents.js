// Start one helper agent through DSH's subagent service and wait for its result. Each child's session events are
// watched (by the plugin's session/event listener, keyed by child session id) to feed the live view: current
// activity, files touched, tokens.
import { testerEnv } from './cli-agents.js'
import { blankedEnv } from './proc.js'

/**
 * @param {object} p
 * @param {any} p.subagents ctx.subagents
 * @param {any} p.parent the Agent that owns the run (its session holds the children)
 * @param {string} p.role
 * @param {{provider: string, model: string}} p.route
 * @param {string} [p.effort]
 * @param {string} p.prompt
 * @param {string} p.cwd
 * @param {object} [p.schema] structured output schema
 * @param {string} [p.dataDir] the tester attempt's data folder: its environment (testerEnv) is made there and given to the child
 * @param {AbortSignal} p.signal
 * @param {(childId: string) => void} [p.onStart]
 * @returns {Promise<{ok: boolean, text: string, structured?: any, stopReason: string, childId?: string, error?: string}>}
 */
export async function runAgent({ subagents, parent, role, route, effort, prompt, cwd, schema, signal, onStart, dataDir }) {
  let activation
  try {
    activation = await subagents.startActivation({
      provider: 'spawn',
      label: `ardhan ${role}`,
      delivery: 'caller',
      signal,
      request: {
        cwd,
        parent,
        prompt: [{ type: 'text', text: prompt }],
        agentOptions: { provider: route.provider, model: route.model, ...(effort ? { reasoningEffort: effort } : {}) },
        ...(schema ? { outputSchema: schema } : {}),
        // no role gets service credentials (blanked: the host may merge this over its own env); the tester gets the CLI backend's narrower one too
        env: { ...blankedEnv(process.env), ...(role === 'tester' ? testerEnv(process.env, dataDir) : {}) },
      },
    })
  } catch (error) {
    // A route the session may not use, or an unsupported effort: retry once without the effort before failing.
    if (effort && /effort/i.test(String(error?.message))) {
      return runAgent({ subagents, parent, role, route, prompt, cwd, schema, signal, dataDir, onStart: (id) => { onStart?.(id, null) } })
    }
    return { ok: false, text: '', stopReason: 'error', error: `could not start ${role} on ${route.provider}/${route.model}: ${error?.message ?? error}` }
  }
  onStart?.(activation.childId, effort || null) // the effort the agent really runs with (null: model default)
  try {
    const result = await activation.result
    const text = (result.output || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
    const ok = result.stopReason === 'completed'
    return { ok, text, structured: result.structured, stopReason: result.stopReason, childId: activation.childId,
      ...(ok ? {} : { error: result.diagnostic || `${role} ended: ${result.stopReason}` }) }
  } catch (error) {
    return { ok: false, text: '', stopReason: 'error', childId: activation.childId, error: String(error?.message ?? error) }
  } finally {
    await activation.dispose().catch(() => {})
  }
}

/** Is this an error that means the provider refused for quota or rate limit? */
export function isQuotaError(message) {
  return /quota|rate.?limit|usage.?limit|429|too many requests|overloaded|capacity/i.test(String(message || ''))
}
