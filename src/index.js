// dsh plugin entry (host half). Wires Ardhan into DeepSeek Harness:
//  - automatic loop: `agent/turn-stopping` → run the checks on the change → steer failures back to the same agent
//  - `ardhan` tool: the agent's handle on runs (plan, approve, start, status, check, ship, stop, models)
//  - `/ardhan` command: a human shortcut that turns into an instruction for the agent
//  - `/api/ardhan.*` routes: the live state the sidebar tab polls
//  - child-session observer: which agent is doing what, files touched, tokens
//  - skill router: an `agent/pre-step` hint (off until an eval passes) and the tool's `skills` action
import { readFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dshRunner, learnCommand, nodeRunner } from './proc.js'
import { toplevel, baseline, head } from './repo.js'
import { evaluateStop } from './loop.js'
import { Store, newRun, summary, normalizeTodos, parseCriteria } from './store.js'
import { Engine, sha256, WAITS_ON_MAIN_CHAT } from './engine.js'
import { waitsOnMainChat } from './follow.js'
import { reviewerLine, descriptionLine, proofWarning } from './forge.js'
import { proofDir } from './proof-report.js'
import { lockRun } from './lock.js'
import { resolveRoles, syncRoutes, DEFAULT_ROLES, DEFAULT_EFFORT } from './models.js'
import { verifyApproval } from './approval.js'
import { projectConfig, detectChecks } from './checks.js'
import { reviewPrompt, REVIEW_SCHEMA } from './briefs.js'
import { runAgent } from './agents.js'
import { detectRtk, resolveStyle, rtkCompress, approxTokens } from './style.js'
import { loadState, saveState, refreshCatalog as discoverInto, activeSkills, skillSetHash, parseWords, gate, suggest, formatHint, DEFAULT_GATE } from './skills.js'
import { evaluate, formatEval, describeEval, savedEval } from './skills-eval.js'

export const name = 'agent-ardhan'
// Required services only; optional ones are read lazily through ctx.get (absent in some profiles).
export const inject = ['agents', 'tools', 'subprocess']

const TOOL_TEXT = (s) => [{ type: 'text', text: s }]

// Local equivalents of dsh-llm's createUserMessage and dsh-tools' defineTool: a linked plugin cannot import the
// harness's own packages, and both are plain data contracts.
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) }
  return o
}
export function createUserMessage(input) {
  return deepFreeze(structuredClone({ ...input, role: 'user', id: randomUUID() }))
}
/** A tool definition with a JSON-schema parameter object and string output. */
function defineTool({ name, description, parameters, execute }) {
  const props = {}
  const required = []
  for (const [k, v] of Object.entries(parameters)) {
    const { required: req, ...schema } = v
    props[k] = schema
    if (req) required.push(k)
  }
  const schema = { type: 'object', properties: props, required, additionalProperties: false }
  return {
    name,
    description,
    parameters: schema,
    output: { schema: { type: 'string' }, render: (_a, v) => TOOL_TEXT(String(v)) },
    async execute(args, exec) {
      for (const k of required) if (args?.[k] === undefined) throw new Error(`missing argument ${k}`)
      for (const k of Object.keys(args ?? {})) if (!(k in props)) throw new Error(`unknown argument ${k}`)
      if (props.action?.enum && !props.action.enum.includes(args.action)) throw new Error(`action must be one of ${props.action.enum.join(', ')}`)
      return String(await execute(args, exec))
    },
  }
}

export function apply(ctx, config = {}) {
  // Optional services, read lazily and tolerantly (a profile may not have them).
  const opt = (key) => { try { return ctx.get(key) } catch { return undefined } }
  const svc = {
    get subagents() { return opt('subagents') },
    get llm() { return opt('llm') },
    get commands() { return opt('commands') },
    get connection() { return opt('connection') },
    get skills() { return opt('skills') },
  }
  const store = new Store()
  const run = dshRunner(ctx.subprocess)
  // The session's CURRENT directory (it changes with working_directory / cd), else where it started.
  const cwdOf = (session) => { try { return opt('workingDirectory')?.get(session) || session.header.cwd } catch { return session.header.cwd } }
  const loopState = new Map() // sessionId → loop state
  const children = new Map() // child session id → { runId, agentId, role }
const shipShown = new Map() // `${session id}:${run id}` → id of the ship preview that session showed: its yes ships that one only
  const parents = new Map() // runId → parent Agent
  let catalog = { claude: [], codex: [] }
  let allowed // Set of "provider/model" the subagent policy allows (undefined = unknown)
  let usageCache = { at: 0, codex: undefined, claude: undefined }
  let rtkVersion = null
  let rtkExe = 'rtk'
  let rtkSaved = 0 // tokens rtk kept out of prompts since the plugin started (automatic loop + runs)
  let rtkCheckedAt = 0
  let rtkTried = []
  // Found once; while missing, looked for again at most every 30 s (an install needs no DSH restart).
  async function findRtk() {
    if (rtkVersion || Date.now() - rtkCheckedAt < 30_000) return
    rtkCheckedAt = Date.now()
    const tried = []
    const found = await detectRtk(run, undefined, tried).catch((e) => { tried.push(String(e)); return null })
    rtkTried = tried
    if (found) { rtkVersion = found.version; rtkExe = found.exe }
  }
  findRtk()
  const styleFor = (repo) => resolveStyle(rtkVersion, config.style, repo ? projectConfig(repo).style : undefined)
  const loopCompress = (repo) => (styleFor(repo).rtk ? async (output) => {
    const c = await rtkCompress(run, output, rtkExe)
    if (!c) return null
    rtkSaved += Math.max(0, approxTokens(output) - approxTokens(c.text))
    return c.text
  } : undefined)
  /** Is this session confined to its workspace (helpers then may only write inside the repo)? */
  const confined = (session) => { try { return opt('sandboxPolicy')?.resolve({ session })?.mode !== 'danger-full-access' } catch { return true } }

  // ------------------------------------------------------------ models
  async function refreshCatalog() {
    if (!svc.llm) return catalog
    const next = {}
    for (const p of ['claude', 'codex']) {
      try { next[p] = (await svc.llm.listModels(p)).map((m) => m.id) } catch { next[p] = catalog[p] ?? [] }
    }
    catalog = next
    allowed = readAllowedRoutes()
    return catalog
  }
  function readAllowedRoutes() {
    // The subagent model-selection setting lives in the profile patch: read it (best effort) so roles never pick a
    // model the session may not use.
    try {
      const home = process.env.DSH_HOME || `${process.env.USERPROFILE || process.env.HOME}/.dsh`
      const text = readFileSync(`${home}/profiles/${process.env.DSH_PROFILE || 'web'}/cordis.patch.yml`, 'utf8')
      const block = text.split(/\n- id: /).find((b) => b.startsWith('subagent-model-selection-settings'))
      if (!block || !/enabled:\s*true/.test(block)) return undefined
      return new Set([...block.matchAll(/provider:\s*([\w-]+),\s*model:\s*([\w.-]+)/g)].map((m) => `${m[1]}/${m[2]}`))
    } catch { return undefined }
  }
  const roles = () => resolveRoles(catalog, allowed, config.roles)

  // Subscription usage is read by the logged-in browser tab (it owns the authenticated /api session) and reported
  // here through ardhan.reportUsage; a value older than 15 minutes counts as unknown.
  async function usage(provider) {
    if (Date.now() - usageCache.at > 15 * 60_000) return undefined
    return usageCache[provider]
  }

  // ------------------------------------------------------------ engine
  const engine = new Engine({
    run, store, get subagents() { return svc.subagents }, roles,
    rtkVersion: () => rtkVersion, rtkExe: () => rtkExe, learnExe: learnCommand, style: config.style,
    usage, lockRun, // a `Branch:` run locks the run whose worktree holds the branch
    onChild: (childId, info) => children.set(String(childId), info),
  })

  // ------------------------------------------------------------ live observer of child sessions
  ctx.on('session/event', (session, event) => {
    const info = children.get(String(session.id))
    if (!info) return
    if (event.type === 'tool/call') {
      let target = ''
      try { const a = JSON.parse(event.data.arguments || '{}'); target = a.file_path || a.path || a.command || a.pattern || '' } catch { /* raw args */ }
      const activity = `${event.data.name} ${String(target).slice(0, 120)}`.trim()
      store.emit({ type: 'activity', runId: info.runId, agentId: info.agentId, role: info.role, tool: event.data.name, target: String(target).slice(0, 200) })
      updateAgent(info, (a) => { a.activity = activity })
      if (event.data.name === 'todo_write') { const todos = normalizeTodos(event.data.arguments); if (todos.length) updateAgent(info, (a) => { a.todos = todos }) } // bad arguments: ignored
      if (/^(edit|write|str_replace|multiedit|apply_patch)/i.test(event.data.name) && target) {
        store.emit({ type: 'file', runId: info.runId, path: String(target), agentId: info.agentId })
      }
    } else if (event.type === 'assistant/message' && event.data.usage) {
      const u = event.data.usage
      updateAgent(info, (a, r) => {
        a.tokens = { input: (a.tokens?.input || 0) + (u.input ?? u.inputTokens ?? 0), output: (a.tokens?.output || 0) + (u.output ?? u.outputTokens ?? 0) }
        r.usage.input += u.input ?? u.inputTokens ?? 0
        r.usage.output += u.output ?? u.outputTokens ?? 0
        r.usage.cacheRead += u.cacheRead ?? u.cacheReadTokens ?? 0
        const key = `${a.provider}/${a.model}`
        r.usage.byModel[key] = (r.usage.byModel[key] || 0) + (u.input ?? u.inputTokens ?? 0) + (u.output ?? u.outputTokens ?? 0)
      })
      store.emit({ type: 'usage', runId: info.runId, agentId: info.agentId })
    }
  })
  let pending = new Map()
  function updateAgent(info, fn) {
    // coalesce writes: at most one disk write per run per second
    // batched per run+agent: each batch applies to its own agent
    const k = `${info.runId}\u0000${info.agentId}`
    const list = pending.get(k) ?? []
    list.push(fn)
    pending.set(k, list)
    if (list.length > 1) return
    setTimeout(() => {
      const fns = pending.get(k) ?? []
      pending.delete(k)
      try {
        store.update(info.runId, (r) => {
          const a = r.agents.find((x) => x.id === info.agentId)
          if (a) for (const f of fns) f(a, r)
        })
      } catch { /* run gone */ }
    }, 1000)
  }

  // ------------------------------------------------------------ automatic loop
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    try {
      const session = agent.session
      const h = session?.header
      if (!h?.cwd || h.origin === 'subagent' || (h.delegationDepth ?? 0) > 0) return // helpers are checked by their run
      if (process.env.ARDHAN === 'off' || config.loop === false) return
      const repo = await toplevel(run, cwdOf(session))
      if (!repo) return
      if (/[\\/](ardhan[\\/]worktrees|ardhan-wt)[\\/]/.test(repo)) return // a run's own worktree: the run checks it
      const st = loopState.get(session.id) ?? {}
      if (st.repo !== repo) { Object.assign(st, { repo, base: undefined, rounds: 0 }) }
      loopState.set(session.id, st)
      const r = await evaluateStop({
        run, repo, state: st, signal, compress: loopCompress(repo),
        onEvent: (e) => store.emit({ ...e, sessionId: session.id }),
        review: svc.subagents ? (p) => loopReview(agent, p) : undefined,
      })
      store.emit({ type: 'loop', sessionId: session.id, repo, outcome: r.outcome, level: r.level, reason: r.reason })
      if (r.steer) agent.steer(createUserMessage({ content: TOOL_TEXT(r.steer), source: { kind: 'ardhan', reason: r.outcome } }))
      if (r.outcome === 'pass' || r.outcome === 'skip' || r.outcome === 'gave-up') st.base = await baseline(run, repo) // next prompt starts here
    } catch (error) {
      ctx.logger?.warn?.(`ardhan loop: ${error?.stack ?? error}`)
    }
  })

  // Level-2 review in the automatic loop: one Claude reviewer (never GPT here: the loop runs often).
  async function loopReview(agent, { repo, base, files, signal }) {
    const route = roles().reviewer
    if (!route || route.error) return { error: route?.error ?? 'no reviewer model' }
    const res = await runAgent({ subagents: svc.subagents, parent: agent, role: 'loop-reviewer', route, effort: 'medium', cwd: repo,
      prompt: reviewPrompt({ goal: lastGoal(agent), base, files, style: styleFor(repo) }), schema: REVIEW_SCHEMA, signal })
    if (!res.ok || !res.structured) return { error: res.error ?? 'the reviewer gave no structured answer' }
    return { items: (res.structured.findings || []).filter((f) => f.severity !== 'MINOR').map((f) => ({ fp: `review:${f.file}:${f.title}`, text: `[${f.severity}] ${f.title} (${f.file}${f.line ? `:${f.line}` : ''}). ${f.detail}${f.fix ? ` Fix: ${f.fix}` : ''}` })) }
  }
  function lastGoal(agent) {
    const events = agent.session.snapshotEvents?.() ?? []
    const texts = []
    for (let i = events.length - 1; i >= 0 && texts.length < 3; i--) {
      const e = events[i]
      if (e.type === 'user/message' && e.data?.source?.kind === 'user') texts.push((e.data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'))
    }
    return texts.reverse().join('\n---\n').slice(0, 4000)
  }

  // ------------------------------------------------------------ skill router
  // Settings live in ardhanHome()/skills.json. The catalog is per repo and kept in memory (op=regenerate rediscovers);
  // eval, enable and status rediscover so the gate never reads a stale skill set. State is loaded AFTER the discovery
  // await, and every write is a sync load-change-save, so a slow discovery can never overwrite a newer disable or edit.
  const thresholds = () => ({ ...DEFAULT_GATE, maxFpr: config.skillRouting?.maxFpr ?? DEFAULT_GATE.maxFpr, minP1: config.skillRouting?.minP1 ?? DEFAULT_GATE.minP1 })
  // config skillRouting.enabled: false always wins; 	rue does not skip the eval gate (it still needs op=enable).
  const routingOn = () => (config.skillRouting?.enabled === false ? false : loadState().skillRouting.enabled)
  const catalogs = new Map() // repo key → catalog
  const repoKey = (repo) => (repo ? (process.platform === 'win32' ? resolvePath(repo).toLowerCase() : resolvePath(repo)) : '')
  async function skillState(repo, fresh) {
    const key = repoKey(repo)
    let cat = catalogs.get(key)
    if (fresh || !cat) {
      cat = (await discoverInto({}, { ctx: { skills: svc.skills }, repo })).catalog
      catalogs.set(key, cat)
    }
    const st = loadState()
    st.catalog = cat
    return st
  }
  const updateState = (fn) => { const s = loadState(); fn(s); saveState(s) }
  const hashOf = (st) => skillSetHash(activeSkills(st), st.words)
  const evalView = (e) => (e ? { at: e.at, size: e.size, p1: e.on.p1, p3: e.on.p3, r3: e.on.r3, fpr: e.on.fpr, tokens: e.on.tokens } : null)

  async function skillsOp(args, session) {
    const repo = cwdOf(session)
    const fresh = ['eval', 'enable', 'regenerate', 'status'].includes(args.op)
    const st = await skillState(repo, fresh)
    const known = (st.catalog?.skills ?? []).some((s) => s.name === args.name)
    switch (args.op) {
      case 'list': {
        const rows = (st.catalog?.skills ?? []).map((s) => {
          const on = activeSkills(st).includes(s)
          const w = st.words[s.name]?.length ? ` words: ${st.words[s.name].join(', ')}` : ''
          return `${on ? 'on ' : 'off'} ${s.name}${s.flags.length ? `  FLAGGED (${s.flags.join(', ')}), off unless you turn it on` : ''}${w}`
        })
        return rows.length ? rows.join('\n') : 'No skills found.'
      }
      case 'on': case 'off': {
        if (!known) return `unknown skill "${args.name ?? ''}" (op=list shows them)`
        updateState((s) => { s.enabled[args.name] = args.op === 'on' })
        return `${args.name} is ${args.op}. Run op=eval again: the saved eval no longer covers this skill set.`
      }
      case 'words_add': case 'words_remove': {
        if (!known) return `unknown skill "${args.name ?? ''}" (op=list shows them)`
        const ws = parseWords(args.words)
        if (!ws.length) return `${args.op} needs words (comma separated)`
        let cur
        updateState((s) => {
          cur = new Set(s.words[args.name] ?? [])
          for (const w of ws) { if (args.op === 'words_add') cur.add(w); else cur.delete(w) }
          if (cur.size) s.words[args.name] = [...cur]; else delete s.words[args.name]
        })
        return `${args.name} trigger words: ${[...cur].join(', ') || '(none)'}. Run op=eval again.`
      }
      case 'regenerate': {
        const { skills, duplicates } = st.catalog
        return `Found ${skills.length} skills, ${skills.filter((s) => s.flags.length).length} flagged.${duplicates.length ? `\nDuplicates: ${duplicates.map((d) => `${d.name} (${d.paths.join(' | ')})`).join('; ')}` : ''}`
      }
      case 'status': {
        const { skills, duplicates } = st.catalog
        const flagged = skills.filter((s) => s.flags.length)
        const t = thresholds()
        const stale = st.lastEval && st.lastEval.skillSetHash !== hashOf(st)
        return [
          `Skills: ${skills.length} found, ${activeSkills(st).length} active, ${flagged.length} flagged${flagged.length ? ` (${flagged.map((s) => s.name).join(', ')})` : ''}${duplicates.length ? `, ${duplicates.length} duplicate name(s)` : ''}.`,
          `Interactive hint listener: ${routingOn() ? 'ON' : config.skillRouting?.enabled === false ? 'off (forced off by config skillRouting.enabled=false)' : 'off'} (gate: no-match FPR <= ${t.maxFpr}, P@1 >= ${t.minP1}).`,
          describeEval(st.lastEval) + (stale ? '\nNote: the skills or trigger words changed since that eval; run op=eval again.' : ''),
        ].join('\n')
      }
      case 'suggest': {
        if (!args.text) return 'suggest needs text'
        return JSON.stringify(suggest(args.text, { skills: activeSkills(st), words: st.words }), null, 2)
      }
      case 'eval': {
        if (!args.path) return 'eval needs path=<corpus.json>'
        const file = resolvePath(repo, args.path)
        let corpus
        try { corpus = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { return `cannot read the corpus ${file}: ${e.message}` }
        let result
        try { result = evaluate(corpus, activeSkills(st), st.words) } catch (e) { return `bad corpus ${file}: ${e.message}` }
        const saved = savedEval(result, { path: file, skillSetHash: hashOf(st) })
        updateState((s) => { s.lastEval = saved })
        return formatEval(result, file)
      }
      case 'enable': {
        const g = gate(st, hashOf(st), thresholds())
        if (!g.ok && args.force !== true) return `Not enabled: ${g.reason}. (force=true overrides.)`
        updateState((s) => { s.skillRouting.enabled = true })
        return g.ok ? 'Skill hints on for every human turn (first step only, at most 3, never repeated in a session).' : `Skill hints forced on although the gate refused: ${g.reason}.`
      }
      case 'disable': {
        updateState((s) => { s.skillRouting.enabled = false })
        return 'Skill hints off.'
      }
      default: return `unknown op "${args.op ?? ''}": list, on, off, words_add, words_remove, regenerate, status, suggest, eval, enable, disable`
    }
  }

  // The per-turn hint: first step of a human turn only, only when enabled. The hint rides in the step's own messages
  // (agent.steer during pre-step would reach the step AFTER this one).
  const hinted = new Map() // sessionId → skill names already hinted
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      if (payload.step !== 1 || !routingOn()) return next()
      const session = payload.agent?.session
      const h = session?.header
      if (!h || h.origin === 'subagent' || (h.delegationDepth ?? 0) > 0) return next()
      const human = payload.messages.at(-1) // a loop steer or a run-finished message is not a human turn
      if (human?.source?.kind !== 'user') return next()
      const text = (human.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      if (!text) return next()
      const st = await skillState(cwdOf(session))
      const seen = hinted.get(session.id) ?? new Set()
      hinted.set(session.id, seen)
      const out = formatHint(suggest(text, { skills: activeSkills(st), words: st.words, seen }).hints)
      const decision = await next()
      if (!out || decision.kind !== 'enter') return decision
      return { ...decision, messages: [...decision.messages, createUserMessage({ content: TOOL_TEXT(out), source: { kind: 'ardhan', reason: 'skill-hint' } })] }
    } catch (error) {
      ctx.logger?.warn?.(`ardhan skills: ${error?.stack ?? error}`)
      return next()
    }
  })

  // ------------------------------------------------------------ the ardhan tool
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'ardhan',
    description: [
      'Ardhan, the user\'s engineering assistant. Use it for any non-trivial code change the user asks for ("/ardhan <goal>").',
      'Flow: action=plan (goal) → show the spec to the user and wait → when the user answers yes in their own message, action=approve → action=start runs implement→checks→review→repair in its own worktree in the background → action=status to report.',
      'When READY: action=ship_preview, show it, wait for the user\'s yes, then action=ship pushes, writes the full MR description, adds the reviewer and marks the MR ready. Never approve or ship on your own: only right after the user\'s own message says yes (the tool verifies this).',
      'Other actions: check (run the checks on the current repo now), stop, clean (delete finished runs\' worktrees; a merged run\'s own branch is deleted on origin and locally, other branches stay), models (show role → model), models_sync (list newer models to allow).',
      'skills: the skill router. op = list | on | off (name) | words_add | words_remove (name, words) | regenerate | status | suggest (text) | eval (path=<corpus.json>) | enable | disable (force=true overrides the eval gate).',
    ].join(' '),
    parameters: {
      action: { type: 'string', required: true, enum: ['plan', 'approve', 'start', 'status', 'check', 'ship_preview', 'ship', 'stop', 'clean', 'models', 'models_sync', 'skills'] },
      op: { type: 'string', description: 'skills: the operation (list, on, off, words_add, words_remove, regenerate, status, suggest, eval, enable, disable)' },
      name: { type: 'string', description: 'skills on/off/words_*: the skill name' },
      words: { type: 'string', description: 'skills words_add/words_remove: comma-separated trigger words' },
      text: { type: 'string', description: 'skills suggest: the prompt to route' },
      path: { type: 'string', description: 'skills eval: the corpus JSON file (relative to the working directory)' },
      force: { type: 'boolean', description: 'skills enable: turn the hint on although the eval gate refuses' },
      goal: { type: 'string', description: 'plan: what the user wants, in their words' },
      run_id: { type: 'string', description: 'which run (default: the newest active run of this session)' },
      reviewer: { type: 'string', description: 'ship_preview / ship: the reviewer login, when ship_preview found none or the user names another' },
      no_reviewer: { type: 'boolean', description: 'ship_preview / ship: mark the MR ready with no reviewer (a solo repo); saved as mr.reviewer none. Not together with reviewer' },
      skip_plan: { type: 'boolean', description: 'plan: true for a small, clear change; the goal is used as the spec' },
    },
    async execute(args, exec) {
      const agent = exec.agent
      const session = agent?.session
      if (!session) return 'ardhan needs an agent session'
      const events = session.snapshotEvents?.() ?? []
      const pick = () => (args.run_id ? store.get(args.run_id) : store.activeFor(session.id))
      switch (args.action) {
        case 'skills': return skillsOp(args, session)
        case 'models': {
          rtkCheckedAt = 0
          await findRtk()
          await refreshCatalog()
          const r = roles()
          return Object.entries(r).map(([role, x]) => `${role.padEnd(20)} ${x.error ? `✗ ${x.error}` : `${x.provider}/${x.model} · effort ${DEFAULT_EFFORT[role] ?? 'default'}${x.newer ? `  (newer: ${x.newer} — run models_sync)` : ''}`}  [${DEFAULT_ROLES[role] ?? config.roles?.[role]}]`).join('\n')
            + `\nrtk: ${rtkVersion ? `${rtkVersion} (${rtkExe}), ~${rtkSaved} tokens saved since start` : `not found — tried:\n  ${rtkTried.join('\n  ')}`}`
            + (allowed ? '' : '\n(note: subagent model selection is off; every role will use the session\'s own model)')
        }
        case 'models_sync': {
          await refreshCatalog()
          const add = syncRoutes(catalog, allowed, config.roles)
          if (!add.length) return 'All role models are already allowed for subagents.'
          return `Newer models to allow for subagents (Settings → Subagent, or run node install.mjs --sync-models):\n${add.map((r) => `- ${r.provider}/${r.model}`).join('\n')}`
        }
        case 'plan': {
          if (!args.goal) return 'plan needs goal'
          const repo = await toplevel(run, cwdOf(session))
          if (!repo) return `${cwdOf(session)} is not inside a git repository`
          await refreshCatalog()
          const r = store.save(newRun(store, { sessionId: session.id, repo, goal: args.goal }))
          if (args.skip_plan) {
            const text = `# ${args.goal.split('\n')[0].slice(0, 80)}\n## Goal\n${args.goal}\n## Acceptance criteria\n- [ ] AC1: the goal above works and is covered by a test\n## Scope\n- In: what the goal needs\n`
            store.update(r.id, (x) => { x.stage = 'approve'; x.spec = { title: args.goal.slice(0, 80), text, sha256: sha256(text) }; x.criteria = parseCriteria(text) })
          } else {
            await engine.plan(r.id, agent, exec.signal)
          }
          const fresh = store.get(r.id)
          store.update(r.id, (x) => { x.specShownAtSeq = session.seq })
          return `Run ${r.id} — spec ready (sha ${fresh.spec.sha256.slice(0, 12)}). Show this spec to the user exactly, then ask "Approve and start?" and wait for their answer:\n\n${fresh.spec.text}`
        }
        case 'approve': {
          const r = pick()
          if (!r?.spec) return 'No spec waiting for approval. Use action=plan first.'
          const v = verifyApproval(events, r.specShownAtSeq)
          if (!v.ok) return `Not approved: ${v.reason}. Ask the user.`
          engine.approveSpec(r.id, { sha256: r.spec.sha256, quote: v.quote, at: Date.now(), seq: v.seq })
          return `Approved by the user ("${v.quote}"). Now call action=start.`
        }
        case 'start': {
          const r = pick()
          if (!r) return 'No run. Use action=plan first.'
          if (!r.approval || r.approval.sha256 !== r.spec?.sha256) return 'The spec is not approved (or changed since). Ask the user to approve it first.'
          if (engine.active.has(r.id)) return `Run ${r.id} is already running.`
          if (!svc.subagents) return 'Subagents are not available in this profile.'
          await refreshCatalog()
          if (!r.worktree) store.update(r.id, (x) => { x.wtInRepo = confined(session) })
          let release // the run's lock, as the command line takes it: held to the end, so no other process resumes it or frees its worktree
          try { release = lockRun(r.id) } catch (e) { return String(e.message) }
          parents.set(r.id, agent)
          engine.execute(r.id, agent).finally(release).then((done) => {
            const msg = done.stage === 'ready'
              ? `[ardhan] Run ${r.id} is READY: checks passed and the review is clear. Tell the user, then offer /ardhan ship.`
              : waitsOnMainChat(done)
                ? `[ardhan] Run ${r.id} finished and waits on you: ${WAITS_ON_MAIN_CHAT(done)}. Do that now, then tell the user.`
                : `[ardhan] Run ${r.id} stopped: ${done.blocked?.reason} — ${String(done.blocked?.detail ?? '').slice(0, 600)}.${done.blocked?.state ? ` ${done.blocked.state}` : ''} Tell the user what happened and what is needed.`
            try { agent.followup(createUserMessage({ content: TOOL_TEXT(msg), source: { kind: 'ardhan', reason: 'run-finished' } })) } catch { /* session gone */ }
          })
          return `Run ${r.id} started in its own worktree. Watch it live in the Ardhan sidebar tab. I will report back when it finishes; the user can keep chatting meanwhile.`
        }
        case 'status': {
          const r = pick() ?? store.list(1)[0]
          if (!r) return 'No runs yet.'
          const s = summary(r)
          const agents = r.agents.slice(-5).map((a) => `  ${a.role} on ${a.model}${a.effort ? ` (${a.effort} effort)` : ''}: ${a.status}${a.activity ? ` (${a.activity})` : ''}`).join('\n')
          return `Run ${s.id} — ${s.stage}${s.round ? `, round ${s.round}` : ''}${s.blocked ? ` — ${s.blocked.reason}: ${s.blocked.detail}` : ''}\n${agents}\nchecks: ${Object.entries(r.checks).map(([n, c]) => `${n} ${c.status}`).join(', ') || '-'}\ntokens: ${r.usage.input + r.usage.output}`
        }
        case 'check': {
          const repo = await toplevel(run, cwdOf(session))
          if (!repo) return 'not in a git repository'
          const st = loopState.get(session.id) ?? { repo }
          st.repo = repo
          // A manual check covers everything uncommitted since HEAD (not "since this prompt").
          st.base = { baseHead: await head(run, repo), pre: {}, fp: 'force' }
          st.lastFp = undefined
          loopState.set(session.id, st)
          const res = await evaluateStop({ run, repo, state: st, signal: exec.signal, compress: loopCompress(repo), onEvent: (e) => store.emit({ ...e, sessionId: session.id }),
            review: svc.subagents ? (p) => loopReview(agent, p) : undefined })
          const { checks, source } = detectChecks(repo)
          return `${res.outcome.toUpperCase()}${res.reason ? `: ${res.reason}` : ''} (checks from ${source}: ${checks.map((c) => c.name).join(', ') || 'none'})${res.steer ? `\n\n${res.steer}` : ''}`
        }
        case 'ship_preview': {
          const r = pick()
          if (!r) return 'No run.'
          const p = await engine.shipPreview(r.id, { reviewer: args.reviewer, noReviewer: args.no_reviewer })
          store.update(r.id, (x) => { x.shipShownAtSeq = session.seq })
          shipShown.set(`${session.id}:${r.id}`, p.id) // this session's yes is for this preview only
          // no reviewer: a yes could only fail, so none is asked for until the user named a login
          const ask = p.reviewer || p.noReviewer ? 'Show this to the user and ask "Mark the MR ready?":' : 'No reviewer was found, so do not ask for a yes yet: ask the user for the reviewer\'s login (or whether the MR needs none), call action=ship_preview again with reviewer=<login> or no_reviewer=true, show that and ask "Mark the MR ready?". Show this to the user:'
          return `${ask}\n\nBranch: ${p.branch} → ${p.remote ?? '(no remote)'}\nTitle: ${p.title}\n${reviewerLine(p)}\n${descriptionLine(p)}\n${proofWarning(p, join(proofDir(r.id), 'mr-section.md'))}\n\nCommits:\n${p.commits}\n\nFiles:\n${p.stat}\n\nMR description:\n${p.body}`
        }
        case 'ship': {
          const r = pick()
          if (!r?.shipPreview) return 'Use action=ship_preview first and show it to the user.'
          const v = verifyApproval(events, r.shipShownAtSeq)
          if (!v.ok) return `Not shipped: ${v.reason}. Ask the user.`
          const done = await engine.ship(r.id, { head: r.shipPreview.head, preview: shipShown.get(`${session.id}:${r.id}`), quote: v.quote }, { reviewer: args.reviewer, noReviewer: args.no_reviewer })
          return `Shipped (approved by the user: "${v.quote}"): ${done.ship.prUrl ?? done.worktree.branch}`
        }
        case 'stop': {
          const r = pick()
          if (!r) return 'No active run.'
          engine.cancel(r.id)
          if (!engine.active.has(r.id)) store.update(r.id, (x) => { x.stage = 'cancelled' })
          return `Stopping run ${r.id}. Its worktree is kept: ${r.worktree?.path ?? '(none yet)'} (action=clean removes finished worktrees)`
        }
        case 'clean': {
          // Finished runs (shipped, stopped, blocked) of this repo: the same clean as `ardhan clean`.
          const repo = await toplevel(run, cwdOf(session))
          return (await engine.cleanFinished({ repo })).join('\n') || 'No finished worktrees to clean.'
        }
        default: return `unknown action ${args.action}`
      }
    },
  })), 'agent-ardhan: ardhan tool')

  // ------------------------------------------------------------ /ardhan command
  ctx.inject(['commands'], (cctx) => {
    cctx.effect(() => cctx.get('commands').register({
      name: 'ardhan',
      description: 'Ardhan: plan, build, check and ship a change (try: /ardhan add budget alerts)',
      input: { hint: '<goal> | go | status | check | ship | stop | clean | models' },
      handler: ({ agent, rawInput }) => {
        const input = rawInput.trim()
        const [verb, ...rest] = input.split(/\s+/)
        const v = (verb || '').toLowerCase()
        let instruction
        if (!input || v === 'help') {
          return { kind: 'success', text: 'Ardhan commands:\n/ardhan <what you want> — plan it, you approve, Ardhan builds and checks it\n/ardhan plan <goal> — only plan\n/ardhan go — approve the spec and start\n/ardhan status — what is running\n/ardhan check — check the current change now\n/ardhan ship — preview, then push after your yes\n/ardhan stop — stop the run\n/ardhan clean — delete finished worktrees (a merged run\'s own branch is deleted on origin and locally, other branches stay)\n/ardhan models — which model does what' }
        }
        if (v === 'status' || v === 'models') instruction = `Call the ardhan tool with action=${v} and show me the result.`
        else if (v === 'check') instruction = 'Call the ardhan tool with action=check and report the result plainly.'
        else if (v === 'go' || v === 'approve' || v === 'yes') instruction = 'I approve the spec you showed me. Call the ardhan tool with action=approve, then action=start.'
        else if (v === 'ship') instruction = rest.join(' ').match(/^(it|now|yes)?$/i) && rest.length
          ? 'Yes, push it. Call the ardhan tool with action=ship.'
          : 'Call the ardhan tool with action=ship_preview, show me the preview, and wait for my yes.'
        else if (v === 'stop') instruction = 'Call the ardhan tool with action=stop.'
        else if (v === 'clean') instruction = 'Call the ardhan tool with action=clean and show me the result.'
        else if (v === 'plan') instruction = `Plan this with the ardhan tool (action=plan, goal below), show me the spec, and wait for my approval:\n${rest.join(' ')}`
        else instruction = `Use the ardhan tool for this goal. If it is a small, clear change (one or two files, no design choices), call action=plan with skip_plan=true; otherwise action=plan. Show me the spec and wait for my approval. Goal:\n${input}`
        agent.followup(createUserMessage({ content: TOOL_TEXT(instruction), source: { kind: 'user' } }))
        return { kind: 'success' }
      },
    }), 'agent-ardhan: /ardhan command')
  })

  // ------------------------------------------------------------ live API for the sidebar tab
  const handlers = {
    state: async () => {
      await findRtk()
      const runs = store.list(20).map(summary)
      const roleView = Object.fromEntries(Object.entries(roles()).map(([k, v]) => [k, v.error ? { error: v.error } : { provider: v.provider, model: v.model, effort: DEFAULT_EFFORT[k] ?? null, newer: v.newer }]))
      const style = styleFor()
      const sk = await skillState().catch(() => loadState())
      const list = sk.catalog?.skills ?? []
      const skills = { count: list.length, flagged: list.filter((s) => s.flags.length).map((s) => ({ name: s.name, flags: s.flags })), enabled: routingOn(), lastEval: evalView(sk.lastEval) }
      return { skills, runs, events: store.since(0).slice(-200), seq: store.seq, roles: roleView,
        style: { rtk: style.rtk ? rtkVersion : null, caveman: style.caveman, ponytail: style.ponytail, rtkSaved }, loop: [...loopState.entries()].map(([sid, s]) => ({ sessionId: sid, repo: s.repo, rounds: s.rounds, last: s.lastResult })) }
    },
    events: async ({ after = 0 } = {}) => ({ seq: store.seq, events: store.since(Number(after) || 0).slice(-500) }),
    run: async ({ id }) => store.get(id) ?? null,
    reportUsage: async ({ claude, codex } = {}) => {
      usageCache = { at: Date.now(), claude: claude ?? usageCache.claude, codex: codex ?? usageCache.codex }
      return { ok: true }
    },
  }
  ctx.inject(['connection'], (cctx) => {
    const connection = cctx.get('connection')
    for (const [endpoint, handler] of Object.entries(handlers)) {
      const method = `ardhan.${endpoint}`
      cctx.effect(() => connection.fetch.register({
        path: `/api/${method}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try { body = await request.json() } catch { return new Response('body is not JSON', { status: 400 }) }
          let result
          try { result = { ok: true, value: await handler(body?.payload ?? {}) } } catch (e) { result = { ok: false, error: { code: 'ardhan/error', message: String(e?.message ?? e), details: {} } } }
          return Response.json({ type: 'server-response', rpcId: body?.rpcId ?? 'x', result })
        },
      }), `agent-ardhan: /api/${method}`)
    }
  })

  refreshCatalog().catch(() => {})
}
