// Real test of streamRun stall/timeout supervision with real child processes, run worktree vs base worktree.
// Usage: node streamrun-realtest.mjs <run worktree> <base worktree> <suite worktree (detached, run head)>
// Prints one PASS/FAIL line per case. Adjust the cases to the spec's acceptance criteria before running.
import { existsSync } from 'node:fs'
const [WT, BASE, SUITE] = process.argv.slice(2)
const now = await import(`${WT}/src/cli-agents.js`)
const old = await import(`${BASE}/src/cli-agents.js`)
const { descendantCpu } = await import(`${WT}/src/proc.js`)
const row = (name, ok, detail) => console.log(`${ok ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
const gone = (pid) => !existsSync(`/proc/${pid}`)
const pidOf = (s) => Number(/pid (\d+)/.exec(s)?.[1])
const brief = (r) => `code=${r.code} stalled=${Boolean(r.stalled)} timedOut=${Boolean(r.timedOut)} ms=${r.ms}`
async function timed(mod, argv, opts) { const t = Date.now(); const r = await mod.streamRun(argv, opts); r.ms = Date.now() - t; return r }

// Silent agent running the project's real test suite, output discarded.
const suite = ['sh', '-c', 'echo "agent: running the suite"; npm run test --silent >/dev/null 2>&1; echo "agent: suite exit $?"']
const a = await timed(now, suite, { cwd: SUITE, idleMs: 10_000, timeoutMs: 300_000 })
row('real suite, new code: not stalled, suite finishes', !a.stalled && a.code === 0 && /suite exit 0/.test(a.stdout), brief(a))
const b = await timed(old, suite, { cwd: SUITE, idleMs: 10_000, timeoutMs: 300_000 })
row('baseline: base code kills the same agent as stalled', b.stalled === true, brief(b))

// Busy tool that never ends: the total timeout ends it and the tree is gone.
const c = await timed(now, ['sh', '-c', 'node -e "for(;;){}" & echo "pid $!"; wait'], { idleMs: 1000, timeoutMs: 6000 })
row('busy hung tool: timedOut, not stalled, tree gone', c.timedOut === true && !c.stalled && gone(pidOf(c.stdout)), brief(c))

// Sleeping tool: stalled within two idle windows, code 124, tree gone.
const d = await timed(now, ['sh', '-c', 'sleep 120 & echo "pid $!"; wait'], { idleMs: 2000, timeoutMs: 60_000 })
row('sleeping tool: stalled, 124, < 8 s, tree gone', d.stalled === true && d.code === 124 && d.ms < 8000 && gone(pidOf(d.stdout)), brief(d))

// Short busy workers reaped in turn (a runner spawning one process per file).
const e = await timed(now, ['sh', '-c', 'echo start; for i in 1 2 3 4 5 6 7 8 9 10 11 12; do node -e "const t=Date.now();while(Date.now()-t<400){}"; done; echo done'], { idleMs: 1500, timeoutMs: 60_000 })
row('reaped busy workers keep the agent alive', !e.stalled && e.code === 0 && /done/.test(e.stdout), brief(e))

// A busy command the agent ran directly, then silence: its CPU (now in the agent's cutime) is counted once,
// so the stall comes about 3 idle windows after start (~6 s), not 2 (~4 s, the CPU was lost).
const f = await timed(now, ['sh', '-c', 'echo go; node -e "const e=Date.now()+3000;while(Date.now()<e){}" | tail -1; sleep 20'], { idleMs: 2000, timeoutMs: 30_000 })
row('busy direct command then silence: stalled at >= 5.5 s', f.stalled === true && f.ms >= 5500, brief(f))

// The agent itself busy with no children: its own utime is never counted (thinking is not a busy tool).
const g = await timed(now, ['node', '-e', 'for(;;){}'], { idleMs: 400, timeoutMs: 5000 })
row('agent itself busy, no children: stalled', g.stalled === true, brief(g))

row('tree reader null off linux', descendantCpu(process.pid, { platform: 'darwin' }) === null, 'platform darwin')
row('tree reader null without /proc', descendantCpu(process.pid, { procRoot: '/nope-proc' }) === null, 'procRoot /nope-proc')
