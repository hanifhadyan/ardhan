// Real test of Ardhan CLI flows: the real CLI process (node <code>/bin/ardhan.mjs), real git, a bare origin, a stateful fake
// glab (MR store in bin/mrs.json, calls in bin/glab.log) and a fake claude (prompts saved per role) on PATH, in a throwaway
// ARDHAN_HOME. Usage: node cli-flow-realtest.mjs <code root> <out dir>. Run once with the run worktree, once with the
// `git archive` base. Replace the STEPS section with one step per acceptance criterion.
// Every role in one run: REVIEW_FAILS = 2 (AC1 unmet twice -> repair, then debugger + repair) and crossCheck: 'always' in
// project.json (no codex in the catalog -> cross-check falls back to claude). A plan without --spec-file reaches the planner.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const [ROOT, OUT] = process.argv.slice(2)
const REVIEW_FAILS = 0 // reviewer calls that report AC1 unmet before it approves
rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true })
const BIN = join(OUT, 'bin'); const HOME = join(OUT, 'home'); const REPO = join(OUT, 'repo'); const BARE = join(OUT, 'origin.git')
for (const d of [BIN, HOME, REPO]) mkdirSync(d, { recursive: true })
const steps = []
const step = (name, pass, detail) => { steps.push({ name, pass: Boolean(pass), detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}\n${String(detail).trim()}\n`) }
const g = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).stdout.trim()
const env = { ...process.env, ARDHAN_HOME: HOME, PATH: `${BIN}:${process.env.PATH}` }
const cli = (...args) => { const r = spawnSync('node', [join(ROOT, 'bin/ardhan.mjs'), ...args, '--host', 'claude-code'], { cwd: REPO, env, encoding: 'utf8', timeout: 240_000 }); return { code: r.status, out: (r.stdout + r.stderr).trim() } }
const shown = (r) => `$ exit ${r.code}\n${r.out.split('\n').slice(0, 14).join('\n')}`
const run = (id) => JSON.parse(readFileSync(join(HOME, 'runs', `${id}.json`), 'utf8'))
const mrs = () => existsSync(join(BIN, 'mrs.json')) ? JSON.parse(readFileSync(join(BIN, 'mrs.json'), 'utf8')) : {}
const glabLog = () => existsSync(join(BIN, 'glab.log')) ? readFileSync(join(BIN, 'glab.log'), 'utf8') : ''
const lastPrompt = (role) => readdirSync(BIN).filter((f) => f.endsWith(`-${role}.txt`)).sort().map((f) => readFileSync(join(BIN, f), 'utf8')).pop() ?? ''
const runLog = (id, r) => (existsSync(join(HOME, 'logs', `${id}.log`)) ? readFileSync(join(HOME, 'logs', `${id}.log`), 'utf8') : '') + '\n' + (r?.out ?? '') // --foreground logs to stdout

// ---- fakes
writeFileSync(join(BIN, 'glab'), String.raw`#!/usr/bin/env node
const fs = require('node:fs'); const db = ${JSON.stringify(join(BIN, 'mrs.json'))}
const a = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(join(BIN, 'glab.log'))}, a.map((x) => x.length > 60 ? x.slice(0, 60) + '…' : x).join(' ') + '\n')
const mrs = fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, 'utf8')) : {}
const save = () => fs.writeFileSync(db, JSON.stringify(mrs, null, 1))
const opt = (k) => a[a.indexOf(k) + 1]
const find = (ref) => Object.values(mrs).find((m) => String(m.iid) === String(ref) || m.source_branch === ref)
const url = (iid) => 'https://git.example.cloud/t/r/-/merge_requests/' + iid
if (a[0] === 'mr' && a[1] === 'create') {
  const iid = Object.keys(mrs).length + 7
  mrs[iid] = { iid, title: opt('--title'), description: opt('--description'), state: 'opened', draft: true, source_branch: opt('--source-branch'), target_branch: opt('--target-branch'), web_url: url(iid) }
  save(); console.log(url(iid))
} else if (a[0] === 'mr' && a[1] === 'view') { const m = find(a[2]); if (!m) { console.error('no MR'); process.exit(1) } console.log(JSON.stringify(m)) }
else if (a[0] === 'mr' && a[1] === 'update') { const m = find(a[2]); if (!m) { console.error('no MR'); process.exit(1) } if (a.includes('--description')) m.description = opt('--description'); if (a.includes('--ready')) m.draft = false; save(); console.log(m.web_url) }
else if (a[0] === 'api') { const n = /merge_requests\/(\d+)$/.exec(a[a.length - 1]); if (n && mrs[n[1]]) console.log(JSON.stringify(mrs[n[1]])); else console.log('[]') }
else console.log('')
`, { mode: 0o755 })
// implementer/repairer append a line and commit (a SLOW file in BIN: write partial.txt, then sleep, to test stop); reviewer approves AC1
writeFileSync(join(BIN, 'claude'), String.raw`#!/usr/bin/env node
const fs = require('node:fs'); const cp = require('node:child_process'); const dir = ${JSON.stringify(BIN)}
let stdin = ''; process.stdin.on('data', (d) => { stdin += d }).on('end', () => {
  const role = process.env.ARDHAN_ROLE; const model = process.argv[process.argv.indexOf('--model') + 1]
  const n = fs.readdirSync(dir).filter((f) => f.startsWith('prompt-')).length
  fs.writeFileSync(dir + '/prompt-' + String(n).padStart(3, '0') + '-' + role + '.txt', stdin + '\n' + process.argv.join(' '))
  let structured; let result = 'done'
  if (role === 'planner') result = '# Change app\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: app.js changed\n## Scope\n- In: app.js\n'
  if (role === 'implementer' || role === 'repairer') {
    if (fs.existsSync(dir + '/SLOW')) { fs.writeFileSync('partial.txt', 'half done\n'); fs.writeFileSync(dir + '/SLOW-STARTED', String(process.pid)); cp.execSync('sleep 120') }
    if (fs.existsSync('partial.txt')) fs.rmSync('partial.txt')
    fs.appendFileSync('app.js', '// ' + role + ' ' + Date.now() + '\n')
    cp.execSync('git add -A && git -c user.name=t -c user.email=t@t commit -qm "' + role + ' change"')
  }
  const ok = { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js' }], findings: [] }
  if (role === 'reviewer') {
    const k = fs.readdirSync(dir).filter((f) => f.endsWith('-reviewer.txt')).length
    structured = k <= ${REVIEW_FAILS} ? { ready: false, summary: 'AC1 not met', criteria: [{ id: 'AC1', met: false, evidence: 'app.js lacks the fix' }], findings: [] } : ok
  }
  if (role === 'cross-check') structured = ok
  if (role === 'debugger') result = 'Root cause: app.js:1 lacks the fix. Add it.'
  console.log(JSON.stringify({ type: 'assistant', message: { model } }))
  console.log(JSON.stringify({ type: 'result', is_error: false, result, session_id: 's', usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { [model]: { outputTokens: 1 } }, structured_output: structured }))
})`, { mode: 0o755 })
writeFileSync(join(HOME, 'config.json'), JSON.stringify({ host: 'claude-code', exe: { claude: join(BIN, 'claude') }, catalog: { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'], codex: [] } }))

// ---- repo: bare origin, self-hosted GitLab named by the project's forge setting
g(OUT, 'init', '-q', '--bare', '-b', 'main', BARE)
g(REPO, 'init', '-q', '-b', 'main')
mkdirSync(join(REPO, '.ardhan'))
writeFileSync(join(REPO, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (!readFileSync('app.js','utf8').includes('2')) process.exit(1)\n")
writeFileSync(join(REPO, 'app.js'), 'export const a = 2\n')
writeFileSync(join(REPO, '.ardhan', 'project.json'), JSON.stringify({ forge: 'gitlab', checks: { unit: 'node check.mjs' }, lessons: false }))
g(REPO, 'add', '-A'); g(REPO, 'commit', '-qm', 'init')
g(REPO, 'remote', 'add', 'origin', BARE)
g(REPO, 'push', '-q', 'origin', 'main')
const spec = (t) => { const f = join(OUT, `${t.replace(/\W+/g, '-')}.md`); writeFileSync(f, `# ${t}\n## Goal\n${t}.\n## Acceptance criteria\n- [ ] AC1: app.js changed\n## Scope\n- In: app.js\n`); return f }
const plan = (t, ...extra) => cli('plan', '--repo', REPO, '--spec-file', spec(t), ...extra, t)
// readable ids (A-repo, A-repo-2) and older A-<date>-<time>-<hex>; plan prints "Run <id> — spec ready"
const idOf = (r) => /\bRun (A-[\w-]+)/.exec(r.out)?.[1] ?? /\bA-[\w-]+/.exec(r.out)?.[0]
const go = (id) => cli('approve', id, '--sha', run(id).spec.sha256, '--quote', 'yes') // scratch runs in the throwaway home only

// ---- STEPS (example: one run to READY with a draft MR; replace with one step per AC)
let r = plan('Phase one'); const p1 = idOf(r); go(p1)
r = cli('start', p1, '--foreground')
step('a run reaches READY and opens one draft MR', r.code === 0 && Object.keys(mrs()).length === 1 && run(p1).mr?.url, `${shown(r).split('\n').slice(0, 3).join('\n')}\nglab calls:\n${glabLog()}`)
// stop mid-round: writeFileSync(join(BIN,'SLOW'),'1'); cli('start', id); wait for BIN/SLOW-STARTED; cli('stop', id); rmSync SLOW; cli('resume', id, '--foreground')

writeFileSync(join(OUT, 'steps.json'), JSON.stringify(steps, null, 1))
console.log(`${steps.filter((s) => s.pass).length}/${steps.length} pass`)
