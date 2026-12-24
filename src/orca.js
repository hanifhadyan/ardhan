// Orca task cards (opt-in: `"orca": true` in config.json). For a run's worktree: one card (name, comment, board
// status) and one progress tab (`ardhan follow`). The main chat that planned and started the run owns every question for
// the user and the real test: Orca opens no chat of its own and writes no brief.
// The run's MR and ticket are linked to its workspace, the run worktree is a child of the repo's worktree and each
// `-tN` task worktree a child of the run's, with a card of its own. `clean` closes the run's tabs first (`close`), unless it
// runs inside the run's own worktree: then it closes nothing. A removal that fails after the tabs were
// closed puts the card back to needs-you (`kept`). A run whose worktree is removed or missing gets no call at all.
// Orca only shows the run: a call never changes the run's stage or outcome, and the engine never awaits one (but
// `close`). Every failure is one plain note on the run (the first only), naming the fix; an unknown worktree (`selector_not_found`)
// is noted only when `orca repo show` says `hide` (else Orca has just not seen it yet). Ardhan never changes Orca's settings.
// State lives in `run.orca = { card, terminal, terminalAsked, warned,
// parent, mr, ticket, tasks: { [id]: { parent, card } } }`; a link is stored only once Orca answered, so a failed one is retried.
import { existsSync, realpathSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { orcaCli } from './tracker-orca.js'
import { parseMrRef } from './forge.js'
import { safeRun, why } from './board.js'
import { statusView } from './status.js'
import { waitsOnMainChat } from './follow.js'

const CALL_MS = 10_000
const ARDHAN = fileURLToPath(new URL('../bin/ardhan.mjs', import.meta.url))
const WAITING = ['ready', 'ship', 'blocked', 'paused']
// stage → the `worktree set` flags for the board status. `approve` has no card: its worktree does not exist yet.
const STATUS = {
  plan: ['in-progress'], implement: ['in-progress'], checks: ['in-progress'], review: ['in-progress'], repair: ['in-progress'],
  ready: ['needs-you', '--unread'], ship: ['needs-you', '--unread'], blocked: ['needs-you', '--unread'], paused: ['needs-you', '--unread'],
  done: ['completed', '--read'], cancelled: ['completed'],
}
const FIX = {
  missing: 'install orca-ide or set ORCA_CLI_COMMAND',
  down: 'start Orca',
}

const handleOf = (out) => out?.result?.terminal?.handle ?? out?.result?.handle ?? 'created'
const shellWord = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`)

const real = (p) => { try { return realpathSync(p) } catch { return resolve(p) } }
/**
 * True when this process runs inside `path` (the run's worktree): the cwd is the path or a folder in it, or the path part of
 * ORCA_WORKTREE_ID (`<uuid>::<path>`, set by Orca in a terminal tab it opens there) is the path: a chat or tab inside the run's worktree.
 */
export function inside(path) {
  const wt = real(path)
  const cwd = (() => { try { return real(process.cwd()) } catch { return null } })() // the cwd may be deleted
  const tab = process.env.ORCA_WORKTREE_ID?.split('::').pop()
  return (cwd !== null && (cwd === wt || cwd.startsWith(wt.endsWith(sep) ? wt : wt + sep))) || (Boolean(tab) && real(tab) === wt)
}

/** The card of a run: the board status flags, the name (ticket key + title) and the one-line comment. */
function cardOf(run) {
  const lines = statusView(safeRun(run)) // no Bash command or search text: it can hold a token
  const t = run.ticket && typeof run.ticket === 'object' ? run.ticket : {}
  const title = run.spec?.title ?? run.goal.split('\n')[0]
  const name = [t.key ?? (t.number ? `#${t.number}` : ''), title].filter(Boolean).join(' ').slice(0, 60)
  const now = lines[0].replace(/^▶ NOW\s+/, '').split(' · ').filter((s) => !/^(\d+m\d{2}|\d+)s$/.test(s)).join(' · ') // no clock: the comment only changes with the stage
  const step = /step \d+ of \d+(?: \(\+\d+ repair\))?/.exec(lines[1])?.[0]
  const comment = WAITING.includes(run.stage) || waitsOnMainChat(run)
    ? `${why(run)} · ${lines.at(-1)}`
    : ['plan', 'implement', 'checks', 'review', 'repair'].includes(run.stage) ? [now, step, `round ${run.round ?? 1}`].filter(Boolean).join(' · ') : now
  return { name, comment: comment.slice(0, 300), status: (waitsOnMainChat(run) ? STATUS.ready : STATUS[run.stage])?.join(' ') } // a wait on the main chat is needs-you, though its stage is `review`
}

/** One orca call through the runner `run`. → { out } or { kind: 'missing' | 'notfound' | 'down', uncertain }. `uncertain`: no answer, so the call may have worked. `notfound`: Orca does not know the worktree (hidden, or not seen yet). Never throws. */
async function orcaCall(run, argv, callMs) {
  let r
  let timer
  const stop = new AbortController()
  // At the timeout the abort makes the runner kill the whole process group (SIGTERM, then SIGKILL), so a CLI that ignores
  // SIGTERM cannot outlive the call. The race is only a backstop after that kill, so the run's queue never stalls.
  timer = setTimeout(() => stop.abort(), callMs)
  timer.unref()
  let backstop
  const late = new Promise((resolve) => { backstop = setTimeout(() => resolve({ code: 124, stdout: '', stderr: 'timed out' }), callMs + 6000); backstop.unref() })
  try { r = await Promise.race([run([orcaCli(), ...argv, '--json'], { timeoutMs: callMs, signal: stop.signal }), late]) } catch { return { kind: 'missing' } } finally { clearTimeout(timer); clearTimeout(backstop) }
  if (r.code === 127) return { kind: 'missing' } // both runners answer 127 when the program cannot start (ENOENT)
  let out
  try { out = JSON.parse(r.stdout) } catch { /* not JSON: Orca did not answer */ }
  if (out?.ok === true) return { out }
  return { kind: out?.error?.code === 'selector_not_found' ? 'notfound' : 'down', uncertain: !out }
}

/** The repo's `externalWorktreeVisibility` (`hide`, `show`, `inherit`), or undefined when Orca did not answer. Read-only. */
async function repoVisibility(run, repo, callMs) {
  const r = await orcaCall(run, ['repo', 'show', '--repo', `path:${repo}`], callMs)
  return r.out?.result?.repo?.externalWorktreeVisibility
}

/**
 * One line when Orca hides external worktrees for `repo` (so the run's worktree would not show there), else null: also
 * `show`, `inherit` (the global default is not resolved), any failure, and `config.orca` off (no call then). Read-only:
 * it never sets the repo and never notes (at plan time no run card exists yet).
 */
export async function orcaHiddenWarning({ config, run, repo, callMs = CALL_MS }) {
  if (config?.orca !== true || !repo) return null
  if (await repoVisibility(run, repo, callMs) !== 'hide') return null
  return `Orca hides external worktrees for ${basename(repo)}, so this run's card and tabs will not show there. Fix: in Orca, show external worktrees for ${basename(repo)}, or run: orca repo set --repo path:${repo} --external-worktree-visibility show`
}

/**
 * The engine's `orca` hook, or null when `config.orca` is not `true` (zero Orca calls then). `run` is the runner
 * (`this.d.run`). The hook `(record) => Promise` queues the run's work behind the run's earlier work, so two
 * quick stage changes cannot both open a tab; it never rejects. The engine also passes the stage before the
 * change; it is ignored. `hook.close(record)` closes the run's tabs and
 * completes its card (queued behind the same work; nothing when run inside the run's own worktree); `hook.closeTasks(record)` does the
 * same for each task worktree and leaves the run's own tabs and card alone (ship); `hook.kept(record, text)`
 * sets the card back to needs-you with `text` as the comment (a removal failed); none of them rejects.
 */
export function orcaCards({ config, run, store, callMs = CALL_MS }) {
  if (config?.orca !== true) return null
  const tails = new Map() // run id → the last queued job
  const call = (argv) => orcaCall(run, argv, callMs)

  const patch = (id, fields) => store.update(id, (r) => { r.orca = { ...r.orca, ...fields } })

  /**
   * The first failure of a run becomes one note; later ones are silent. `notfound` also happens while Orca has not yet seen
   * a new worktree, so it is noted as hidden only when the repo setting really is `hide` (one `repo show` read, only until warned).
   */
  async function fail(record, kind) {
    const fresh = store.get(record.id)
    if (!fresh || fresh.orca?.warned) return
    if (kind === 'notfound' && (!record.repo || await repoVisibility(run, record.repo, callMs) !== 'hide')) return
    const text = `Orca cards: ${kind === 'notfound' ? `in Orca, show external worktrees for ${basename(record.repo)}` : FIX[kind]}`
    store.update(record.id, (r) => { r.orca = { ...r.orca, warned: true }; r.notes.push({ at: Date.now(), text }) })
    store.emit({ type: 'note', runId: record.id, text })
  }

  async function job(record) {
    const id = record.id
    const wt = `path:${record.worktree.path}`
    const state = () => store.get(id)?.orca ?? {}
    // ship removes the worktree right after its `done` stage: Orca no longer has it, so every call would fail and note
    const gone = () => { const w = store.get(id)?.worktree; return !w?.path || w.removed || !existsSync(w.path) }
    if (!store.get(id) || gone()) return

    if (!state().terminal) {
      // The request is stored before the call: Orca has no idempotency key, so a lost reply (the tab may exist) is
      // reconciled with the worktree's terminal list instead of creating a second tab.
      let go = true
      if (state().terminalAsked) {
        const l = await call(['terminal', 'list', '--worktree', wt])
        // The list rows may carry only a handle and the shell's own title (never ours): match the stored handle, or the
        // command or preview text holding the run id. An old `hermes chat` needs-you tab (older installs) holds the id too: it is not the progress tab.
        const isMine = (t) => t.handle === state().terminal || (`${t.command ?? ''}\n${t.preview ?? ''}`.includes(id) && !/hermes chat|waits for the user/.test(`${t.command ?? ''}\n${t.preview ?? ''}`))
        const rows = l.out?.result?.terminals ?? []
        let mine = rows.find(isMine)
        // Still nothing: read each tab's output; the progress tab shows the `follow <RUN>` command it runs.
        let unread // a tab that could not be read may be the progress tab: creating now could open a second one
        for (const t of mine || !l.out ? [] : rows) {
          if (!t.handle) continue
          const r = await call(['terminal', 'read', '--terminal', t.handle])
          if (!r.out) { unread ??= r.kind; continue }
          const tail = String(r.out.result?.terminal?.tail ?? '')
          if (tail.includes(`follow ${id}`) && !/hermes chat/.test(tail)) { mine = t; break }
        }
        if (mine) { patch(id, { terminal: mine.handle ?? 'created' }); go = false } else if (!l.out || unread) { await fail(record, l.out ? unread : l.kind); go = false } // the request stays stored: the next hook reconciles again
      }
      if (go) {
        patch(id, { terminalAsked: Date.now() })
        const r = await call(['terminal', 'create', '--worktree', wt, '--title', `Ardhan ${id}`, '--command', `node ${shellWord(ARDHAN)} follow ${id} --every 600`])
        if (r.out) patch(id, { terminal: handleOf(r.out) }) // anything stored: a tab is never opened twice
        else { if (!r.uncertain) patch(id, { terminalAsked: undefined }); await fail(record, r.kind) } // refused or not started: no tab exists
      }
    }

    const card = cardOf(store.get(id) ?? record) // the run as it is now: steps may have started since the stage changed
    if (card.status && JSON.stringify(card) !== JSON.stringify(state().card)) {
      const r = await call(['worktree', 'set', '--worktree', wt, '--display-name', card.name, '--comment', card.comment, '--workspace-status', ...card.status.split(' ')])
      if (r.out) patch(id, { card })
      else await fail(record, r.kind)
    }

    if (!gone()) await links(record, wt) // the awaited calls above gave a removal time to land
  }

  /** `worktree set` for `path`, with `flags`. → true when Orca answered; a failure is the run's one note. */
  async function set(record, path, flags) {
    const r = await call(['worktree', 'set', '--worktree', `path:${path}`, ...flags])
    if (!r.out) await fail(record, r.kind)
    return Boolean(r.out)
  }

  /**
   * The lineage, the MR and ticket links and the task cards: each is guarded by a stored value and stored only after Orca
   * answered, so a failed one is tried again by the next hook and never blocks the others.
   */
  async function links(record, wt) {
    const id = record.id
    const path = record.worktree.path
    const now = () => store.get(id) ?? record
    const stored = () => store.get(id)?.orca ?? {}
    if (record.repo && stored().parent !== record.repo && await set(record, path, ['--parent-worktree', `path:${record.repo}`])) patch(id, { parent: record.repo })

    const mr = now().mr
    if (mr?.url && stored().mr !== mr.url) {
      const n = mr.adopted?.iid ?? parseMrRef(mr.url).iid
      const flags = mr.forge === 'gitlab' ? ['--gitlab-mr', mr.url] : mr.forge === 'github' && n ? ['--pr', String(n)] : null
      if (flags && await set(record, path, flags)) patch(id, { mr: mr.url })
    }

    const t = now().ticket
    if (t && typeof t === 'object' && t.url && stored().ticket !== t.url) {
      let done = false
      if (t.kind === 'gitlab') done = await set(record, path, ['--gitlab-issue', t.url])
      else if (t.kind === 'github' && t.number) done = await set(record, path, ['--issue', String(t.number)])
      else if (['plane', 'trello', 'jira'].includes(t.kind)) {
        const r = await call(['reference', 'add', t.url, '--worktree', wt])
        if (r.out) done = true
        else await fail(record, r.kind)
      }
      if (done) patch(id, { ticket: t.url })
    }

    for (const task of now().tasks ?? []) {
      const tw = task.worktree
      if (!tw?.path || tw.removed) continue
      const own = () => stored().tasks?.[task.id] ?? {}
      const keep = (fields) => patch(id, { tasks: { ...stored().tasks, [task.id]: { ...own(), ...fields } } })
      if (own().parent !== path && await set(record, tw.path, ['--parent-worktree', wt])) keep({ parent: path })
      const state = task.state ?? 'pending'
      const card = {
        name: `${task.id} ${task.title ?? ''}`.trim().slice(0, 60),
        comment: (state === 'blocked' && task.blocked?.reason ? `${state}: ${task.blocked.reason}` : state).slice(0, 300),
        status: state === 'merged' ? 'completed' : state === 'blocked' ? 'needs-you' : 'in-progress',
      }
      if (JSON.stringify(card) !== JSON.stringify(own().card) && await set(record, tw.path, ['--display-name', card.name, '--comment', card.comment, '--workspace-status', card.status])) keep({ card })
    }
  }

  /**
   * Close the run's tabs, then complete its card. The second call is skipped when the first got no answer (Orca is down or hides the worktree).
   * Inside the run's own worktree (a chat running `clean` there) nothing is closed: `terminal close --all` would kill that chat too.
   * shortcut: its sibling tabs stay open too; closing them one by one needs `terminal list` and our own handle, when it matters.
   */
  async function closeJob(record) {
    if (inside(record.worktree.path)) return
    await closeAt(record, record.worktree.path)
  }

  /** `terminal close --all` in the worktree at `path`, then its card completed; the card call is skipped when the close got no answer. */
  async function closeAt(record, path) {
    const wt = `path:${path}`
    const t = await call(['terminal', 'close', '--worktree', wt, '--all'])
    if (!t.out) { await fail(record, t.kind); return }
    const c = await call(['worktree', 'set', '--worktree', wt, '--workspace-status', 'completed', '--read'])
    if (!c.out) await fail(record, c.kind)
  }

  /** Ship removes the `-tN` task worktrees and keeps the run's own: close each task worktree's tabs and complete its card, the run's not. */
  async function closeTasksJob(record) {
    for (const task of record.tasks ?? []) if (task.worktree?.path && !task.worktree.removed) await closeAt(record, task.worktree.path)
  }

  /** A removal failed after the tabs were closed: the worktree stays, so its card goes back to needs-you with `text` as the comment. */
  async function keptJob(record, text) {
    const card = { ...cardOf(store.get(record.id) ?? record), comment: text.slice(0, 300), status: 'needs-you --unread' }
    if (await set(record, record.worktree.path, ['--display-name', card.name, '--comment', card.comment, '--workspace-status', 'needs-you', '--unread'])) patch(record.id, { card })
  }

  const enqueue = (record, work) => {
    if (!record?.worktree?.path) return Promise.resolve()
    const p = (tails.get(record.id) ?? Promise.resolve()).then(work).catch(() => {}) // a card never breaks a run
    tails.set(record.id, p)
    p.then(() => { if (tails.get(record.id) === p) tails.delete(record.id) })
    return p
  }

  const hook = (record) => enqueue(record, () => job(record))
  hook.close = (record) => enqueue(record, () => closeJob(record))
  hook.closeTasks = (record) => enqueue(record, () => closeTasksJob(record))
  hook.kept = (record, text) => enqueue(record, () => keptJob(record, text))
  return hook
}

