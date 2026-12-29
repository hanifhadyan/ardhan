// `ardhan audit` end to end with a fake `claude` (it answers `plugin list --json`, records what it was given and writes a
// report, none, or a usage limit) and a local bare repository as origin.
import './own-temp.mjs' // first: `clean` and `_exec` delete old temporary files
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, readFileSync, existsSync, readdirSync, unlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git, alive } from '../src/proc.js'
import { main, takeLock } from '../bin/ardhan.mjs'
import { Store } from '../src/store.js'
import { auditPrompt, parseReport } from '../src/audit.js'
import { parseResult } from '../src/cli-agents.js'
import { statusView } from '../src/status.js'
import { followLines, nowLine } from '../src/follow.js'
import { actionsOf, endMessage, progressMessage, plain } from '../src/phone.js'
import { board } from '../src/board.js'
import { stubLearn } from './learn-stub.mjs'
import { clearHostEnv, NO_HERMES } from './host-env.mjs'

const run = nodeRunner()

const REPORT = `# Codebase review 2026-12-18 \`a1b2c3d\`

## Summary

**Verdict:** risky. Rule: any critical or high finding = risky.

| | |
|---|---|
| Date | 2026-12-18 |
| Findings | 0 critical, 1 high, 2 medium, 3 low |
`
const NEXT = 'check the medium and higher findings against the code, then pick which to fix'

/** `mode` (a file, read on every call): report | none | nocounts | limit | hang. */
function fakeClaude(dir, { plugins = [{ id: 'dash@test-market', enabled: true }] } = {}) {
  const p = join(dir, 'claude')
  writeFileSync(join(dir, 'plugins.json'), JSON.stringify(plugins))
  writeFileSync(join(dir, 'mode'), 'report')
  writeFileSync(p, `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path'); const cp = require('node:child_process')
const dir = ${JSON.stringify(dir)}
if (process.argv[2] === 'plugin') { fs.writeFileSync(path.join(dir, 'listed-in'), process.cwd()); process.stdout.write(fs.readFileSync(path.join(dir, 'plugins.json'), 'utf8')); process.exit(0) }
let prompt = ''; process.stdin.on('data', (d) => { prompt += d }).on('end', () => {
  const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8')
  const git = (...a) => cp.execFileSync('git', a, { encoding: 'utf8' }).trim()
  const docs = path.join(process.cwd(), '..', 'docs')
  const tryGit = (...a) => { try { return cp.execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() || 'ok' } catch (e) { return String(e.stderr || e.message).trim() } }
  tryGit('init', '-q', '--bare', '../elsewhere.git')
  fs.writeFileSync(path.join(dir, 'seen.json'), JSON.stringify({
    args: process.argv.slice(2), pid: process.pid, cwd: process.cwd(), prompt, role: process.env.ARDHAN_ROLE, tmp: process.env.TMPDIR,
    head: git('rev-parse', 'HEAD'), gitConfig: fs.readFileSync('.git/config', 'utf8'), untracked: git('status', '--porcelain', '--ignored'),
    env: ['GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GLAB_TOKEN'].map((k) => process.env[k]),
    forge: [process.env.GH_CONFIG_DIR, process.env.GLAB_CONFIG_DIR].map((d) => fs.readdirSync(d)),
    remotes: git('remote'), config: git('config', '--list'), push: tryGit('push', '../elsewhere.git', 'HEAD:refs/heads/agent'),
    dotenv: fs.existsSync('.env'), docs: fs.readdirSync(docs).map((n) => [n, fs.readFileSync(path.join(docs, n), 'utf8')]),
  }))
  if (fs.existsSync(path.join(dir, 'stuck'))) { fs.mkdirSync('../stuck'); fs.writeFileSync('../stuck/f', ''); fs.chmodSync('../stuck', 0o555) } // a folder rm cannot empty
  if (mode === 'hang') return setInterval(() => {}, 1000)
  if (mode === 'limit') {
    console.log(JSON.stringify({ type: 'result', is_error: true, result: "You've hit your usage limit · resets 1794900000", session_id: 'x' })); process.exit(1)
  }
  if (mode !== 'none') {
    fs.mkdirSync('docs/review', { recursive: true })
    const report = ${JSON.stringify(REPORT)}
    fs.writeFileSync('docs/review/2026_12_18_093000_a1b2c3d_review.md', mode === 'nocounts' ? report.replace(/^\\| Findings.*$/m, '') : report)
  }
  const model = process.argv[process.argv.indexOf('--model') + 1]
  console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { model } }))
  console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-haiku-5-5' } }))
  const reviewers = fs.existsSync(path.join(dir, 'busy-reviewers')) ? 900 : 20 // output tokens of the other model
  console.log(JSON.stringify({
    type: 'result', is_error: false, result: 'done', session_id: 's', num_turns: 4,
    usage: { input_tokens: 30, cache_creation_input_tokens: 300, cache_read_input_tokens: 2000, output_tokens: 40 },
    modelUsage: { [model]: { inputTokens: 60, cacheCreationInputTokens: 900, cacheReadInputTokens: 5000, outputTokens: 100 }, 'claude-haiku-5-5': { inputTokens: 8, cacheCreationInputTokens: 100, cacheReadInputTokens: 700, outputTokens: reviewers } },
  }))
})
`)
  chmodSync(p, 0o755)
  return p
}

/** A repo with a bare origin whose main is one commit ahead of the local one, plus an untracked .env. `committed`: a report already on origin. */
async function makeRepo({ committed } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ardhan-audit-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'shop')
  await git(run, root, ['init', '-q', '--bare', '-b', 'main', origin])
  await git(run, root, ['init', '-q', '-b', 'main', repo])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  await git(run, repo, ['remote', 'add', 'origin', origin])
  writeFileSync(join(repo, 'app.js'), 'export const a = 1\n')
  if (committed) {
    mkdirSync(join(repo, 'docs', 'review'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'review', '2026_01_01_000000_0000000_review.md'), REPORT)
  }
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  await git(run, repo, ['push', '-q', 'origin', 'main'])
  writeFileSync(join(repo, 'app.js'), 'export const a = 2\n')
  await git(run, repo, ['commit', '-qam', 'second'])
  const tip = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(run, repo, ['push', '-q', 'origin', 'main'])
  await git(run, repo, ['reset', '-q', '--hard', 'HEAD~1']) // the local branch is behind
  writeFileSync(join(repo, '.env'), 'SECRET=1\n')
  writeFileSync(join(root, 'a.md'), 'PRD\n')
  writeFileSync(join(root, 'b.md'), 'decisions\n')
  return { root, repo, tip, docs: [join(root, 'a.md'), join(root, 'b.md')] }
}

let learn
function setup({ config = {}, ...options } = {}) {
  clearHostEnv()
  const bin = mkdtempSync(join(tmpdir(), 'ardhan-auditbin-'))
  const ardhan = mkdtempSync(join(tmpdir(), 'ardhan-audithome-'))
  process.env.ARDHAN_HOME = ardhan
  learn = stubLearn()
  writeFileSync(join(ardhan, 'config.json'), JSON.stringify({ host: 'claude-code', exe: { hermes: NO_HERMES, claude: fakeClaude(bin, options) }, catalog: { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], codex: ['gpt-6.1-sol'] }, ...config }))
  const store = new Store(ardhan)
  return {
    bin, ardhan, store,
    mode: (m) => writeFileSync(join(bin, 'mode'), m),
    stuck: () => writeFileSync(join(bin, 'stuck'), ''),
    listedIn: () => readFileSync(join(bin, 'listed-in'), 'utf8'),
    seen: () => JSON.parse(readFileSync(join(bin, 'seen.json'), 'utf8')),
    work: () => (existsSync(join(ardhan, 'worktrees')) ? readdirSync(join(ardhan, 'worktrees')) : []),
    runs: () => store.list(Infinity),
  }
}

async function cli(args) {
  const lines = []
  const code = await main(args, (s) => lines.push(s))
  return { code, text: lines.join('\n') }
}

const audit = (repo, ...docs) => cli(['audit', '--repo', repo, ...docs, '--foreground'])
const state = async (repo) => Promise.all([['rev-parse', 'HEAD'], ['branch', '-a'], ['status', '--short']].map(async (a) => (await git(run, repo, a)).stdout))
const until = async (what, check) => {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('audit: the report is saved, the clone is gone, the user\'s repo is as before, and the agent saw only a clean clone', async () => {
  const h = setup()
  const { repo, tip, docs } = await makeRepo()
  const [head, , status] = await state(repo)
  // what the auditor must not inherit: a remote from the caller's env, and a login left in the shared empty forge folder
  const shared = mkdtempSync(join(tmpdir(), 'ardhan-shared-'))
  mkdirSync(join(shared, 'ardhan-no-forge'))
  writeFileSync(join(shared, 'ardhan-no-forge', 'hosts.yml'), 'github.com:\n  oauth_token: left-behind\n')
  const TMPDIR = process.env.TMPDIR
  Object.assign(process.env, { TMPDIR: shared, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.other.url', GIT_CONFIG_VALUE_0: '/nowhere' })
  let res
  try { res = await audit(repo, ...docs) } finally {
    if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR
    for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k]
  }
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /171 files used about 1\.1M new tokens and took 12 minutes/)

  const [r, ...more] = h.runs()
  assert.equal(more.length, 0)
  assert.equal(r.kind, 'audit')
  assert.equal(r.stage, 'done')
  const report = join(h.ardhan, 'audits', `${r.id}.md`)
  assert.equal(readFileSync(report, 'utf8'), REPORT)
  assert.deepEqual(r.audit.counts, { critical: 0, high: 1, medium: 2, low: 3 })
  assert.deepEqual(h.work(), [])
  const after = await state(repo)
  assert.equal(after[0], head)
  assert.equal(after[2], status)
  assert.deepEqual((await git(run, repo, ['branch', '--format=%(refname:short)'])).stdout.trim().split('\n'), ['main'])
  assert.deepEqual(learn.calls(), [], 'no retro')

  const seen = h.seen()
  assert.equal(seen.head, tip, 'the remote tip, not the local branch that is behind')
  assert.doesNotMatch(seen.gitConfig, /\[remote/)
  assert.equal(seen.remotes, '', 'no remote in what git itself sees, the env included')
  assert.doesNotMatch(seen.config, /^remote\./m)
  assert.match(seen.push, /transport 'file' not allowed/)
  assert.equal(seen.untracked, '')
  assert.equal(seen.dotenv, false)
  assert.deepEqual(seen.docs, [['01-a.md', 'PRD\n'], ['02-b.md', 'decisions\n']])
  assert.deepEqual(seen.env, ['', '', '', ''])
  assert.deepEqual(seen.forge, [[], []])
  assert.equal(seen.role, 'auditor')
  assert.ok(seen.tmp.startsWith(join(h.ardhan, 'worktrees', `audit-${r.id}`)), 'the skill\'s snapshot goes with the work folder')
  const args = seen.args.join(' ')
  assert.match(args, /--strict-mcp-config --disallowedTools WebFetch WebSearch/)
  assert.doesNotMatch(args, /--mcp-config|mcp__|--disable-slash-commands/)
  assert.match(args, /--allowedTools .*Skill Task Agent/)
  assert.ok(seen.prompt.startsWith('/dash:codebase-review\n'), seen.prompt)
  assert.ok(seen.prompt.indexOf('01-a.md') < seen.prompt.indexOf('02-b.md'))
})

test('the auditor\'s tokens are the sum of modelUsage (the reviewers it spawns are not in usage); without modelUsage, usage', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  await audit(repo)
  const [{ usage }] = h.runs()
  assert.deepEqual(
    { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, calls: usage.calls },
    { input: 68 + 1000 + 5700, cacheRead: 5700, cacheWrite: 1000, output: 120, calls: 4 },
  )
})

test('audit: reviewers on another model with more output are not a model mismatch', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  writeFileSync(join(h.bin, 'busy-reviewers'), '')
  const res = await audit(repo)
  assert.equal(res.code, 0, res.text)
  assert.equal(h.runs()[0].usage.output, 1000)
})

test('parseResult: modelUsage counts only for an audit, and a result without it falls back to usage', () => {
  const result = (extra) => ({ code: 0, stderr: '', stdout: JSON.stringify({ type: 'result', result: 'ok', usage: { input_tokens: 1, output_tokens: 2 }, ...extra }) })
  const modelUsage = { m: { inputTokens: 50, outputTokens: 60 } }
  assert.equal(parseResult('claude', { ...result({ modelUsage }), route: {} }).usage.output, 2)
  assert.equal(parseResult('claude', { ...result({ modelUsage }), route: {}, allModels: true }).usage.output, 60)
  assert.equal(parseResult('claude', { ...result({}), route: {}, allModels: true }).usage.output, 2)
})

for (const [mode, reason] of [['none', 'no_report'], ['nocounts', 'bad_report']]) {
  test(`audit: ${reason} blocks the run, even with an older report committed, and leaves no clone`, async () => {
    const h = setup()
    const { repo } = await makeRepo({ committed: true })
    h.mode(mode)
    const res = await audit(repo)
    assert.equal(res.code, 4, res.text)
    const [r] = h.runs()
    assert.equal(r.stage, 'blocked')
    assert.equal(r.blocked.reason, reason)
    assert.ok(!existsSync(join(h.ardhan, 'audits', `${r.id}.md`)))
    assert.deepEqual(h.work(), [])
  })
}

test('audit: a usage limit pauses it; a plain resume audits again on a fresh clone; a note is refused', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('limit')
  assert.equal((await audit(repo)).code, 4)
  const [{ id }] = h.runs()
  assert.equal(h.store.get(id).stage, 'paused')
  assert.deepEqual(h.work(), [])
  await assert.rejects(cli(['resume', id, '--note', 'go on', '--foreground']), /is an audit/)
  h.mode('report')
  const res = await cli(['resume', id, '--foreground'])
  assert.equal(res.code, 0, res.text)
  assert.equal(h.store.get(id).stage, 'done')
  assert.deepEqual(h.work(), [])
})

test('audit: on a Hermes host it still runs the claude program; a reviewer role off Claude blocks it', async () => {
  const { repo } = await makeRepo()
  const hermes = setup({ config: { host: 'hermes' } })
  assert.equal((await audit(repo)).code, 0)
  assert.equal(hermes.seen().role, 'auditor')

  const codex = setup({ config: { roles: { reviewer: 'codex/gpt-6.1-sol' } } })
  assert.equal((await audit(repo)).code, 4)
  assert.equal(codex.runs()[0].blocked.reason, 'no_claude_model')
  assert.deepEqual(codex.work(), [])
})

test('audit: an origin that cannot be fetched blocks the run instead of auditing an old commit', async () => {
  const h = setup()
  const { repo, root } = await makeRepo()
  await git(run, repo, ['remote', 'set-url', 'origin', join(root, 'gone.git')])
  assert.equal((await audit(repo)).code, 4)
  const [r] = h.runs()
  assert.equal(r.stage, 'blocked')
  assert.match(r.blocked.detail, /reading the default branch of origin failed/)
  assert.ok(!existsSync(join(h.bin, 'seen.json')), 'no agent ran')
  assert.deepEqual(h.work(), [])
})

test('audit: refused before a run exists', async () => {
  const { repo, root, docs } = await makeRepo()
  const refuses = async (options, args, message) => {
    const h = setup(options)
    await assert.rejects(cli(['audit', '--repo', repo, ...args]), message)
    assert.deepEqual(h.runs(), [])
  }
  await refuses({ plugins: [] }, [], /plugin "dash" is not installed or not enabled: install it \(claude plugin install dash\)/)
  await refuses({ plugins: [{ id: 'dash@x', enabled: false }] }, [], /plugin "dash"/)
  await refuses({}, [join(root, 'missing.md')], /not a readable file: .*missing\.md/)
  await refuses({}, [docs[0], root], /not a readable file/)

  const h = setup()
  const config = JSON.parse(readFileSync(join(h.ardhan, 'config.json'), 'utf8'))
  writeFileSync(join(h.ardhan, 'config.json'), JSON.stringify({ ...config, exe: { ...config.exe, claude: join(root, 'no-claude') } }))
  await assert.rejects(cli(['audit', '--repo', repo]), /Claude Code is not installed/)
  await git(run, repo, ['remote', 'remove', 'origin'])
  await assert.rejects(cli(['audit', '--repo', repo]), /has no origin remote/)
  assert.deepEqual(h.runs(), [])
})

test('audit: an Ardhan agent cannot start one', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  process.env.ARDHAN_ROLE = 'implementer'
  try {
    await assert.rejects(cli(['audit', '--repo', repo]), /never by an Ardhan agent/)
  } finally { delete process.env.ARDHAN_ROLE }
  assert.deepEqual(h.runs(), [])
})

test('audit: ship-preview, ship and review-post are refused as an audit; follow, status, phone and board tell the result', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  await audit(repo)
  const [r] = h.runs()
  for (const args of [['ship-preview', r.id], ['ship', r.id, '--head', 'abcdef123456'], ['review-post', r.id, '--sha', 'abcdef123456'], ['resume', r.id]]) {
    await assert.rejects(cli(args), /is an audit of the codebase/, args[0])
  }
  const report = join(h.ardhan, 'audits', `${r.id}.md`)
  const follow = await cli(['follow', r.id])
  assert.equal(follow.code, 0, follow.text)
  const status = await cli(['status', r.id])
  const phone = plain(endMessage(h.store.get(r.id)))
  for (const text of [follow.text, status.text, phone]) {
    assert.ok(text.includes(report), text)
    assert.match(text, /risky/)
    assert.match(text, /0 critical, 1 high, 2 medium, 3 low/)
    assert.ok(text.includes(NEXT), text)
    assert.doesNotMatch(text, /\bMR\b|the change|review draft/i)
  }
  assert.match(phone, /Audit done/)
  assert.equal(String([].concat(statusView(h.store.get(r.id))).join('\n')).split('\n')[0], '✅ AUDIT DONE · risky · 0 critical, 1 high, 2 medium, 3 low')
  const card = board(h.store).runs.find((x) => x.id === r.id)
  assert.equal(card.kind, 'audit')
  assert.equal(card.name, 'Audit')
  assert.match(card.live, /AUDIT DONE/)
  assert.deepEqual(card.rounds ?? [], [])
})

test('a running audit is called an audit; stop ends it and removes its clone', async () => {
  const h = setup({ config: { notify: { outbox: true } } })
  const { repo } = await makeRepo()
  h.mode('hang')
  const started = await cli(['audit', '--repo', repo])
  assert.equal(started.code, 0, started.text)
  const [{ id }] = h.runs()
  await until('the agent', () => existsSync(join(h.bin, 'seen.json')))
  const live = h.store.get(id)
  assert.match(plain(progressMessage(live)), /Auditing the codebase/)
  assert.deepEqual(actionsOf(live).map((a) => a.verb), ['status', 'stop'])
  assert.match([].concat(statusView(live)).join('\n'), /NOW {2}Audit the codebase · Opus 5\.5/)
  const [row] = board(h.store).runs.find((x) => x.id === id).now
  assert.deepEqual([row.label, row.model, row.verb], ['Audit the codebase', 'Opus 5.5', 'working'])
  const outbox = join(h.ardhan, 'outbox')
  await until('the progress message', () => existsSync(outbox) && readdirSync(outbox).some((f) => /Auditing the codebase/.test(readFileSync(join(outbox, f), 'utf8'))))
  assert.equal(realpathSync(h.listedIn()), realpathSync(h.ardhan), 'the plugin is listed from outside the repo')
  assert.equal(h.work().length, 1)
  assert.match((await cli(['stop', id])).text, /Stopping audit/)
  await until('the stop', () => h.store.get(id).executor?.endedAt)
  assert.equal(h.store.get(id).stage, 'cancelled')
  assert.deepEqual(h.work(), [])
})

/** A background audit whose executor and agent are then killed: what a crash leaves. */
async function crashed(h, repo) {
  h.mode('hang')
  await cli(['audit', '--repo', repo])
  const [{ id }] = h.runs()
  await until('the agent', () => existsSync(join(h.bin, 'seen.json')))
  const pids = [h.store.get(id).executor.pid, h.seen().pid]
  for (const pid of pids) process.kill(pid, 'SIGKILL')
  await until('the crash', () => !pids.some(alive))
  return { id, work: h.store.get(id).audit.work }
}

test('clean removes the clone a dead executor left and keeps the report', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  const { id, work } = await crashed(h, repo)
  mkdirSync(join(h.ardhan, 'audits'), { recursive: true })
  writeFileSync(join(h.ardhan, 'audits', `${id}.md`), REPORT)
  assert.match((await cli(['clean'])).text, new RegExp(`removed the work folder of audit ${id}`))
  assert.ok(!existsSync(work))
  assert.ok(existsSync(join(h.ardhan, 'audits', `${id}.md`)))
})

test('the prompt answers what the skill would ask', () => {
  const prompt = auditPrompt(['/w/docs/01-a.md'])
  for (const answer of [/1\. \/w\/docs\/01-a\.md/, /most important first/, /old document and newer code .* open question, not a defect/, /no databases, no containers, no installs and no network/, /Wait for every reviewer/, /uncommitted/]) assert.match(prompt, answer)
  assert.match(auditPrompt([]), /only what the repository holds/)
})

test('parseReport needs both the verdict and the counts', () => {
  assert.deepEqual(parseReport(REPORT), { verdict: 'risky', counts: { critical: 0, high: 1, medium: 2, low: 3 } })
  assert.equal(parseReport(REPORT.replace('**Verdict:** risky', '**Verdict:** unsure')), null)
  assert.equal(parseReport(REPORT.replace('| Findings |', '| Found |')), null)
  assert.equal(parseReport(REPORT.replace('risky. Rule', 'needs work. Rule')).verdict, 'needs work')
})

test('audit: inherited Git selectors never redirect the clone into the user\'s repository', async () => {
  const h = setup()
  const { repo, tip } = await makeRepo()
  writeFileSync(join(repo, 'local.js'), 'only here\n')
  await git(run, repo, ['add', 'local.js'])
  await git(run, repo, ['commit', '-q', '-m', 'local only'])
  h.mode('limit')
  await audit(repo)
  const [{ id }] = h.runs()
  const before = await state(repo)
  h.mode('report')
  Object.assign(process.env, { GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: repo, GIT_INDEX_FILE: join(repo, '.git', 'index') })
  let res
  try { res = await cli(['resume', id, '--foreground']) } finally { for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k] }
  assert.equal(res.code, 0, res.text)
  assert.deepEqual(await state(repo), before)
  assert.equal(h.seen().head, tip)
})

test('audit: a work clone whose worktree is elsewhere is never checked out', async () => {
  const h = setup()
  const { repo, root } = await makeRepo()
  const before = await state(repo)
  mkdirSync(join(root, 'template'))
  writeFileSync(join(root, 'template', 'config'), `[core]\n\tworktree = ${repo}\n`)
  process.env.GIT_TEMPLATE_DIR = join(root, 'template')
  try { assert.equal((await audit(repo)).code, 4) } finally { delete process.env.GIT_TEMPLATE_DIR }
  assert.match(h.runs()[0].blocked.detail, /not its own repository/)
  assert.deepEqual(await state(repo), before)
})

test('audit: it never adopts or removes a folder it did not make (a repo\'s worktree folder of the same name)', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  const theirs = join(h.ardhan, 'worktrees', 'audit-A-audit-shop', 'feat', 'uncommitted.js')
  mkdirSync(join(theirs, '..'), { recursive: true })
  writeFileSync(theirs, 'work\n')
  assert.equal((await audit(repo)).code, 0)
  assert.equal(readFileSync(theirs, 'utf8'), 'work\n')
  assert.deepEqual(h.work(), ['audit-A-audit-shop'])

  const [{ id }] = h.runs()
  h.store.update(id, (x) => { x.audit.work = join(theirs, '..') }) // a record that names another folder
  assert.match((await cli(['clean'])).text, /not the folder this audit made/)
  assert.ok(existsSync(theirs))
})

test('audit: a folder that cannot be removed blocks the run, and a later clean removes it', { skip: process.getuid?.() === 0 && 'root removes it anyway' }, async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('limit')
  h.stuck()
  assert.equal((await audit(repo)).code, 4)
  const [{ id }] = h.runs()
  const r = h.store.get(id)
  assert.equal(r.stage, 'blocked', 'not paused: nothing resumes over what is left')
  assert.equal(r.blocked.reason, 'cleanup_failed')
  assert.ok(r.blocked.detail.includes(r.audit.work) && /usage limit/.test(r.blocked.detail), r.blocked.detail)
  await assert.rejects(cli(['resume', id, '--foreground']), /is an audit/)
  assert.match((await cli(['clean'])).text, /could not remove the audit folder/)
  chmodSync(join(r.audit.work, 'stuck'), 0o755)
  assert.match((await cli(['clean'])).text, new RegExp(`removed the work folder of audit ${id}`))
  assert.deepEqual(h.work(), [])
})

test('audit: stop names a work folder it could not remove', { skip: process.getuid?.() === 0 && 'root removes it anyway' }, async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('hang')
  h.stuck()
  await cli(['audit', '--repo', repo])
  const [{ id }] = h.runs()
  await until('the agent', () => existsSync(join(h.bin, 'seen.json')))
  await cli(['stop', id])
  await until('the stop', () => h.store.get(id).executor?.endedAt)
  const r = h.store.get(id)
  assert.ok(r.blocked.state.includes(r.audit.work) && /could not be removed: ardhan clean/.test(r.blocked.state), r.blocked.state)
  chmodSync(join(r.audit.work, 'stuck'), 0o755)
})

test('audit: every execution gets a new folder', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('limit')
  await audit(repo)
  const first = h.seen().cwd
  h.mode('report')
  await cli(['resume', h.runs()[0].id, '--foreground'])
  assert.notEqual(h.seen().cwd, first)
})

test('clean leaves the clone of an audit whose lock is held (a resume that just started)', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  const { id, work } = await crashed(h, repo)
  unlinkSync(join(h.ardhan, 'locks', `${id}.lock`))
  takeLock(id)
  await cli(['clean'])
  assert.ok(existsSync(work))
})

test('stop on a dead executor removes its clone and cancels the run', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  const { id, work } = await crashed(h, repo)
  assert.match((await cli(['stop', id])).text, /not running; marked stopped/)
  assert.ok(!existsSync(work))
  assert.equal(h.store.get(id).stage, 'cancelled')
})

test('audit: an Ardhan agent can neither resume one nor run its executor', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('limit')
  await audit(repo)
  const [{ id }] = h.runs()
  unlinkSync(join(h.bin, 'seen.json'))
  process.env.ARDHAN_ROLE = 'implementer'
  try {
    for (const args of [['resume', id, '--foreground'], ['_exec', id]]) await assert.rejects(cli(args), /never by an Ardhan agent/, args[0])
  } finally { delete process.env.ARDHAN_ROLE }
  assert.ok(!existsSync(join(h.bin, 'seen.json')))
  assert.equal(h.store.get(id).stage, 'paused')
})

test('audit: _exec runs only the audit that was handed to it', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('limit')
  await audit(repo)
  const [{ id }] = h.runs()
  unlinkSync(join(h.bin, 'seen.json'))
  await assert.rejects(cli(['_exec', id]), /started by ardhan itself/) // no lock handed over
  h.store.update(id, (x) => { x.stage = 'done' })
  takeLock(id)
  await assert.rejects(cli(['_exec', id]), /is done: nothing to execute/)
  assert.ok(!existsSync(join(h.bin, 'seen.json')))
})

test('audit: a stop right after the launch, before the executor listens, still cancels it', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('hang')
  await cli(['audit', '--repo', repo])
  const [{ id }] = h.runs()
  await cli(['stop', id])
  assert.equal(h.store.get(id).stage, 'cancelled')
  assert.ok(!existsSync(join(h.bin, 'seen.json')), 'claude never started')
  assert.deepEqual(h.work(), [])
})

test('a project check named audit has no agent in follow', () => {
  const at = 1_000_000
  const rec = {
    id: 'A-1', goal: 'g', stage: 'checks', usage: {},
    steps: [{ key: 'check:audit', label: 'audit', state: 'running', startedAt: at }],
    agents: [{ id: 'x', role: 'implementer', model: 'claude-opus-5-5', status: 'running', startedAt: at, activity: 'Edit app.js' }],
  }
  const step = followLines(undefined, rec, { seen: new Map() }).find((l) => l.includes('step 1 of'))
  assert.doesNotMatch(step, /Opus|Edit app\.js/)
  assert.doesNotMatch(nowLine(rec), /Opus|Edit app\.js/)
})

test('audit: a report saved before a failed cleanup is named on its own line by status and follow', { skip: process.getuid?.() === 0 && 'root removes it anyway' }, async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.stuck()
  assert.equal((await audit(repo)).code, 4)
  const r = h.runs()[0]
  try {
    assert.equal(r.stage, 'blocked')
    assert.equal(r.blocked.reason, 'cleanup_failed')
    const line = `Report: ${join(h.ardhan, 'audits', `${r.id}.md`)}`
    for (const cmd of ['status', 'follow']) {
      const { text } = await cli([cmd, r.id])
      assert.ok(text.split('\n').includes(line), `${cmd}:\n${text}`)
    }
  } finally { chmodSync(join(r.audit.work, 'stuck'), 0o755) }
})

test('audit: inherited GIT_DIR and GIT_WORK_TREE do not change which repository --repo audits', async () => {
  const h = setup()
  const { repo, tip } = await makeRepo()
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(run, other, ['init', '-q', '-b', 'main'])
  Object.assign(process.env, { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other })
  let res
  try { res = await audit(repo) } finally { delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE }
  assert.equal(res.code, 0, res.text)
  assert.equal(h.runs()[0].repo, realpathSync(repo))
  assert.equal(h.seen().head, tip)
})

test('audit: status of a blocked audit shows the cause and says to fix it first', async () => {
  const h = setup()
  const { repo, root } = await makeRepo()
  await git(run, join(root, 'origin.git'), ['symbolic-ref', 'HEAD', 'refs/heads/gone'])
  assert.equal((await audit(repo)).code, 4)
  const lines = (await cli(['status', h.runs()[0].id])).text.split('\n')
  assert.ok(lines.includes('Cause: origin names no default branch: set "base" in the project settings'), lines.join('\n'))
  assert.equal(lines.at(-1), 'You: fix that cause first, then run ardhan audit again')
})

test('audit: a background resume of a paused audit is handed to its executor and ends done', async () => {
  const h = setup()
  const { repo } = await makeRepo()
  h.mode('limit')
  await audit(repo)
  const [{ id }] = h.runs()
  h.mode('report')
  assert.equal((await cli(['resume', id])).code, 0)
  await until('the report', () => h.store.get(id).executor?.endedAt && h.store.get(id).stage === 'done')
})
