// Self-improvement: the retro files lessons about Ardhan itself, a repeated one is fixed on Ardhan's own repo and landed
// with a fast-forward push when the diff keeps the rules (locked files, no fewer or skipped tests); `ardhan self revert`
// undoes it. The user's corrections (re-plan, stop, a resume note) become facts for the retro.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git, FALLBACK_IDENTITY } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { retroPrompt } from '../src/briefs.js'
import { loadLessons, addLessons, updateLesson, factsOf, SELF } from '../src/lessons.js'
import { nextIssue, guardDiff, landFix, revertFix, selfGoal, selfView, LOCKED, SELF_HITS, MAX_LANDS_PER_DAY } from '../src/self.js'
import { privateBlocker, privatePattern, redactPrivate } from '../src/private.js'
import { onTool } from '../src/hook.js'
import { main } from '../bin/ardhan.mjs'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const terms = (text) => { mkdirSync(join(process.env.ARDHAN_HOME, 'private'), { recursive: true }); writeFileSync(join(process.env.ARDHAN_HOME, 'private', 'terms.txt'), text) }
const home = () => { process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-self-')); terms('# names\nzebracorp\n'); return process.env.ARDHAN_HOME }
const sh = async (dir, ...args) => { const r = await git(run, dir, args); assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }

/** A bare origin with main (one source file, one test file) and a clone of it. */
async function origin() {
  const root = mkdtempSync(join(tmpdir(), 'ardhan-self-repo-'))
  const bare = join(root, 'origin.git')
  await sh(root, 'init', '-q', '--bare', '-b', 'main', bare)
  const repo = join(root, 'clone')
  await sh(root, 'clone', '-q', bare, repo)
  await sh(repo, 'config', 'user.email', 't@t')
  await sh(repo, 'config', 'user.name', 't')
  mkdirSync(join(repo, 'src'))
  mkdirSync(join(repo, 'test'))
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(repo, 'src', 'hook.js'), '// guard\n')
  writeFileSync(join(repo, 'test', 'a.test.mjs'), "test('one', () => {})\ntest('two', () => {})\n")
  await sh(repo, 'add', '-A')
  await sh(repo, 'commit', '-q', '-m', 'init')
  await sh(repo, 'push', '-q', 'origin', 'main')
  return { bare, repo }
}

/** Commit `files` on a new branch of `repo` from `base`; → the new head. */
async function change(repo, files, base = 'main') {
  await sh(repo, 'checkout', '-q', '-B', 'fix', base)
  for (const [p, t] of Object.entries(files)) writeFileSync(join(repo, p), t)
  await sh(repo, 'add', '-A')
  await sh(repo, 'commit', '-q', '-m', 'fix')
  const h = await sh(repo, 'rev-parse', 'HEAD')
  await sh(repo, 'checkout', '-q', 'main')
  return h
}

test('nextIssue: due after SELF_HITS runs; landed, given up, tried out and the daily cap skip', () => {
  const now = Date.now()
  const l = (id, hits, fix) => ({ id, text: id, hits, at: now, ...(fix && { fix }) })
  assert.equal(SELF_HITS, 2)
  assert.equal(nextIssue([l('a', 1)]), null)
  assert.equal(nextIssue([l('a', 2), l('b', 3)], now).id, 'b')
  assert.equal(nextIssue([l('a', 5, { landedAt: now }), l('b', 5, { gaveUp: true }), l('c', 5, { attempts: 2 })], now), null)
  assert.equal(nextIssue([l('a', 5, { attempts: 1, failed: 'x' })], now).id, 'a') // one failed try: once more
  const landed = Array.from({ length: MAX_LANDS_PER_DAY }, (_, i) => l(`x${i}`, 2, { landedAt: now - 1000 }))
  assert.equal(nextIssue([...landed, l('d', 9)], now), null)
  assert.equal(nextIssue([...landed, l('d', 9)], now + 25 * 3600_000).id, 'd')
  assert.match(selfView([l('a', 1), l('b', 2)]), /waits for 1 more run[\s\S]*next to fix[\s\S]*a self-fix starts/)
})

test('selfGoal has the redacted issue and the locked files, and names no run', () => {
  home()
  const text = `Stop no-op rounds, seen for ZebraCorp in ${'/ho' + 'me/zoe/work'} with password=hunter2secret and ${'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc'}.`
  const g = selfGoal({ id: 'i1', text, hits: 2, runs: ['A-zebra-shop-1', 'A-2'] }, privatePattern())
  assert.match(g, /in 2 runs[\s\S]*Stop no-op rounds, seen for <PRIVATE>[\s\S]*src\/approval\.js/)
  assert.doesNotMatch(g, /zebra|A-2|zoe|hunter2|4eC39/i)
  for (const f of ['src/approval.js', 'src/hook.js', 'src/self.js', 'package.json']) assert.ok(LOCKED.includes(f))
})

test('guardDiff: a clean change passes; locked files, deleted or fewer tests and skipped tests are refused', async () => {
  const { repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const ok = await change(repo, { 'src/a.js': 'export const a = 2\n', 'test/a.test.mjs': "test('one', () => {})\ntest('two', () => {})\ntest('three', () => {})\n" })
  assert.deepEqual(await guardDiff(run, repo, base, ok), { ok: true, reasons: [] })
  const locked = await change(repo, { 'src/hook.js': '// weaker\n' })
  assert.match((await guardDiff(run, repo, base, locked)).reasons.join(), /locked file src\/hook\.js/)
  const fewer = await change(repo, { 'test/a.test.mjs': "test('one', () => {})\n" })
  assert.match((await guardDiff(run, repo, base, fewer)).reasons.join(), /fewer tests \(2 → 1\)/)
  const skipped = await change(repo, { 'test/a.test.mjs': "test('one', () => {})\ntest.skip('two', () => {})\n" })
  assert.match((await guardDiff(run, repo, base, skipped)).reasons.join(), /skips or focuses/)
  await sh(repo, 'checkout', '-q', '-B', 'del', 'main')
  await sh(repo, 'rm', '-q', 'test/a.test.mjs')
  await sh(repo, 'commit', '-q', '-m', 'del')
  assert.match((await guardDiff(run, repo, base, await sh(repo, 'rev-parse', 'HEAD'))).reasons.join(), /deletes the test file/)
  await sh(repo, 'checkout', '-q', 'main')
})

/** A READY self-fix run record for `head`, its issue saved under SELF, and a stub engine. */
async function readyRun(repo, head, base) {
  const store = new Store()
  addLessons(SELF, [{ text: 'Ardhan repeats no-op repair rounds.', runId: 'A-1' }])
  const [issue] = loadLessons(SELF)
  const wt = join(mkdtempSync(join(tmpdir(), 'ardhan-self-wt-')), 'wt')
  await sh(repo, 'worktree', 'add', '-q', '--detach', wt, head)
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'fix it' }))
  store.update(r.id, (x) => { x.stage = 'ready'; x.outcome = 'READY'; x.ready = { head }; x.self = { issue: issue.id }; x.base = 'main'; x.worktree = { path: wt, branch: 'fix', baseCommit: base } })
  const notes = []
  const engine = { baseBranch: async (x) => x.base, log: (_, t) => notes.push(t), notify: (_, t) => notes.push(`notify: ${t}`), removeWorktree: async () => true }
  return { h: { run, store, engine }, id: r.id, issue, notes }
}

test('landFix: a READY clean fix fast-forwards origin/main and the clean local checkout; revert undoes it', async () => {
  home()
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const fixed = await change(repo, { 'src/a.js': 'export const a = 2\n' })
  const { h, id, issue, notes } = await readyRun(repo, fixed, base)
  const res = await landFix(h, id)
  assert.deepEqual(res, { landed: true, head: fixed })
  assert.equal(await sh(bare, 'rev-parse', 'main'), fixed)
  assert.equal(await sh(repo, 'rev-parse', 'HEAD'), fixed) // on main and clean: updated
  const saved = loadLessons(SELF).find((l) => l.id === issue.id)
  assert.deepEqual([saved.fix.head, saved.fix.base, saved.fix.branch], [fixed, base, 'main'])
  assert.equal(h.store.get(id).stage, 'done')
  assert.match(notes.join('\n'), /notify: Ardhan fixed itself[\s\S]*ardhan self revert/)
  assert.equal(nextIssue(loadLessons(SELF)), null)

  const text = await revertFix(h, issue.id, { repo })
  assert.match(text, /Reverted the self-fix .* the local checkout is updated\. Ardhan will not try this issue again/)
  assert.equal(readFileSync(join(repo, 'src', 'a.js'), 'utf8'), 'export const a = 1\n')
  assert.equal(await sh(repo, 'log', '-1', '--format=%an %ae %cn %ce', 'origin/main'), 't t@t t t@t') // the revert commit has the repo's identity
  assert.equal(await sh(bare, 'rev-parse', 'main'), await sh(repo, 'rev-parse', 'HEAD'))
  await assert.rejects(revertFix(h, issue.id, { repo }), /already reverted/)
})

test('revertFix: a repo with no git identity gets revert commits by the operating-system user', async () => {
  home()
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const fixed = await change(repo, { 'src/a.js': 'export const a = 2\n' })
  const { h, id, issue } = await readyRun(repo, fixed, base)
  assert.equal((await landFix(h, id)).landed, true)
  await sh(repo, 'config', '--unset', 'user.name')
  await sh(repo, 'config', '--unset', 'user.email')
  const bare0 = (argv, o = {}) => run(argv, { ...o, env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...o.env } }) // no global identity either
  await revertFix({ ...h, run: bare0 }, issue.id, { repo })
  assert.equal(await sh(bare, 'log', '-1', '--format=%an %ae %cn %ce', 'main'), `${FALLBACK_IDENTITY.name} ${FALLBACK_IDENTITY.email} ${FALLBACK_IDENTITY.name} ${FALLBACK_IDENTITY.email}`)
})

test('landFix: a locked file or a moved main is not landed; nothing is pushed; only a rule break counts as an attempt', async () => {
  home()
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const locked = await change(repo, { 'src/hook.js': '// weaker\n' })
  const a = await readyRun(repo, locked, base)
  assert.match((await landFix(a.h, a.id)).reason, /locked file src\/hook\.js/)
  assert.equal(await sh(bare, 'rev-parse', 'main'), base)
  assert.equal(loadLessons(SELF)[0].fix.attempts, 1)

  home()
  const fixed = await change(repo, { 'src/a.js': 'export const a = 2\n' })
  writeFileSync(join(repo, 'src', 'b.js'), 'x\n') // someone else lands on main meanwhile
  await sh(repo, 'add', '-A')
  await sh(repo, 'commit', '-q', '-m', 'other')
  await sh(repo, 'push', '-q', 'origin', 'main')
  const moved = await sh(repo, 'rev-parse', 'HEAD')
  const b = await readyRun(repo, fixed, base)
  assert.match((await landFix(b.h, b.id)).reason, /moved since the run started/)
  assert.equal(await sh(bare, 'rev-parse', 'main'), moved)
  assert.equal(loadLessons(SELF)[0].fix.attempts, 0)

  b.h.store.update(b.id, (x) => { x.stage = 'blocked'; x.outcome = 'BLOCKED'; x.blocked = { reason: 'no_progress' } })
  assert.match((await landFix(b.h, b.id)).reason, /ended BLOCKED \(no_progress\)/)
})

test('retro: Ardhan lessons go to SELF, a repeat bumps the known issue it names, a self-fix run files none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-self-retro-'))
  await sh(dir, 'init', '-q', '-b', 'main')
  home()
  addLessons(SELF, [{ text: 'Ardhan repeats no-op repair rounds.', runId: 'A-0' }])
  const known = loadLessons(SELF)[0]
  let prompt = ''
  const runAgent = async (a) => { prompt = a.prompt; return { ok: true, text: '', structured: { lessons: [
    { text: 'Use pnpm here.', kind: 'build', about: 'repo', same_as: '' },
    { text: 'Escalate after one no-op repair round instead of repeating it.', kind: 'process', about: 'ardhan', same_as: known.id },
  ] } } }
  const store = new Store()
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo: dir, goal: 'g' }))
  store.update(r.id, (x) => { x.stage = 'ready'; x.outcome = 'READY'; x.corrections = [{ kind: 'note', text: 'keep the old API', stage: 'ready' }] })
  const out = await engine.retro(r.id)
  assert.deepEqual([out.added, out.self], [1, { added: 0, bumped: 1 }])
  assert.match(prompt, new RegExp(`known-ardhan-issues\\n${known.id}: Ardhan repeats`))
  assert.match(prompt, /the user: sent the run back at ready with this note: "keep the old API"/)
  assert.deepEqual(loadLessons(dir).map((l) => l.text), ['Use pnpm here.'])
  const issue = loadLessons(SELF)[0]
  assert.deepEqual([issue.hits, issue.runs], [2, ['A-0', r.id]])
  assert.equal(nextIssue(loadLessons(SELF)).id, known.id)

  const s = store.save(newRun(store, { sessionId: 's', repo: dir, goal: 'self' }))
  store.update(s.id, (x) => { x.stage = 'ready'; x.outcome = 'READY'; x.self = { issue: known.id }; x.corrections = [{ kind: 'stop', stage: 'implement' }] })
  await engine.retro(s.id)
  assert.equal(loadLessons(SELF)[0].hits, 2) // a self-fix never feeds itself

  updateLesson(SELF, known.id, (l) => { l.fix = { gaveUp: true } })
  const g = store.save(newRun(store, { sessionId: 's', repo: dir, goal: 'g2' }))
  store.update(g.id, (x) => { x.stage = 'ready'; x.outcome = 'READY'; x.corrections = [{ kind: 'note', text: 'again', stage: 'ready' }] })
  await engine.retro(g.id)
  assert.match(prompt, new RegExp(`known-ardhan-issues\\n${known.id}: Ardhan repeats`), 'a given-up issue is still offered, so a repeat bumps it rather than filing it anew')
  assert.deepEqual([loadLessons(SELF).length, loadLessons(SELF)[0].hits, nextIssue(loadLessons(SELF))], [1, 3, null])
})

test('factsOf: the user\'s corrections come first; a stopped run yields only them; an MR edited by hand is a fact', () => {
  assert.deepEqual(factsOf({ stage: 'cancelled', corrections: [{ kind: 'stop', stage: 'implement' }], history: [{ round: 1, items: ['x'] }] }), ['the user: stopped the run during implement'])
  assert.deepEqual(factsOf({ stage: 'cancelled' }), [])
  const f = factsOf({ stage: 'ready', outcome: 'READY', history: [{ round: 1 }], corrections: [{ kind: 'replan', from: 'Add X', text: 'Add X without a migration' }], notes: [{ text: 'the MR description was edited outside Ardhan: kept it, not replaced' }] })
  assert.match(f[0], /rejected an earlier spec \("Add X"\) and asked for this instead: "Add X without a migration"/)
  assert.ok(f.some((x) => /edited the MR description by hand/.test(x)))
  assert.match(retroPrompt(['x']), /known-ardhan-issues\n\(none\)/)
})

test('hook: a chat agent can never run ardhan self-fix', async () => {
  const h = home()
  for (const command of ['ardhan self-fix abc', 'node bin/ardhan.mjs self-fix abc --host hermes', 'echo hi && ardhan self-fix x']) {
    const res = await onTool({ tool_name: 'terminal', tool_input: { command }, session_id: 's' }, { host: 'hermes', home: h })
    assert.equal(res?.decision, 'block', command)
    assert.match(res.reason, /started by Ardhan itself/)
  }
  assert.equal(await onTool({ tool_name: 'terminal', tool_input: { command: 'ardhan self' }, session_id: 's' }, { host: 'hermes', home: h }), null)
})

test('self-fix: off unless config.json says `"selfImprove": true`; `ardhan self` says so', async () => {
  const h = home()
  const say = async (...argv) => { const lines = []; assert.equal(await main([...argv, '--host', 'terminal'], (s) => lines.push(s)), 0); return lines.join('\n') }
  for (const config of [null, {}, { selfImprove: false }, { selfImprove: 'true' }]) {
    if (config) writeFileSync(join(h, 'config.json'), JSON.stringify(config))
    assert.match(await say('self-fix', 'x'), /^Self-improvement is off\./, JSON.stringify(config))
    assert.match(await say('self'), /Self-improvement is off\./, JSON.stringify(config))
  }
  writeFileSync(join(h, 'config.json'), JSON.stringify({ selfImprove: true }))
  assert.match(await say('self-fix', 'x'), /not the one due now/)
  assert.doesNotMatch(await say('self'), /Self-improvement is off/)
})

test('landFix: a commit that ever held a key is not pushed', async () => {
  home()
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const held = await change(repo, { 'src/a.js': `export const a = '${'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc'}'\n` })
  const clean = await change(repo, { 'src/a.js': 'export const a = 2\n' }, held)
  const { h, id } = await readyRun(repo, clean, base)
  assert.match((await landFix(h, id)).reason, /^not pushed: 1 secret/)
  assert.equal(await sh(bare, 'rev-parse', 'main'), base)
})

test('privatePattern: needs a usable terms.txt, and adds the projects and tickets of the run records', () => {
  const h = home()
  const re = privatePattern([{ repo: 'E:\\work\\blue-heron-web' }, { repo: '/p/web' }, { repo: '/p/agent-ardhan' }, { repo: '/p/x', ticket: { key: 'QUUX-12' } }])
  for (const s of ['ZEBRACORP', 'blue-heron-web', 'BlueHeronWeb', 'blue heron web', 'QUUX-7']) assert.ok(re.test(s), s)
  for (const s of ['the web page', 'agent-ardhan', 'PROJ-12', 'src/engine.js']) assert.ok(!re.test(s), s)
  assert.equal(redactPrivate('fix zebracorp and ZebraCorp', re), 'fix <PRIVATE> and <PRIVATE>')
  for (const [text, why] of [['# only a comment\n', /no private names/], ['zebra(\n', /not a valid regular expression/], ['a*\n', /matches any text/]]) { terms(text); assert.throws(() => privatePattern(), (e) => why.test(e.message) && !e.message.includes('zebra')) }
  rmSync(join(h, 'private'), { recursive: true })
  assert.throws(() => privatePattern(), /no private names/)
})

test('landFix: a private name anywhere in the outgoing commits is not pushed, and the reason does not hold it', async () => {
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const refused = async (head, where) => {
    home()
    const { h, id, notes } = await readyRun(repo, head, base)
    const { landed, reason } = await landFix(h, id)
    assert.equal(landed, false, String(where))
    assert.match(reason, where)
    assert.doesNotMatch(reason + notes.join(), /zebra/i)
    assert.equal(await sh(bare, 'rev-parse', 'main'), base)
  }
  const three = "test('one', () => {})\ntest('two', () => {})\n"
  await refused(await change(repo, { 'src/a.js': '// as at ZebraCorp\n' }), /src\/a\.js/)
  await refused(await change(repo, { 'test/a.test.mjs': `${three}// zebracorp\n` }), /test\/a\.test\.mjs/) // the secret scan skips test files, this does not
  await refused(await change(repo, { 'src/zebracorp.js': '' }), /src\/<PRIVATE>\.js/)
  await refused(await change(repo, { 'src/a.js': `// ${'/ho' + 'me/zoe/x'}\n` }), /src\/a\.js/)
  await refused(await change(repo, { 'src/i.png': 'a\0b' }), /src\/i\.png \(a binary file\)/)
  const once = await change(repo, { 'src/a.js': '// zebracorp\n' })
  await refused(await change(repo, { 'src/a.js': 'export const a = 3\n' }, once), /src\/a\.js/) // removed again: the first commit would still be sent
  await sh(repo, 'checkout', '-q', '-B', 'msg', 'main')
  await sh(repo, 'commit', '-q', '--allow-empty', '-m', 'fix: a', '-m', '- seen at ZebraCorp')
  await refused(await sh(repo, 'rev-parse', 'HEAD'), /its message/)
  await sh(repo, 'checkout', '-q', '-B', 'mail', 'main')
  await sh(repo, '-c', 'user.email=me@zebracorp.test', 'commit', '-q', '--allow-empty', '-m', 'fix: b')
  await refused(await sh(repo, 'rev-parse', 'HEAD'), /its author address/)
  await sh(repo, 'checkout', '-q', 'main')
})

test('landFix: no terms.txt, nothing pushed and no attempt used; a commit log that cannot be read is refused', async () => {
  home()
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const { h, id } = await readyRun(repo, await change(repo, { 'src/a.js': 'export const a = 2\n' }), base)
  terms('')
  assert.match((await landFix(h, id)).reason, /no private names listed/)
  assert.equal(loadLessons(SELF)[0].fix.attempts, 0)
  assert.equal(await sh(bare, 'rev-parse', 'main'), base)
  assert.match(await privateBlocker(async () => ({ code: 1, stdout: '', stderr: 'x' }), repo, /x/), /could not be read/)
})

test('publish: a self-fix sends no branch and opens no MR; the same run without the mark does push', async () => {
  home()
  const { bare, repo } = await origin()
  const base = await sh(repo, 'rev-parse', 'HEAD')
  const { h, id } = await readyRun(repo, await change(repo, { 'src/a.js': 'export const a = 2\n' }), base)
  const wt = h.store.get(id).worktree.path
  await sh(wt, 'checkout', '-q', '-b', 'self-fix-branch')
  h.store.update(id, (x) => { x.stage = 'implement'; x.worktree.branch = 'self-fix-branch' })
  const calls = []
  const spy = async (argv, o) => { calls.push(argv.join(' ')); return /^(?:gh|glab)\b/.test(argv[0]) ? { code: 1, stdout: '', stderr: 'no forge here' } : run(argv, o) }
  const engine = new Engine({ run: spy, store: h.store, roles: () => resolveRoles(catalog), remoteUrl: 'https://github.com/o/r.git' })
  assert.deepEqual(await engine.publish(id, 'start'), { skipped: true })
  assert.deepEqual(calls, [])
  assert.equal(await sh(bare, 'branch', '--list', 'self-fix-branch'), '')
  h.store.update(id, (x) => { delete x.self })
  await engine.publish(id, 'start')
  assert.match(await sh(bare, 'branch', '--list', 'self-fix-branch'), /self-fix-branch/)
})

test('self-fix: without a list of private names it does not start, and `ardhan self` says so', async () => {
  const h = home()
  writeFileSync(join(h, 'config.json'), JSON.stringify({ selfImprove: true }))
  for (const runId of ['A-1', 'A-2']) addLessons(SELF, [{ text: 'Ardhan repeats no-op repair rounds.', runId }])
  terms('')
  const say = async (...argv) => { const lines = []; assert.equal(await main([...argv, '--host', 'terminal'], (s) => lines.push(s)), 0); return lines.join('\n') }
  assert.match(await say('self-fix', loadLessons(SELF)[0].id), /^No self-fix: no private names listed/)
  assert.match(await say('self'), /No self-fix starts: no private names listed/)
  assert.deepEqual(new Store().list(10), [])
})
