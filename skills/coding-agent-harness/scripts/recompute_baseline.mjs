// Recompute an Ardhan run's base-commit failures on a base checkout whose deps are really installed, and
// optionally store them in the run (x.baseFailures). Use when the engine's own baseline came back empty because the
// base checkout could not run a check (it returns {} on ERROR, e.g. a pnpm monorepo with only the root node_modules
// linked), so a failure that already exists on the base is treated as new.
//
// Usage:
//   git -C <repo> worktree add --detach <scratch>/base <run.worktree.baseCommit>
//   (cd <scratch>/base && pnpm install --frozen-lockfile)        # or the repo's own install
//   BASE=<scratch>/base node recompute_baseline.mjs <RUN> [check ...]           # dry run: prints the record
//   BASE=<scratch>/base node recompute_baseline.mjs <RUN> [check ...] --write   # stores it in the run JSON
// Then, before `ardhan resume`, clear stale repair items and force a verify-only first round (see SKILL.md).
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

const ARDHAN = process.env.ARDHAN_REPO || join(homedir(), 'agent-ardhan')
const { runChecks, baseRecord } = await import(join(ARDHAN, 'src/runner.js'))

const args = process.argv.slice(2)
const write = args.includes('--write')
const [runId, ...names] = args.filter((a) => a !== '--write')
if (!runId || !process.env.BASE) { console.error('usage: BASE=<base checkout> node recompute_baseline.mjs <RUN> [check ...] [--write]'); process.exit(2) }

const runFile = join(homedir(), '.ardhan/runs', `${runId}.json`)
const run = JSON.parse(readFileSync(runFile, 'utf8'))
const project = JSON.parse(readFileSync(join(homedir(), '.ardhan/projects', `${basename(run.repo)}.json`), 'utf8'))
const checks = Object.entries(project.checks).map(([name, command]) => ({ name, command }))
  .filter((c) => !names.length || names.includes(c.name))

// runChecks expects run(argv, {cwd}) -> {code, stdout, stderr, ms}
const exec = async (argv, { cwd }) => {
  const t = Date.now()
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || String(r.error || ''), ms: Date.now() - t }
}
const { results } = await runChecks(exec, process.env.BASE, checks, {})
for (const r of results) console.log(r.name, r.status, (r.failures || []).join(' | '))
if (results.some((r) => r.status === 'ERROR')) { console.error('a check could not run on the base: fix the base checkout first'); process.exit(1) }
const record = baseRecord(results)
console.log('engine had:', JSON.stringify(run.baseFailures ?? null).slice(0, 200))
console.log('real record:', JSON.stringify(record).slice(0, 300))
if (write) {
  run.baseFailures = record
  writeFileSync(runFile, JSON.stringify(run, null, 2))
  console.log('written to', runFile)
}
