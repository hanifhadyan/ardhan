// `ardhan queue`: approved runs that start by themselves, two at once and one per repo, and go on after a usage limit or a crash. The queue
// is a field of the run record (`queue: { at, restarts?, error? }`), so a restart of the machine loses nothing. Each `ardhan queue tick`
// starts what may start and ends; a Windows scheduled task calls it every minute (queueTask).
import { uptime } from 'node:os'
import { alive as pidAlive } from './proc.js'

export const QUEUE_SLOTS = 2
const MAX_RESTARTS = 2 // a run whose engine keeps dying is left for the user
const NO_RESET_MS = 60 * 60_000 // a limit that named no reset time is tried again after an hour
const ENDED = ['approve', 'ready', 'ship', 'blocked', 'paused', 'done', 'cancelled', 'plan']
export const TASK = 'Ardhan_Queue'

const limited = (r) => r.stage === 'paused' && r.paused?.reason === 'usage_limit'
const limitEnds = (r) => r.paused.resetAt ?? r.paused.at + NO_RESET_MS
const approved = (r) => Boolean(r.approval) && r.approval.sha256 === r.spec?.sha256

/** May this run be put in the queue: approved and not started, or paused by a usage limit? */
export const canQueue = (r) => !r.kind && approved(r) && (r.stage === 'approve' || limited(r))
/** Does it wait in the queue now, so that nobody has to act on it? */
export const isQueued = (r) => Boolean(r.queue) && (canQueue(r) || (r.stage === 'paused' && r.paused?.reason === 'interrupted'))

/**
 * What a tick does now: `{ start: [run…], interrupted: [run…], drop: [run…] }`, oldest in the queue first. `interrupted`: the engine died without
 * ending the run (a crash, a restart); `drop`: ended, stopped or crashed too often, so no longer the queue's. While the implementer's provider
 * is at its limit nothing starts: it would only pause too.
 * @param {object[]} runs every run record @param {{ now?: number, bootAt?: number, alive?: (pid: number) => boolean, provider?: string }} o
 */
export function queuePlan(runs, { now = Date.now(), bootAt = now - uptime() * 1000, alive = pidAlive, provider } = {}) {
  // a pid from before this boot belongs to another process now
  const live = (r) => Boolean(r.executor?.pid) && !r.executor.endedAt && !(r.executor.at < bootAt) && alive(r.executor.pid)
  const queued = runs.filter((r) => r.queue).sort((a, b) => a.queue.at - b.queue.at)
  const dead = queued.filter((r) => !ENDED.includes(r.stage) && r.executor?.pid && !r.executor.endedAt && !live(r))
  const interrupted = dead.filter((r) => (r.queue.restarts ?? 0) < MAX_RESTARTS)
  const drop = queued.filter((r) => !live(r) && !isQueued(r) && !interrupted.includes(r))
  const busy = runs.filter(live)
  const held = runs.some((r) => limited(r) && r.paused.provider === provider && limitEnds(r) > now)
  const start = []
  if (!held) {
    for (const r of queued) {
      if (busy.length + start.length >= QUEUE_SLOTS) break
      if (live(r) || !(isQueued(r) || interrupted.includes(r)) || (limited(r) && limitEnds(r) > now)) continue
      if (![...busy, ...start].some((o) => o.repo === r.repo)) start.push(r)
    }
  }
  return { start, interrupted, drop }
}

const ps = (s) => `'${String(s).replaceAll("'", "''")}'`

/** The scheduled task that calls `ardhan queue tick` every minute while the user is signed in. `run`: the process runner. */
export function queueTask(run, cli, platform = process.platform) {
  const shell = async (script) => {
    const r = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 60_000 })
    if (r.code !== 0) throw new Error(`Windows Task Scheduler refused: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
  }
  const onlyWindows = () => { if (platform !== 'win32') throw new Error(`this turns on a Windows task; here, add a cron line: * * * * * ${process.execPath} ${cli} queue tick`) }
  return {
    isOn: async () => platform === 'win32' && (await run(['schtasks.exe', '/Query', '/TN', TASK], { timeoutMs: 20_000 })).code === 0,
    /** Also after the checkout moved: it replaces the task. conhost --headless: no window opens every minute.
     * `node` from the user's PATH, as the host hooks use it: a full path goes stale when that node is updated, and the queue would stop unnoticed. */
    on: async () => {
      onlyWindows()
      await shell([`$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${ps(`--headless node "${cli}" queue tick`)}`,
        '$t = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)',
        '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)',
        `Register-ScheduledTask -TaskName ${ps(TASK)} -Description 'Starts approved Ardhan runs (ardhan queue off removes this task)' -Action $a -Trigger $t -Settings $s -Force -ErrorAction Stop | Out-Null`].join('; '))
    },
    off: async () => { onlyWindows(); await shell(`Unregister-ScheduledTask -TaskName ${ps(TASK)} -Confirm:$false -ErrorAction Stop`) },
  }
}
