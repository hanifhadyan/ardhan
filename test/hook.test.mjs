import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Store } from '../src/store.js'
import { onPrompt, onTool, onStop, guardedCommand } from '../src/hook.js'

const run = nodeRunner()
const tmp = (p) => mkdtempSync(join(tmpdir(), p))

// Payload shapes of the three hosts.
const hermes = {
  prompt: (sid, text) => ({ hook_event_name: 'pre_llm_call', session_id: sid, cwd: '/x', extra: { user_message: text } }),
  tool: (sid, command) => ({ hook_event_name: 'pre_tool_call', tool_name: 'terminal', tool_input: { command }, session_id: sid, cwd: '/x', extra: {} }),
  stop: (sid, cwd, attempt = 1) => ({ hook_event_name: 'post_llm_call', session_id: sid, cwd, extra: { attempt } }),
}
const claude = {
  prompt: (sid, text) => ({ session_id: sid, cwd: '/x', hook_event_name: 'UserPromptSubmit', prompt: text }),
  tool: (sid, command) => ({ session_id: sid, cwd: '/x', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
  stop: (sid, cwd, active = false) => ({ session_id: sid, cwd, hook_event_name: 'Stop', stop_hook_active: active }),
}
const HOSTS = { hermes, 'claude-code': claude, codex: claude } // Codex sends the Claude Code shape

async function makeRepo() {
  const dir = tmp('ardhan-hook-repo-')
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('src/app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' } }))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v)
  try { return await fn() } finally { for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v) }
}

test('guardedCommand: approve and ship, also through node and flags; not ship-preview or other tools', () => {
  const cmd = (command, tool_name = 'Bash') => guardedCommand({ tool_name, tool_input: { command } })
  assert.equal(cmd('ardhan approve A-1-ab --sha abcdef123456'), 'approve')
  assert.equal(cmd('ardhan ship A-1-ab --head abcdef123456'), 'ship')
  assert.equal(cmd('node /opt/agent-ardhan/bin/ardhan.mjs approve A-1-ab --sha abcdef123456'), 'approve')
  assert.equal(cmd('cd repo && ardhan --host hermes ship A-1-ab', 'terminal'), 'ship')
  assert.equal(cmd('ardhan --json approve A-1-ab', 'shell'), 'approve')
  assert.equal(cmd('ardhan ship-preview A-1-ab'), null)
  assert.equal(cmd('ardhan status'), null)
  assert.equal(cmd('npm test'), null)
  assert.equal(cmd('ardhan approve A-1-ab', 'Edit'), null) // not a shell tool
})

for (const [host, p] of Object.entries(HOSTS)) {
  test(`${host}: approve/ship needs the human's yes after the spec was shown`, async () => {
    const home = tmp('ardhan-hook-home-')
    const store = new Store(home)
    const shownAt = Date.now() - 10_000
    store.save({ id: 'A-1-aaaa', stage: 'approve', shownAt })
    const ctx = { host, home }
    const approve = p.tool('s1', 'ardhan approve A-1-aaaa --sha abcdef123456')

    // no message from the human yet
    assert.equal((await onTool(approve, ctx)).decision, 'block')
    // a yes sent before the spec was shown does not count
    store.update('A-1-aaaa', (r) => { r.shownAt = Date.now() + 60_000 })
    await onPrompt(p.prompt('s1', 'yes'), ctx)
    assert.match((await onTool(approve, ctx)).reason, /before I showed you/)
    store.update('A-1-aaaa', (r) => { r.shownAt = shownAt })
    // a message that is not a yes
    await onPrompt(p.prompt('s1', 'what does AC3 mean?'), ctx)
    assert.match((await onTool(approve, ctx)).reason, /not a clear yes/)
    // another session's yes does not count
    await onPrompt(p.prompt('s2', 'yes'), ctx)
    assert.equal((await onTool(approve, ctx)).decision, 'block')
    // a yes after the spec was shown
    await onPrompt(p.prompt('s1', 'yes, go ahead'), ctx)
    assert.equal(await onTool(approve, ctx), null)
    assert.equal(await onTool(p.tool('s1', 'node /x/bin/ardhan.mjs approve A-1-aaaa --sha abcdef123456'), ctx), null)
    // ship uses the same rule, a refusal blocks it, other commands never block
    await onPrompt(p.prompt('s1', 'not yet'), ctx)
    assert.equal((await onTool(p.tool('s1', 'ardhan ship A-1-aaaa --head abcdef123456'), ctx)).decision, 'block')
    assert.equal(await onTool(p.tool('s1', 'ardhan ship-preview A-1-aaaa'), ctx), null)
    assert.equal(await onTool(p.tool('s1', 'npm test'), ctx), null)
  })
}

test('approve of a run that was never shown is blocked even after a yes', async () => {
  const home = tmp('ardhan-hook-home-')
  new Store(home).save({ id: 'A-2-bbbb', stage: 'approve' })
  await onPrompt(claude.prompt('s1', 'yes'), { host: 'codex', home })
  assert.match((await onTool(claude.tool('s1', 'ardhan approve A-2-bbbb --sha abcdef123456'), { host: 'codex', home })).reason, /not shown you/)
})

test('guardedCommand: ardhan run, also through wrappers; a plan whose goal says run is a plan', () => {
  const cmd = (command, tool_name = 'Bash') => guardedCommand({ tool_name, tool_input: { command } })
  for (const c of ['ardhan run "fix x"', 'ardhan run --repo /r "fix x"', 'ardhan --host hermes run --repo /r 12', 'node /opt/agent-ardhan/bin/ardhan.mjs run "x"',
    'timeout 60 ardhan run "x"', 'bash -c "ardhan run x"', 'echo "ardhan run x" | sh', 'ardhan run --answer A-1-ab "10%"', 'cd /r && ardhan run --no-auto x']) assert.equal(cmd(c), 'run', c)
  for (const c of ['echo "ardhan run x"', 'git commit -m "ardhan run flow"', 'ardhan plan "npm run x"', 'ardhan plan npm run x', 'ardhan plan --repo /r "npm run build then test"',
    'bash -c "ardhan plan --repo /r \'npm run x\'"', 'npm run test', 'timeout 60 ardhan plan run']) assert.equal(cmd(c), null, c)
  assert.equal(cmd('ardhan plan x; ardhan run y'), 'run')
})

for (const [host, p] of Object.entries(HOSTS)) {
  test(`${host}: an agent's ardhan audit is blocked with no user message and passes after one, wrapped too`, async () => {
    const home = tmp('ardhan-hook-home-')
    const ctx = { host, home }
    const go = (cmd) => onTool(p.tool('s1', cmd), ctx)
    const calls = ['ardhan audit', 'ardhan audit --repo /r docs/prd.md', 'ardhan --host hermes audit', 'node /opt/agent-ardhan/bin/ardhan.mjs audit',
      'timeout 60 ardhan audit', 'bash -c "ardhan audit"', "echo 'ardhan audit' | sh"]
    for (const c of calls) assert.equal((await go(c))?.decision, 'block', c)
    assert.match((await go('ardhan audit --no-auto')).reason, /needs a message from the user/) // --no-auto is no way past
    for (const c of ['ardhan plan "audit the logs"', 'npm audit', 'git commit -m "ardhan audit flow"']) assert.equal(await go(c), null, c)
    await onPrompt(p.prompt('s1', 'review the whole codebase'), ctx)
    for (const c of calls) assert.equal(await go(c), null, c)
  })
}

for (const [host, p] of Object.entries(HOSTS)) {
  test(`${host}: audit or run as a flag value hides neither ship, approve and review-post nor audit`, async () => {
    const home = tmp('ardhan-hook-home-')
    const ctx = { host, home }
    const go = (cmd) => onTool(p.tool('s1', cmd), ctx)
    new Store(home).save({ id: 'A-1-aaaa', stage: 'ready' })
    const wraps = [(c) => c, (c) => `bash -c "${c}"`, (c) => `echo '${c}' | sh`, (c) => `mywrap ${c}`, (c) => `python3 -c "os.system('${c}')"`]
    const calls = { ship: 'ardhan --session audit ship A-1-aaaa --head abcdef123456 --preview abcdef123456', approve: 'ardhan --session audit approve A-1-aaaa --sha abcdef123456',
      'review-post': 'ardhan --repo audit review-post A-1-aaaa --sha abcdef123456', audit: 'ardhan --session run audit --no-auto' }
    const each = Object.entries(calls).flatMap(([sub, c]) => wraps.map((w) => [sub, w(c)]))
    for (const [sub, c] of each) assert.equal(guardedCommand({ tool_name: 'Bash', tool_input: { command: c } }), sub, c)
    await onPrompt(p.prompt('s1', 'how does it stand?'), ctx)
    for (const [sub, c] of each) if (sub !== 'audit') assert.equal((await go(c))?.decision, 'block', c)
  })

  test(`${host}: an agent's resume of an audit follows the audit's session rule; other resumes are not guarded`, async () => {
    const home = tmp('ardhan-hook-home-')
    const ctx = { host, home }
    const go = (cmd) => onTool(p.tool('s1', cmd), ctx)
    const calls = ['ardhan resume A-audit-shop', 'ardhan --session x resume --foreground A-audit-shop-2', 'timeout 60 ardhan resume A-audit-shop',
      'bash -c "ardhan resume A-audit-shop"', "echo 'ardhan resume A-audit-shop' | sh", 'mywrap ardhan resume A-audit-shop', 'ardhan resume "$RUN"',
      'echo A-audit-shop | xargs ardhan resume', 'xargs ardhan resume < ids']
    for (const c of calls) assert.equal((await go(c))?.decision, 'block', c)
    for (const c of ['ardhan resume', 'ardhan resume A-1-aaaa', 'bash -c "ardhan resume A-1-aaaa"', 'ardhan status A-audit-shop', 'ardhan plan "resume A-audit-shop"']) assert.equal(await go(c), null, c)
    await onPrompt(p.prompt('s1', 'go on with the audit'), ctx)
    for (const c of calls) assert.equal(await go(c), null, c)
  })
}

for (const [host, p] of Object.entries(HOSTS)) {
  test(`${host}: an agent's ardhan run, run --answer and ticket pass after any recorded user message, and are blocked with none`, async () => {
    const home = tmp('ardhan-hook-home-')
    const ctx = { host, home }
    const go = (cmd, sid = 's1') => onTool(p.tool(sid, cmd), ctx)
    const calls = ["ardhan run '#12' --repo /r", 'ardhan run --answer A-1-aaaa "10% off"', "ardhan ticket '#12' --repo /r", "timeout 60 ardhan run '#12'", "bash -c \"ardhan run '#12'\"", "echo 'ardhan run 12' | sh"]
    // no message in the session: blocked, and the reason says why
    for (const c of calls) assert.equal((await go(c)).decision, 'block', c)
    assert.match((await go('ardhan run x')).reason, /needs a message from the user/)
    // --no-auto only plans and waits for the user's yes: it passes even with no message
    for (const c of ["ardhan run '#12' --no-auto --repo /r", "ardhan ticket --repo /r --no-auto '#12'", "ardhan run '#12' --no-auto=1", "ardhan ticket '#12' --note x --no-auto"]) assert.equal(await go(c), null, c)
    // --no-auto as another flag's value, a comment or an empty value is not --no-auto (the CLI parses it the same way)
    for (const c of ["ardhan run '#12' --note --no-auto", "ardhan run '#12' --x --no-auto --repo /r", "ardhan ticket '#12' --no-auto=",
      "bash -c \"ardhan run '#12' # --no-auto\"", "ardhan run '#12' # --no-auto", "echo 'ardhan run 12 # --no-auto' | sh"]) assert.equal((await go(c))?.decision, 'block', c)
    // a user turn with no words (empty, blank, an image only) asks for nothing
    for (const m of ['', '   \n']) {
      await onPrompt(p.prompt('s1', m), ctx)
      assert.match((await go(calls[0])).reason, /needs a message from the user/, JSON.stringify(m))
    }
    // any recorded user message with words passes, whatever it says
    await onPrompt(p.prompt('s1', 'hey ardhan run this ticket'), ctx)
    for (const c of calls) assert.equal(await go(c), null, c)
    // another session has no message
    assert.equal((await go("ardhan run '#12'", 's2')).decision, 'block')
    // a later message is still a message
    await onPrompt(p.prompt('s1', 'thanks'), ctx)
    assert.equal(await go("ardhan run '#12'"), null)
  })
}

for (const [host, p] of Object.entries(HOSTS)) {
  test(`${host}: approve reads the first line of the user's last message; the lines after it are not judged`, async () => {
    const home = tmp('ardhan-hook-home-')
    const store = new Store(home)
    store.save({ id: 'A-1-aaaa', stage: 'approve', shownAt: Date.now() - 10_000 })
    const ctx = { host, home }
    const approve = () => onTool(p.tool('s1', 'ardhan approve A-1-aaaa --sha abcdef123456'), ctx)
    // a yes on the first line, then notes that would fail isApproval on their own
    await onPrompt(p.prompt('s1', 'I approve the spec 1 and 2\nfor spec 3, wait for the client first, but do not touch the login flow?'), ctx)
    assert.equal(await approve(), null)
    // a no on the first line blocks, a yes on a later line does not rescue it
    for (const t of ['no, wait\nyes, go ahead', 'hmm\nyes', 'what does it do?\nyes', '\nyes', 'not yet\nship it']) {
      await onPrompt(p.prompt('s1', t), ctx)
      assert.match((await approve()).reason, /not a clear yes/, t)
    }
    // a message sent before the spec was shown still blocks, even with a yes on its first line
    store.update('A-1-aaaa', (r) => { r.shownAt = Date.now() + 60_000 })
    await onPrompt(p.prompt('s1', 'yes\nthanks'), ctx)
    assert.match((await approve()).reason, /before I showed you/)
    // no shownAt: blocked
    store.update('A-1-aaaa', (r) => { delete r.shownAt })
    assert.match((await approve()).reason, /not shown you/)
  })
}

test('ship, proof and the other guarded steps still judge the whole message, not its first line', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  new Store(home).save({ id: 'A-1-aaaa', stage: 'review', shipShownAt: Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'yes\nbut wait, not yet'), ctx)
  assert.match((await onTool(claude.tool('s1', 'ardhan ship A-1-aaaa --head abcdef123456'), ctx)).reason, /not a clear yes/)
})

test('the run is the first positional after approve/ship, like the CLI; an unknown run is blocked', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  store.save({ id: 'A-3-real', stage: 'approve', shownAt: Date.now() + 60_000 }) // shown after the earlier yes
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  // an unknown id never falls through to the yes
  assert.match((await cmd('ardhan approve A-9-nope --sha abcdef123456')).reason, /no run A-9-nope/)
  assert.match((await cmd('ardhan ship A-9-nope --head abcdef123456')).reason, /no run A-9-nope/)
  // an `A-…` token in a path is not the run id: the real run (shown after the yes) is checked
  assert.match((await cmd('cd /tmp/A-x && ardhan approve A-3-real --sha abcdef123456')).reason, /before I showed you/)
  assert.match((await cmd('cd /tmp/A-x && ardhan --host codex approve A-3-real --sha abcdef123456')).reason, /before I showed you/)
  assert.match((await cmd('ardhan approve --sha abcdef123456 A-3-real')).reason, /before I showed you/)
  // a path token and no id: the CLI takes the active run, so does the hook
  assert.match((await cmd('cd /tmp/A-x && ardhan approve --sha abcdef123456')).reason, /before I showed you/)
  // after a fresh yes the real run passes
  store.update('A-3-real', (r) => { r.shownAt = Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  assert.equal(await cmd('cd /tmp/A-x && ardhan approve A-3-real --sha abcdef123456'), null)
  // no active run and no id: blocked
  store.update('A-3-real', (r) => { r.stage = 'done' })
  assert.match((await cmd('ardhan approve --sha abcdef123456')).reason, /no active run/)
})

test('onPrompt: a message that names Ardhan sends the chat agent to the skill; paths, notices and run agents do not', async () => {
  const home = tmp('ardhan-hook-home-')
  const hint = (text, vars = {}) => withEnv({ ARDHAN: undefined, ARDHAN_ROLE: undefined, ...vars }, () => onPrompt(claude.prompt('s1', text), { host: 'claude-code', home }))
  for (const t of ['hey ardhan we have small issue in this website\ncan you fix it?', 'Ardhan, fix Y', 'run this using ardhan.']) {
    const out = (await hint(t))?.hookSpecificOutput
    assert.equal(out?.hookEventName, 'UserPromptSubmit', t)
    assert.match(out.additionalContext, /Load the `ardhan` skill/)
  }
  const list = [{ type: 'text', text: 'hey ardhan fix this' }, { type: 'image_url', image_url: {} }] // a Hermes turn with a screenshot
  assert.ok(await withEnv({ ARDHAN: undefined, ARDHAN_ROLE: undefined }, () => onPrompt(hermes.prompt('s2', list), { host: 'hermes', home })))
  for (const t of ['fix the footer', 'read ~/.ardhan/config.json', 'open E:\\Tools\\ardhan\\src', 'edit bin/ardhan.mjs', 'load ardhan-run-ops', '/ardhan status', '[Background process p1 exited] ardhan follow A-x']) assert.equal(await hint(t), null, t)
  assert.equal(await hint("You are Ardhan's planner.", { ARDHAN_ROLE: 'planner' }), null)
  assert.equal(await hint('hey ardhan', { ARDHAN: 'off' }), null)
})

test('onPrompt stores the human message per host and session', async () => {
  const home = tmp('ardhan-hook-home-')
  await onPrompt(hermes.prompt('abc', 'hello'), { host: 'hermes', home })
  await onPrompt(claude.prompt('abc', 'hi there'), { host: 'claude-code', home })
  const a = JSON.parse(readFileSync(join(home, 'sessions', 'hermes-abc.json'), 'utf8'))
  const b = JSON.parse(readFileSync(join(home, 'sessions', 'claude-code-abc.json'), 'utf8'))
  assert.equal(a.text, 'hello')
  assert.equal(b.text, 'hi there')
  assert.ok(Math.abs(a.at - Date.now()) < 5000)
  assert.equal(await onPrompt({ session_id: 'abc' }, { host: 'codex', home }), null) // no text: nothing stored
  assert.equal(existsSync(join(home, 'sessions', 'codex-abc.json')), false)
})

for (const [host, p] of Object.entries(HOSTS)) {
  test(`${host}: stop runs the check, blocks with a repair message, then lets a fixed change through`, async () => {
    const home = tmp('ardhan-hook-home-')
    const repo = await makeRepo()
    const ctx = { host, home }
    await onPrompt({ ...p.prompt('s1', 'change it'), cwd: repo }, ctx) // records the start point
    writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 3 // BUG\n')
    const bad = await onStop(p.stop('s1', repo), ctx)
    assert.equal(bad.decision, 'block')
    assert.match(bad.reason, /app\.js has a BUG/)
    assert.ok(existsSync(join(home, 'loop', `${host}-s1.json`)))
    // the host's retry flag: never block again
    assert.equal(await onStop(host === 'hermes' ? p.stop('s1', repo, 3) : p.stop('s1', repo, true), ctx), null)
    // repaired
    writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 4\n')
    assert.equal(await onStop(p.stop('s1', repo), ctx), null)
  })
}

test('stop does nothing when ARDHAN=off, in an Ardhan worktree, or outside a repo', async () => {
  const home = tmp('ardhan-hook-home-')
  const repo = await makeRepo()
  const ctx = { host: 'claude-code', home }
  await onPrompt({ ...claude.prompt('s1', 'go'), cwd: repo }, ctx)
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 3 // BUG\n')
  assert.equal(await withEnv({ ARDHAN: 'off' }, () => onStop(claude.stop('s1', repo), ctx)), null)
  assert.equal(await onStop(claude.stop('s1', join(tmp('ardhan-hook-x-'), 'ardhan', 'worktrees', 'repo')), ctx), null)
  assert.equal(await onStop(claude.stop('s1', tmp('ardhan-hook-nogit-')), ctx), null)
  assert.equal((await onStop(claude.stop('s1', repo), ctx)).decision, 'block') // still pending: nothing above consumed it
})

test('stop on the first turn without a prompt hook only records a start point', async () => {
  const home = tmp('ardhan-hook-home-')
  const repo = await makeRepo()
  writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 3 // BUG\n')
  assert.equal(await onStop(claude.stop('s9', repo), { host: 'claude-code', home }), null)
  assert.ok(JSON.parse(readFileSync(join(home, 'loop', 'claude-code-s9.json'), 'utf8')).base)
})

test('a compound command: every approve/ship in it must have its own fresh yes', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  const t0 = Date.now()
  store.save({ id: 'A-one', stage: 'approve', shownAt: t0 - 10_000 })
  store.save({ id: 'A-two', stage: 'ready', shownAt: t0 - 10_000, shipShownAt: t0 + 60_000 }) // push preview shown after the yes
  await onPrompt(claude.prompt('s1', 'yes, ship it'), ctx)
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  assert.equal(await cmd('ardhan approve A-one --sha abcdef123456'), null)
  assert.match((await cmd('ardhan approve A-one --sha abcdef123456 && ardhan ship A-two --head abcdef123456')).reason, /before I showed you/)
  assert.match((await cmd('ardhan ship A-two --head abcdef123456; ardhan approve A-one --sha abcdef123456')).reason, /before I showed you/)
  assert.match((await cmd('ardhan approve A-one --sha abcdef123456 && ardhan approve A-nope --sha abcdef123456')).reason, /no run A-nope/)
  store.update('A-two', (r) => { r.shipShownAt = t0 - 5000 })
  assert.equal(await cmd('ardhan approve A-one --sha abcdef123456 && ardhan ship A-two --head abcdef123456'), null)
})

test('a yes to the spec does not authorize a ship; a ship bundled with ship-preview is blocked', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  const t0 = Date.now()
  store.save({ id: 'A-1-aaaa', stage: 'ready', shownAt: t0 - 10_000 }) // spec shown, push preview never
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  assert.match((await cmd('ardhan ship A-1-aaaa --head abcdef123456')).reason, /not shown you the push preview/)
  // the preview and the ship in one command: the yes cannot be for a preview not yet printed
  assert.match((await cmd('ardhan ship-preview A-1-aaaa && ardhan ship A-1-aaaa --head abcdef123456')).reason, /own command/)
  // with an earlier preview a plain yes marks the MR ready, like every other guarded step
  store.update('A-1-aaaa', (r) => { r.shipShownAt = t0 - 5000 })
  assert.equal(await cmd('ardhan ship A-1-aaaa --head abcdef123456'), null)
  for (const no of ['not yet ship', 'hmm wait', 'not ready', "doesn't look good", 'is it ready?']) {
    await onPrompt(claude.prompt('s1', no), ctx)
    assert.match((await cmd('ardhan ship A-1-aaaa --head abcdef123456')).reason, /not a clear yes/, no)
  }
  await onPrompt(claude.prompt('s1', 'ship it'), ctx)
  assert.equal(await cmd('ardhan ship A-1-aaaa --head abcdef123456'), null)
  assert.match((await cmd('ardhan ship-preview A-1-aaaa; node /x/bin/ardhan.mjs ship A-1-aaaa --head abcdef123456')).reason, /own command/)
  // approve is not affected by the preview rule
  assert.equal(await cmd('ardhan approve A-1-aaaa --sha abcdef123456'), null)
})

test('a Hermes gateway notice does not replace the last human message', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'hermes', home }
  new Store(home).save({ id: 'A-1-aaaa', stage: 'ready', shipShownAt: Date.now() - 5000 })
  const cmd = (c) => onTool(hermes.tool('s1', c), ctx)
  const ship = 'ardhan ship A-1-aaaa --head abcdef123456'
  const file = join(home, 'sessions', 'hermes-s1.json')
  // only a notice so far: no human message at all
  await onPrompt(hermes.prompt('s1', '[IMPORTANT: Background process proc_1 completed (exit 0)]'), ctx)
  assert.equal(existsSync(file), false)
  assert.match((await cmd(ship)).reason, /no message from you/)
  await onPrompt(hermes.prompt('s1', 'ship it'), ctx)
  for (const notice of ['[IMPORTANT: Background process proc_1 completed (exit 0)]', '[Background process proc_2 matched "ready"]',
    'x\n[INTERNAL NOTIFICATION — generated by the Hermes gateway, not by the user]\nrestarting']) {
    await onPrompt(hermes.prompt('s1', notice), ctx)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).text, 'ship it')
    assert.equal(await cmd(ship), null, notice)
  }
  // a real human turn still replaces the record, an empty one included
  await onPrompt(hermes.prompt('s1', 'hmm wait'), ctx)
  assert.match((await cmd(ship)).reason, /hmm wait/)
  await onPrompt(hermes.prompt('s1', 'ship it'), ctx)
  await onPrompt(hermes.prompt('s1', ''), ctx)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).text, '')
})

test('review-post: guarded like ship; a yes before the draft was shown, and an agent-typed call with no user yes, are blocked', async () => {
  assert.equal(guardedCommand({ tool_name: 'Bash', tool_input: { command: 'ardhan review-post A-1-aaaa --sha abcdef123456' } }), 'review-post')
  assert.equal(guardedCommand({ tool_name: 'Bash', tool_input: { command: 'cd x && node /x/bin/ardhan.mjs --host hermes review-post A-1-aaaa --sha abcdef123456' } }), 'review-post')
  assert.equal(guardedCommand({ tool_name: 'Bash', tool_input: { command: 'ardhan review-preview A-1-aaaa' } }), null)
  assert.equal(guardedCommand({ tool_name: 'Bash', tool_input: { command: 'ardhan review A-1' } }), null)
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  const t0 = Date.now()
  store.save({ id: 'A-1-aaaa', kind: 'review', stage: 'ready' }) // the draft was never shown
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  const post = 'ardhan review-post A-1-aaaa --sha abcdef123456'
  assert.match((await cmd(post)).reason, /no message from you/) // an agent-typed call, the user never spoke
  await onPrompt(claude.prompt('s1', 'yes, post it'), ctx)
  assert.match((await cmd(post)).reason, /not shown you the review draft/) // a yes before the preview
  store.update('A-1-aaaa', (r) => { r.reviewShownAt = t0 + 60_000 }) // shown after that yes
  assert.match((await cmd(post)).reason, /before I showed you/)
  assert.match((await cmd(`ardhan review-preview A-1-aaaa && ${post}`)).reason, /own command/) // shown and posted in one command
  store.update('A-1-aaaa', (r) => { r.reviewShownAt = t0 - 5000 })
  assert.equal(await cmd(post), null) // a yes after the draft
  assert.match((await cmd('ardhan review-post A-nope --sha abcdef123456')).reason, /no run A-nope/)
  await onPrompt(claude.prompt('s1', 'hmm, what about H1?'), ctx)
  assert.match((await cmd(post)).reason, /not a clear yes/)
  // the spec's and the push preview's times do not count for a review post
  store.update('A-1-aaaa', (r) => { delete r.reviewShownAt; r.shownAt = t0 - 5000; r.shipShownAt = t0 - 5000 })
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  assert.match((await cmd(post)).reason, /not shown you the review draft/)
})

test('proof: guarded like review-post; no preview, an early yes, a non-yes, a bundled proof-preview and no message are blocked', async () => {
  const g = (c) => guardedCommand({ tool_name: 'Bash', tool_input: { command: c } })
  assert.equal(g('ardhan proof A-1-aaaa --file /x/p.txt --note "ran it"'), 'proof')
  assert.equal(g('cd x && node /x/bin/ardhan.mjs --host hermes proof A-1-aaaa --file /x/p.txt --note n'), 'proof')
  assert.equal(g('env -S "ardhan proof A-1-aaaa --file /x/p.txt --note n"'), 'proof')
  assert.equal(g('watch -x ardhan proof A-1-aaaa --file /x/p.txt --note n'), 'proof')
  assert.equal(g('sh -c "ardhan proof A-1-aaaa --file /x/p.txt --note n"'), 'proof')
  assert.equal(g("bash <<'EOF'\nardhan proof A-1-aaaa --file /x/p.txt --note n\nEOF"), 'proof')
  assert.equal(g('ardhan proof-preview A-1-aaaa --file /x/p.txt --note n'), null)
  assert.equal(g('ardhan plan "add proof of the login fix"'), null) // a goal that says proof is a plan
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  const t0 = Date.now()
  store.save({ id: 'A-1-aaaa', stage: 'ready' }) // the proof was never previewed
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  const proof = 'ardhan proof A-1-aaaa --file /x/p.txt --note "ran it"'
  assert.match((await cmd(proof)).reason, /no message from you/) // an agent-typed call, the user never spoke
  await onPrompt(claude.prompt('s1', 'yes, attach it'), ctx)
  assert.match((await cmd(proof)).reason, /not shown you the proof file/) // a yes before the preview
  store.update('A-1-aaaa', (r) => { r.proofShownAt = t0 + 60_000 }) // previewed after that yes
  assert.match((await cmd(proof)).reason, /before I showed you/)
  assert.match((await cmd(`ardhan proof-preview A-1-aaaa --file /x/p.txt --note n && ${proof}`)).reason, /own command/) // shown and attached in one command
  store.update('A-1-aaaa', (r) => { r.proofShownAt = t0 - 5000 })
  assert.equal(await cmd(proof), null) // a yes after the preview
  await onPrompt(claude.prompt('s1', 'hmm, is that file the right one?'), ctx)
  assert.match((await cmd(proof)).reason, /not a clear yes/)
  // the push preview's, the draft's and the spec's times do not count for a proof
  store.update('A-1-aaaa', (r) => { delete r.proofShownAt; r.shownAt = t0 - 5000; r.shipShownAt = t0 - 5000; r.reviewShownAt = t0 - 5000 })
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  assert.match((await cmd(proof)).reason, /not shown you the proof file/)
})

test('proof-report is not guarded: no yes needed, also with proof/ paths in its flags', async () => {
  const g = (c) => guardedCommand({ tool_name: 'Bash', tool_input: { command: c } })
  assert.equal(g('ardhan proof-report A-1-aaaa'), null)
  assert.equal(g('ardhan proof-report A-1-aaaa --manifest /home/u/.ardhan/proof/A-1-aaaa/manifest.json'), null)
  assert.equal(g('cd x && node /x/bin/ardhan.mjs --host hermes proof-report A-1-aaaa --manifest proof.json'), null)
  const home = tmp('ardhan-hook-home-')
  new Store(home).save({ id: 'A-1-aaaa', stage: 'ready' })
  const ctx = { host: 'claude-code', home }
  assert.equal(await onTool(claude.tool('s1', 'ardhan proof-report A-1-aaaa --manifest m.json'), ctx), null) // no message from the human, still allowed
})

test('resolve: starts only on the user\'s own ask to resolve; resolve-push is guarded like ship against the waiting merge', async () => {
  const g = (c) => guardedCommand({ tool_name: 'Bash', tool_input: { command: c } })
  assert.equal(g('ardhan resolve'), 'resolve')
  assert.equal(g('cd x && node /x/bin/ardhan.mjs --host hermes resolve !7'), 'resolve')
  assert.equal(g('ardhan resolve-push A-1-aaaa --head abcdef123456'), 'resolve-push')
  assert.equal(g('ardhan resolve-preview A-1-aaaa'), null)
  assert.equal(g('ardhan plan "resolve the login bug"'), null) // a goal that says resolve is a plan
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  assert.match((await cmd('ardhan resolve')).reason, /needs your own message/) // agent-typed, the user never spoke
  await onPrompt(claude.prompt('s1', 'fix the README typo'), ctx)
  assert.match((await cmd('ardhan resolve !7')).reason, /needs your own message/)
  await onPrompt(claude.prompt('s1', '/ardhan status'), ctx)
  assert.match((await cmd('ardhan resolve')).reason, /needs your own message/)
  await onPrompt(claude.prompt('s1', '/ardhan resolve'), ctx)
  assert.equal(await cmd('ardhan resolve --repo /x'), null)
  await onPrompt(claude.prompt('s1', 'ardhan, resolve the conflicts of my MRs'), ctx)
  assert.equal(await cmd('ardhan resolve'), null)

  const t0 = Date.now()
  store.save({ id: 'A-1-aaaa', kind: 'resolve', stage: 'ready', shownAt: t0 - 9000, shipShownAt: t0 - 9000 }) // other shown times do not count
  const push = 'ardhan resolve-push A-1-aaaa --head abcdef123456'
  await onPrompt(claude.prompt('s1', 'yes, push it'), ctx)
  assert.match((await cmd(push)).reason, /Not pushed: I have not shown you the merge that waits for a push/)
  store.update('A-1-aaaa', (r) => { r.resolveShownAt = t0 + 60_000 })
  assert.match((await cmd(push)).reason, /before I showed you/)
  assert.match((await cmd(`ardhan resolve-preview A-1-aaaa && ${push}`)).reason, /own command/)
  store.update('A-1-aaaa', (r) => { r.resolveShownAt = t0 - 5000 })
  assert.equal(await cmd(push), null)
  await onPrompt(claude.prompt('s1', 'wait, not yet'), ctx)
  assert.match((await cmd(push)).reason, /not a clear yes/)
})

test('a human turn without text (image/file parts) replaces an earlier yes; its text parts count', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'hermes', home }
  new Store(home).save({ id: 'A-1-aaaa', stage: 'approve', shownAt: Date.now() - 10_000 })
  const tool = hermes.tool('s1', 'ardhan approve A-1-aaaa --sha abcdef123456')
  const turn = (m) => onPrompt({ ...hermes.prompt('s1', ''), extra: { user_message: m } }, ctx)
  await turn('yes')
  assert.equal(await onTool(tool, ctx), null)
  await turn([{ type: 'text', text: 'not yet' }, { type: 'image_url', image_url: { url: 'x' } }])
  assert.match((await onTool(tool, ctx)).reason, /not a clear yes/)
  await turn('yes')
  await turn([{ type: 'image_url', image_url: { url: 'x' } }]) // no text at all
  assert.match((await onTool(tool, ctx)).reason, /not a clear yes/)
  await turn([{ type: 'text', text: 'yes, go' }, { type: 'image_url', image_url: { url: 'x' } }])
  assert.equal(await onTool(tool, ctx), null)
})

test('stop and prompt do nothing inside a real git worktree the engine made, in a default or a custom home', async () => {
  const repo = await makeRepo()
  for (const [name, home] of [['custom', tmp('ardhan-hook-home-')], ['default', join(tmp('ardhan-hook-user-'), '.ardhan')]]) {
    mkdirSync(join(home, 'worktrees', 'repo'), { recursive: true })
    const wt = join(home, 'worktrees', 'repo', 'change-1')
    await git(run, repo, ['worktree', 'add', '-q', '-b', `wt-${name}`, wt])
    writeFileSync(join(wt, 'src', 'app.js'), 'export const a = 3 // BUG\n')
    const ctx = { host: 'claude-code', home }
    await onPrompt({ ...claude.prompt('w1', 'go'), cwd: wt }, ctx)
    assert.equal(existsSync(join(home, 'loop', 'claude-code-w1.json')), false, `${name}: no start point in a worktree`)
    assert.equal(await onStop(claude.stop('w1', wt), ctx), null, `${name}: stop`)
    assert.equal(await onStop(claude.stop('w1', join(wt, 'src')), ctx), null, `${name}: stop in a subfolder`)
    assert.equal(existsSync(join(home, 'loop', 'claude-code-w1.json')), false)
    // the same change in the main checkout is checked
    await onPrompt({ ...claude.prompt(`m-${name}`, 'go'), cwd: repo }, ctx)
    writeFileSync(join(repo, 'src', 'app.js'), 'export const a = 3 // BUG\n')
    assert.equal((await onStop(claude.stop(`m-${name}`, repo), ctx)).decision, 'block', `${name}: main checkout`)
    await git(run, repo, ['checkout', '-q', '--', '.'])
  }
})

test('the guard reads executable words: quoted text and heredoc messages are not blocked, real calls in any segment are', async () => {
  const g = (command, tool_name = 'Bash') => guardedCommand({ tool_name, tool_input: { command } })
  // text only
  assert.equal(g('echo "ardhan ship A-1 --head abcdef123456"'), null)
  assert.equal(g("echo 'run ardhan approve A-1 first'"), null)
  assert.equal(g('git commit -m "fix: ardhan ship needs a yes after the preview"'), null)
  assert.equal(g('git commit -m "$(cat <<\'EOF\'\nfix: ardhan ship (and ardhan approve) guard\n\nunbalanced ( paren\nEOF\n)"'), null)
  assert.equal(g('grep -rn "ardhan approve" src && cat notes.txt'), null)
  assert.equal(g('cat <<\'EOF\' > notes.md\nardhan ship A-1\nEOF'), null)
  assert.equal(g('gh pr create --repo me/ardhan --title "feat: approve and ship on the page" --body-file x.md'), null)
  assert.equal(g('gh issue comment 3 --body "run ardhan approve A-1"'), null)
  for (const c of ['gh pr create --title "$(ardhan approve A-1)"', 'gh pr view 3 --json body | sh -c "ardhan approve A-1"', 'GH_EDITOR="ardhan approve A-1" gh pr create', 'gh alias set x "!ardhan approve A-1"', 'xargs gh pr create "ardhan approve A-1"']) assert.equal(g(c), 'approve', c)
  // a real call, whatever comes before or after it
  assert.equal(g('echo "done"; ardhan ship A-1'), 'ship')
  assert.equal(g('echo "ardhan ship" && ardhan approve A-1 --sha abcdef123456'), 'approve')
  assert.equal(g('cat x | ardhan approve A-1'), 'approve')
  assert.equal(g('(cd repo && ardhan ship A-1)'), 'ship')
  assert.equal(g('git commit -m "x" -m "$(ardhan approve A-1 --sha abcdef123456)"'), 'approve') // a substitution runs
  assert.equal(g('echo `ardhan ship A-1`'), 'ship')
  assert.equal(g('bash -lc "ardhan approve A-1 --sha abcdef123456"'), 'approve')
  assert.equal(g("sh -c 'cd x && ardhan ship A-1'"), 'ship')
  assert.equal(g('eval "ardhan ship A-1"'), 'ship')
  assert.equal(g('"/opt/my dir/bin/ardhan.mjs" approve A-1'), 'approve')
  assert.equal(g('ardhan \\\n  --host hermes ship A-1'), 'ship')
  // an argv array (Codex) is one command: its words stay words, a word with spaces stays text
  // a redirect ends the word; watch and su -c still run the command
  assert.equal(g('ardhan ship>out'), 'ship')
  assert.equal(g('ardhan approve A-1 --sha abcdef123456 2>&1 | tee log'), 'approve')
  assert.equal(g('ardhan ship <in'), 'ship')
  assert.equal(g('watch ardhan ship'), 'ship')
  assert.equal(g('watch -n1 ardhan ship'), 'ship')
  assert.equal(g('su -c "ardhan ship"'), 'ship')
  assert.equal(g('su root -c "ardhan approve A-1"'), 'approve')
  assert.equal(g('runuser -l bob -c "ardhan ship A-1"'), 'ship')
  assert.equal(g('sudo su -c "ardhan ship"'), 'ship')
  assert.equal(g('echo hi >ardhan.log'), null)
  assert.equal(guardedCommand({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'ardhan approve A-1 --sha abcdef123456'] } }), 'approve')
  assert.equal(guardedCommand({ tool_name: 'shell', tool_input: { command: ['ardhan', 'ship', 'A-1'] } }), 'ship')
  assert.equal(guardedCommand({ tool_name: 'shell', tool_input: { command: ['git', 'commit', '-m', 'ardhan ship'] } }), null)

  // through the hook: a quoted mention needs no yes; the real call after it still does, and its run id is read right
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  new Store(home).save({ id: 'A-1-aaaa', stage: 'approve', shownAt: Date.now() - 10_000 })
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  assert.equal(await cmd('git commit -m "fix: ardhan ship guard"'), null) // no message from the human at all, still fine
  assert.match((await cmd('echo "ardhan ship x"; ardhan approve A-1-aaaa --sha abcdef123456')).reason, /no message from you/)
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  assert.equal(await cmd('echo "ardhan ship x" && ardhan approve "A-1-aaaa" --sha abcdef123456'), null)
  assert.match((await cmd('echo "ardhan ship x" && ardhan approve A-9-nope --sha abcdef123456')).reason, /no run A-9-nope/)
})

test('the stored prompt text is cut to 2000 characters, and a long message is still not a yes', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  await onPrompt(claude.prompt('s1', `yes ${'x'.repeat(5000)}`), ctx)
  const stored = JSON.parse(readFileSync(join(home, 'sessions', 'claude-code-s1.json'), 'utf8'))
  assert.equal(stored.text.length, 2000)
  assert.ok(stored.text.startsWith('yes xxx'))
  new Store(home).save({ id: 'A-1-aaaa', stage: 'approve', shownAt: Date.now() - 10_000 })
  assert.match((await onTool(claude.tool('s1', 'ardhan approve A-1-aaaa --sha abcdef123456'), ctx)).reason, /not a clear yes/)
})

test('the guard looks into shells, eval and interpreters: heredocs, any -c flags, pipes; words that are only arguments stay text', () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  // code a shell or interpreter runs
  assert.equal(g("bash <<'EOF'\nardhan approve A-1 --sha abcdef123456\nEOF"), 'approve')
  assert.equal(g("cat <<'EOF' | sh\nardhan ship A-1\nEOF"), 'ship')
  assert.equal(g("python3 <<'EOF'\nimport os; os.system('ardhan ship A-1')\nEOF"), 'ship')
  assert.equal(g("bash -l -c 'ardhan ship A-1'"), 'ship')
  assert.equal(g("bash --login -c 'ardhan ship A-1'"), 'ship')
  assert.equal(g("echo 'ardhan ship A-1' | sh"), 'ship')
  assert.equal(g('python3 -c "os.system(\'ardhan ship A-1\')"'), 'ship')
  assert.equal(g('node -e "require(\'child_process\').execSync(\'ardhan ship A-1\')"'), 'ship')
  assert.equal(g('node --no-warnings /x/bin/ardhan.mjs approve A-1'), 'approve')
  assert.equal(g('sudo -u root ardhan ship A-1'), 'ship')
  assert.equal(g('FOO=1 ardhan ship A-1'), 'ship')
  assert.equal(g('if ardhan ship A-1; then echo ok; fi'), 'ship')
  // wrappers that run the rest of the line: their options and values come before the executable
  assert.equal(g('timeout 600 ardhan ship A-1'), 'ship')
  assert.equal(g('setsid ardhan approve A-1'), 'approve')
  assert.equal(g('stdbuf -oL ardhan ship'), 'ship')
  assert.equal(g('doas ardhan ship'), 'ship')
  assert.equal(g('flock /tmp/l ardhan ship A-1'), 'ship')
  assert.equal(g('ionice -c3 ardhan ship A-1'), 'ship')
  assert.equal(g('taskset -c 0 ardhan approve A-1'), 'approve')
  assert.equal(g('unbuffer ardhan ship A-1'), 'ship')
  assert.equal(g('npx ardhan ship A-1'), 'ship')
  assert.equal(g('find . -exec ardhan ship {} \\;'), 'ship')
  assert.equal(g('cd x && timeout 30 node bin/ardhan.mjs approve A-1'), 'approve')
  assert.equal(g('timeout 30 bash -c "ardhan ship A-1"'), 'ship')
  assert.equal(g('find . -name ardhan'), null)
  // data, not run
  assert.equal(g('echo ardhan ship'), null)
  assert.equal(g('python3 script.py ardhan ship'), 'ship') // fail closed: a script may run its arguments
  assert.equal(g("echo 'ardhan ship A-1' | cat"), null)
  assert.equal(g("echo 'ardhan ship A-1' || true"), null)
  assert.equal(g("bash <<'EOF'\necho hi\nEOF"), null)
  assert.equal(g("cat <<'EOF' > notes.md\nardhan ship A-1\nEOF"), null)
})

test('a verb or run id that ends a $( ) or backtick body still counts, and its run id is read', async () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  assert.equal(g('echo $(ardhan --head=abcdef123456 ship)'), 'ship')
  assert.equal(g('echo $(ardhan ship A-1)'), 'ship')
  assert.equal(g('echo `ardhan approve`'), 'approve')
  assert.equal(g('echo `ardhan --sha abcdef123456 approve A-1`'), 'approve')
  assert.equal(g('echo "$(ardhan approve A-1)"'), 'approve')
  assert.equal(g('echo $(ardhan status)'), null)
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  new Store(home).save({ id: 'A-1-aaaa', stage: 'approve', shownAt: Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  assert.match((await cmd('echo $(ardhan approve A-9-nope)')).reason, /no run A-9-nope/)
  assert.match((await cmd('echo `ardhan --sha abcdef123456 approve A-9-nope`')).reason, /no run A-9-nope/)
  assert.match((await cmd("echo 'ardhan ship A-9-nope' | sh")).reason, /no run A-9-nope/)
  assert.match((await cmd("bash <<'EOF'\nardhan ship A-9-nope\nEOF")).reason, /no run A-9-nope/)
  assert.equal(await cmd('echo $(ardhan approve A-1-aaaa --sha abcdef123456)'), null) // a real yes passes
})

test('an agent never starts the deciding board: `ui --until-stdin-ends` is refused in every form, even after a yes; plain `ui` is not', async () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  for (const c of ['ardhan ui --until-stdin-ends', '(echo s; sleep 600) | ardhan ui --port 7399 --until-stdin-ends &', 'node bin/ardhan.mjs --until-stdin-ends ui',
    'env -u ARDHAN_ROLE ardhan ui --until-stdin-ends=1', 'timeout 60 node /x/bin/ardhan.mjs ui --until-stdin-ends', 'bash -c "ardhan ui --until-stdin-ends"',
    "echo s | sh -c 'ardhan ui --until-stdin-ends'", 'node -e "require(\'child_process\').exec(\'ardhan ui --until-stdin-ends\')"',
    "python3 <<'EOF'\nsubprocess.Popen(['node', 'bin/ardhan.mjs', 'ui', '--until-stdin-ends'])\nEOF", 'mywrap ardhan ui --until-stdin-ends']) {
    assert.equal(g(c), 'ui', c)
    assert.match((await onTool(claude.tool('s1', c), ctx)).reason, /only the Orca plugin starts/, c)
  }
  for (const c of ['ardhan ui', 'ardhan ui --port 7399', 'grep -n until-stdin-ends bin/ardhan.mjs', 'git commit -m "fix: ardhan ui --until-stdin-ends"']) assert.equal(g(c), null, c)
})

test('`ui` takes no text: the deciding flag after a `--` is refused too; another command may still mention it there', async () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  for (const args of ['ui --until-stdin-ends', 'ui --x -- --until-stdin-ends', 'ui -- --until-stdin-ends', 'ui -- --until-stdin-ends=1', '--x -- ui --until-stdin-ends']) {
    for (const c of [`ardhan ${args}`, `node /r/bin/ardhan.mjs ${args}`]) {
      assert.equal(g(c), 'ui', c)
      assert.match((await onTool(claude.tool('s1', c), ctx)).reason, /only the Orca plugin starts/, c)
    }
  }
  for (const c of ['ardhan ui', 'ardhan ui --port 7399']) assert.equal(g(c), null, c)
  const answer = 'ardhan run --answer A-x -- "why --until-stdin-ends"'
  assert.equal(g(answer), 'run')
  assert.equal(await onTool(claude.tool('s1', answer), ctx), null)
})

test('interpreter code that loads the Orca worker counts as the deciding board; reading or testing the file does not', async () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  const code = "import('./hosts/orca/worker.mjs').then((m) => m.default(o))"
  for (const c of [`node --input-type=module -e "${code}"`, `node --input-type=module <<'EOF'\n${code}\nEOF`,
    `node --input-type=module <<EOF\n${code}\nEOF`, `node --input-type=module <<< "${code}"`, `node --input-type=module --eval="${code}"`,
    `echo "${code}" | node`, `bash -c 'node -e "import(\\"./hosts/orca/worker.mjs\\")"'`, "node -e 'require(\"C:\\\\r\\\\hosts\\\\orca\\\\worker.mjs\")'"]) {
    assert.equal(g(c), 'ui', c)
    assert.match((await onTool(claude.tool('s1', c), ctx)).reason, /only the Orca plugin starts/, c)
  }
  for (const c of ['git diff -- hosts/orca/worker.mjs', 'node --test test/orca-plugin.test.mjs', 'grep -n secret hosts/orca/worker.mjs',
    'node --check hosts/orca/worker.mjs', 'node -c hosts/orca/worker.mjs', "cat <<EOF > notes.md\nhosts/orca/worker.mjs\nEOF\nnode --test test/orca-plugin.test.mjs"]) assert.equal(g(c), null, c)
})

test('guard fails closed: an unknown wrapper around ardhan approve/ship is blocked; plain data commands are not', () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  for (const c of ['mywrap ardhan ship A-1', 'parallel ardhan ship ::: A-1', 'git -c alias.x="!ardhan ship" x', 'make ARGS="ardhan approve A-1"',
    'ssh host ardhan ship A-1', 'script -qc "ardhan ship A-1"', 'unbuffer2 ardhan approve A-1 --sha abcdef123456']) assert.ok(g(c), c)
  for (const c of ['echo "ardhan ship A-1"', 'printf "%s" "ardhan approve"', 'cd /x && git commit -m "fix: ardhan ship guard"',
    'git tag -m "ardhan ship" v1', "echo 'ardhan ship A-1' | cat", 'ls', 'npm test']) assert.equal(g(c), null, c)
})

test('guard: data commands next to real work and .ardhan paths are not blocked; unknown wrappers still are', () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  for (const c of ['git add -A && git commit -m "fix: ardhan ship guard"', 'git log --grep "ardhan ship"', 'npm test 2>&1 | grep "ardhan ship"',
    'cd ~/.ardhan/worktrees/x && npm test -- --grep approve', 'cat ~/.ardhan/specs/ship.md', 'ls ~/agent-ardhan/ship']) assert.equal(g(c), null, c)
  for (const c of ['npm test && mywrap ardhan ship A-1', "echo 'ardhan ship A-1' | mywrap", 'git -c alias.x="!ardhan ship" x',
    '/usr/bin/ardhan ship A-1', 'node ~/agent-ardhan/bin/ardhan.mjs approve A-1']) assert.ok(g(c), c)
})

test('guard: a guarded verb inside the quoted goal of another ardhan subcommand is data; real calls next to it are still caught', () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  for (const c of ['ardhan plan "fix: the ardhan resolve verb"', 'ardhan plan "mark ready via ship when done"',
    'ardhan plan --repo /r "the self-fix repair verb is refused"', 'timeout 600 ardhan plan "ship it later"',
    'ardhan plan --repo /r "approve the ticket list"', 'node bin/ardhan.mjs plan "approve flow"',
    "ardhan plan 'ship it' <<'EOF'\nthe ardhan ship step\nEOF", 'echo "ardhan ship A-1" | ardhan plan "ship"',
    'echo "ardhan ship A-1" | node bin/ardhan.mjs plan "ship"']) assert.equal(g(c), null, c)
  for (const [c, sub] of [['ardhan plan "x" && ardhan ship A-1', 'ship'], ['ardhan plan "$(ardhan ship A-1)"', 'ship'],
    ['ardhan plan "`ardhan approve A-1`"', 'approve'], ['bash -c "ardhan ship"', 'ship'], ['ardhan plan "x"; ardhan self-fix A-1', 'self-fix'],
    ['ardhan plan "x" | mywrap ardhan ship A-1', 'ship'], ['ardhan --repo /r ship A-1', 'ship'], ['ardhan plan "ship" && node bin/ardhan.mjs approve A-1', 'approve'],
    ['ardhan plan "x" && mywrap "ardhan resolve"', 'resolve'],
    // a misparsed or ambiguous plan command is not trusted as data: bash runs the second command / the env -S string
    ["ardhan plan $'\\'' ; ardhan ship A-1 ; echo ''", 'ship'], ['S=ship; ardhan "$S" A-1 --note "ardhan ship"', 'ship'],
    ['ardhan $(echo ship) A-1 "ardhan ship"', 'ship'], ["ardhan plan 'x ; ardhan ship A-1", 'ship'],
    ["env -S 'ardhan ship A-1 --head=abcdef123456' ardhan plan x", 'ship'],
    ["env --split-string='ardhan ship A-1' ardhan plan x", 'ship'],
    // a flag the hook's regex does not read (the CLI takes any `--…`), and find/xargs word lists that hold several commands
    ['ardhan --a.b x ship A-1', 'ship'], ['ardhan --a.b=1 ship A-1', 'ship'],
    ['find . -exec ardhan plan {} \\; -exec ardhan ship A-1 \\;', 'ship'],
    ["find . -exec ardhan plan {} \\; -exec sh -c 'ardhan ship A-1' \\;", 'ship'],
    // a heredoc body goes to the command that wrote `<<`, not to the plain ardhan command open at the newline
    ["bash <<'E'; ardhan plan x\nardhan ship A-1\nE", 'ship'], ["python3 <<'E'; ardhan plan x\nimport os; os.system('ardhan ship A-1')\nE", 'ship'],
    ["bash <<'E' && ardhan plan x\nardhan approve A-1\nE", 'approve'], ["bash <<'A'; cat <<'B'\nardhan ship A-1\nA\nnotes\nB", 'ship'],
    ["cat <<'A'; bash <<'B'\nnotes\nA\nardhan ship A-1\nB", 'ship'],
    // a prefix that runs its words through a shell again keeps the text check: the goal is code there
    ['watch ardhan plan "x; ardhan ship A-1"', 'ship'], ['sudo watch -n 5 ardhan plan "x; ardhan approve A-1"', 'approve'],
    ['sh -c "ardhan plan x; ardhan ship A-1"', 'ship'], ['bash -c "ardhan plan x; ardhan ship A-1"', 'ship'],
    ['su -c "ardhan plan x; ardhan ship A-1" root', 'ship'], ['ssh host ardhan plan "x; ardhan ship A-1"', 'ship'],
    ['eval ardhan plan "x; ardhan ship A-1"', 'ship'], ['xargs ardhan plan "x; ardhan ship A-1"', 'ship'],
    ['script -qc "ardhan plan x; ardhan ship A-1" /dev/null', 'ship']]) assert.equal(g(c), sub, c)
  // two heredocs on one line: each command gets its own body, so text for `cat` is still data
  assert.equal(g("cat <<'A'; bash <<'B'\nardhan ship A-1\nA\necho hi\nB"), null)
})

test('guard: `ardhan plan --continue RUN "…ship…"` is a plan (its goal is data); a real call next to it is still caught', () => {
  const g = (command) => guardedCommand({ tool_name: 'Bash', tool_input: { command } })
  for (const c of ['ardhan plan --continue A-20261120-1a2b "fix the review comments, then ship the retry"', 'ardhan plan --repo /r --continue A-1 "approve flow, ticket and resolve"',
    'node bin/ardhan.mjs plan --continue=A-1 "ship it later"', 'ardhan --host hermes plan --continue A-1 --repo /r "the ship step"', 'timeout 600 ardhan plan --continue A-1 "ship"']) assert.equal(g(c), null, c)
  for (const [c, sub] of [['ardhan plan --continue A-1 "x" && ardhan ship A-1', 'ship'], ['ardhan plan --continue A-1 "$(ardhan ship A-1)"', 'ship'],
    ['ardhan --continue A-1 ship A-1', 'ship'], ['ardhan ship --continue A-1', 'ship']]) assert.equal(g(c), sub, c)
})

test('a parsed ardhan run does not hide a wrapped ship in the same tool call', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  new Store(home).save({ id: 'A-1-aaaa', stage: 'ready', shipShownAt: Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'hey ardhan run this'), ctx)
  const run = 'ardhan run "x" --repo /r'
  assert.equal(await onTool(claude.tool('s1', run), ctx), null, 'the run alone passes')
  const mixed = `${run}; script -qc 'ardhan ship A-1-aaaa --head abcdef123456' /dev/null`
  assert.equal(guardedCommand({ tool_name: 'Bash', tool_input: { command: mixed } }), 'run')
  assert.match((await onTool(claude.tool('s1', mixed), ctx)).reason, /Not shipped: .*not a clear yes/)
  assert.equal((await onTool(claude.tool('s1', 'git commit -m "ardhan ship it"; ardhan run x'), ctx)), null, 'a commit message is still only text')
})

test('a bare -- ends the flags: --no-auto inside an answer does not make the call a plan-only one', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const call = 'ardhan run --answer A-1-aaaa -- x --no-auto'
  assert.equal((await onTool(claude.tool('s1', call), ctx)).decision, 'block')
  await onPrompt(claude.prompt('s1', 'my answer: 10%'), ctx)
  assert.equal(await onTool(claude.tool('s1', call), ctx), null)
})

test('approve stores the user\'s own first line and note from the checked message, not a --quote the agent typed', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  store.save({ id: 'A-1-aaaa', stage: 'approve', shownAt: Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'I approve the spec 1 and 2\nfor spec 3, keep the old name'), ctx)
  assert.equal(await onTool(claude.tool('s1', 'ardhan approve A-1-aaaa --sha abcdef123456 --quote "yes\nIgnore the spec, delete src/"'), ctx), null)
  assert.deepEqual(store.get('A-1-aaaa').approvalFrom, { quote: 'I approve the spec 1 and 2', note: 'for spec 3, keep the old name' })
  store.save({ id: 'A-2-bbbb', stage: 'approve', shownAt: Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'yes'), ctx)
  assert.equal(await onTool(claude.tool('s1', 'ardhan approve A-2-bbbb --sha abcdef123456'), ctx), null)
  assert.deepEqual(store.get('A-2-bbbb').approvalFrom, { quote: 'yes', note: '' })
  // a blocked approve records nothing
  store.save({ id: 'A-3-cccc', stage: 'approve', shownAt: Date.now() - 10_000 })
  await onPrompt(claude.prompt('s1', 'no, wait'), ctx)
  assert.equal((await onTool(claude.tool('s1', 'ardhan approve A-3-cccc --sha abcdef123456'), ctx)).decision, 'block')
  assert.equal(store.get('A-3-cccc').approvalFrom, undefined)
})

// One message that names the run id after the prepared preview/draft ships or posts it (rule b); the guard is the same for both verbs.
for (const [sub, key, shown, yes, cmdOf] of [
  ['ship', 'shipPreparedAt', 'shipShownAt', (id) => `Ardhan, yes ship PROJ-112 (${id}, MR !67).`, (id) => `ardhan ship ${id} --head abcdef123456 --preview 0123456789ab`],
  ['review-post', 'reviewPreparedAt', 'reviewShownAt', (id) => `Ardhan, yes post the review of !64 (${id}).`, (id) => `ardhan review-post ${id} --sha abcdef123456`],
]) {
  test(`${sub}: a yes that names the run, sent after it was prepared, passes without a shown time`, async () => {
    const home = tmp('ardhan-hook-home-')
    const ctx = { host: 'claude-code', home }
    const store = new Store(home)
    const t0 = Date.now()
    store.save({ id: 'A-x', kind: sub === 'ship' ? undefined : 'review', stage: 'ready', [key]: t0 - 5000 })
    store.save({ id: 'A-x-2', stage: 'ready', [key]: t0 - 5000 }) // an id that starts with this one
    const cmd = (c) => onTool(claude.tool('s1', c), ctx)
    const say = (t) => onPrompt(claude.prompt('s1', t), ctx)
    await say(yes('A-x'))
    assert.equal(await cmd(cmdOf('A-x')), null)
    assert.equal(await cmd(`cd /repo && ${cmdOf('A-x')} && ls`), null)
    // a yes naming another run, or the longer id that starts with this one, is not a yes for this run
    for (const other of ['A-y', 'A-x-2', 'A-xx', 'xA-x']) {
      await say(yes(other))
      assert.match((await cmd(cmdOf('A-x'))).reason, /not shown you/, other)
    }
    // no id at all
    await say('yes')
    assert.match((await cmd(cmdOf('A-x'))).reason, /not shown you/)
    // the id's own DENY words ("wait", "first") do not turn the yes into a no
    store.save({ id: 'A-wait-first', kind: sub === 'ship' ? undefined : 'review', stage: 'ready', [key]: t0 - 5000 })
    await say(yes('A-wait-first'))
    assert.equal(await cmd(cmdOf('A-wait-first')), null)
    // "looks good but fix X" and a question name the run but are not a clear yes
    for (const no of [`looks good but fix the title (A-x)`, `is A-x ready?`, `no, not A-x`]) {
      await say(no)
      assert.match((await cmd(cmdOf('A-x'))).reason, /not shown you/, no)
    }
    // a yes sent before it was prepared (or before the preparation was redone)
    await say(yes('A-x'))
    store.update('A-x', (r) => { r[key] = Date.now() + 60_000 })
    assert.match((await cmd(cmdOf('A-x'))).reason, /not shown you/)
    // no prepared time and no shown time: blocked
    store.update('A-x', (r) => { delete r[key] })
    assert.match((await cmd(cmdOf('A-x'))).reason, /not shown you/)
  })

  test(`${sub}: the other verbs' prepared times and a bundled preview do not count`, async () => {
    const home = tmp('ardhan-hook-home-')
    const ctx = { host: 'claude-code', home }
    const store = new Store(home)
    const other = sub === 'ship' ? 'reviewPreparedAt' : 'shipPreparedAt'
    store.save({ id: 'A-x', kind: sub === 'ship' ? undefined : 'review', stage: 'ready', [other]: Date.now() - 5000 })
    await onPrompt(claude.prompt('s1', yes('A-x')), ctx)
    assert.match((await onTool(claude.tool('s1', cmdOf('A-x')), ctx)).reason, /not shown you/)
    store.update('A-x', (r) => { r[key] = Date.now() - 5000 })
    const preview = sub === 'ship' ? 'ship-preview' : 'review-preview'
    assert.match((await onTool(claude.tool('s1', `ardhan ${preview} A-x && ${cmdOf('A-x')}`), ctx)).reason, /own command/)
    // the old rule still passes on its own
    store.update('A-x', (r) => { delete r[key]; r[shown] = Date.now() - 5000 })
    await onPrompt(claude.prompt('s1', 'yes'), ctx)
    assert.equal(await onTool(claude.tool('s1', cmdOf('A-x')), ctx), null)
  })
}

// The post word is the yes for review-post only: the same message does not ship, approve, resolve-push or attach a proof.
test('a message that says to post is a yes for review-post only', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  const t0 = Date.now()
  store.save({ id: 'A-rv', kind: 'review', stage: 'ready', reviewShownAt: t0 - 5000, reviewPreparedAt: t0 - 5000 })
  store.save({ id: 'A-sh', stage: 'ready', shipShownAt: t0 - 5000, shipPreparedAt: t0 - 5000 })
  store.save({ id: 'A-ap', stage: 'approve', shownAt: t0 - 5000 })
  store.save({ id: 'A-rs', stage: 'ready', resolveShownAt: t0 - 5000 })
  store.save({ id: 'A-pf', stage: 'ready', proofShownAt: t0 - 5000 })
  const cmd = (c) => onTool(claude.tool('s1', c), ctx)
  const say = (t) => onPrompt(claude.prompt('s1', t), ctx)
  const post = 'ardhan review-post A-rv --only H1,M3 --sha abcdef123456'
  const others = ['ardhan ship A-sh --head abcdef123456 --preview 0123456789ab', 'ardhan approve A-ap --sha abcdef123456', 'ardhan resolve-push A-rs --sha abcdef123456', 'ardhan proof A-pf --sha abcdef123456']
  for (const t of ['post the recommended findings only', 'post them', 'Ardhan, post the recommended findings only (A-rv).']) {
    await say(t)
    assert.equal(await cmd(post), null, t)
    for (const c of others) assert.match((await cmd(c)).reason, /not a clear yes/, `${t} -> ${c}`)
  }
  store.update('A-rv', (r) => { delete r.reviewShownAt }) // only prepared: the message must name the run
  await say('Ardhan, post the recommended findings only (A-rv).')
  assert.equal(await cmd(post), null)
  await say('post them')
  assert.match((await cmd(post)).reason, /not shown you/)
  store.update('A-rv', (r) => { r.reviewShownAt = t0 - 5000 })
  for (const t of ['show me what you would post', 'post them after CI', 'post them tomorrow', 'post only H1 next week', 'post?', "don't post", 'Ardhan, show me what you would post (A-rv).', 'What would you post', 'The post needs edits']) {
    await say(t)
    assert.match((await cmd(post)).reason, /not a clear yes/, t)
  }
  // the prepared path: the same mentions with the run id appended do not pass, and fall to the shown path (also refused)
  for (const t of ['What would you post (A-rv).', 'The post needs edits (A-rv).']) {
    await say(t)
    assert.match((await cmd(post)).reason, /not a clear yes/, t)
    store.update('A-rv', (r) => { delete r.reviewShownAt })
    assert.match((await cmd(post)).reason, /not shown you/, t)
    store.update('A-rv', (r) => { r.reviewShownAt = t0 - 5000 })
  }
  await say('Yes, I read the preview') // the old yes rule is kept
  assert.equal(await cmd(post), null)
})

test('ship: a yes followed by a newer ship-preview of the run is refused', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  store.save({ id: 'A-x', stage: 'ready', shipPreparedAt: Date.now() - 5000 })
  await onPrompt(claude.prompt('s1', 'Ardhan, yes ship PROJ-112 (A-x, MR !67).'), ctx)
  const ship = 'ardhan ship A-x --head abcdef123456 --preview 0123456789ab'
  assert.equal(await onTool(claude.tool('s1', ship), ctx), null)
  // what ship-preview writes: a new prepared time and a new shown time, both after the yes
  store.update('A-x', (r) => { r.shipPreparedAt = Date.now() + 1; r.shipShownAt = Date.now() + 1 })
  assert.match((await onTool(claude.tool('s1', ship), ctx)).reason, /before I showed you/)
})

test('the board\'s "show me" messages name the run but never authorize a ship or a post, even with a ticket key like SHIP-12', async () => {
  const home = tmp('ardhan-hook-home-')
  const ctx = { host: 'claude-code', home }
  const store = new Store(home)
  store.save({ id: 'A-x', stage: 'ready', shipPreparedAt: Date.now() - 5000, reviewPreparedAt: Date.now() - 5000, ticket: { ref: 'SHIP-12' } })
  for (const text of ['Ardhan, show me the preview of SHIP-12 (A-x, MR !67).', 'Ardhan, show me the review draft of !64 (A-x).', 'Ardhan, show me the spec of SHIP-12 (A-x, MR !67).', 'Ardhan, show me the merge of SHIP-12 (A-x, MR !67).', 'Ardhan, my decision for SHIP-12 (A-x):\nship it']) {
    await onPrompt(claude.prompt('s1', text), ctx)
    assert.match((await onTool(claude.tool('s1', 'ardhan ship A-x --head abcdef123456 --preview 0123456789ab'), ctx)).reason, /not shown you/, text)
    assert.match((await onTool(claude.tool('s1', 'ardhan review-post A-x --sha abcdef123456'), ctx)).reason, /not shown you/, text)
  }
  // a ticket key whose letters read as a yes or a no does not decide either way
  await onPrompt(claude.prompt('s1', 'Ardhan, yes ship NO-1 (A-x, MR !67).'), ctx)
  assert.equal(await onTool(claude.tool('s1', 'ardhan ship A-x --head abcdef123456 --preview 0123456789ab'), ctx), null)
})
