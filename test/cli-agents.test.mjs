import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { alive, cpuSince, descendantCpu, nodeRunner } from '../src/proc.js'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCommand, parseResult, extractJson, isUsageLimit, sameModel, streamRun, cliAgentBackend, defaultHarness, noPushEnv, noForgeEnv, testerEnv, READ_ONLY_ROLES, routeMismatch } from '../src/cli-agents.js'
import { REVIEW_SCHEMA } from '../src/briefs.js'
import { runAgent as nativeAgent } from '../src/agents.js'

const sonnet = { provider: 'claude', model: 'claude-sonnet-5-5' }
const gpt = { provider: 'codex', model: 'gpt-6.1-sol' }

test('commands: each program gets the exact model, effort and read-only mode', () => {
  const c = buildCommand({ program: 'claude', route: sonnet, effort: 'high', prompt: 'p', cwd: '/w', readOnly: false, scratch: '/s' })
  assert.deepEqual(c.argv.slice(0, 8), ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-5-5', '--effort'])
  assert.ok(c.argv.includes('acceptEdits') && c.argv.includes('Edit'))
  assert.equal(c.stdin, 'p')
  const r = buildCommand({ program: 'claude', route: sonnet, prompt: 'p', cwd: '/w', readOnly: true, schema: REVIEW_SCHEMA, scratch: '/s' })
  assert.ok(r.argv.includes('dontAsk') && !r.argv.includes('Edit') && r.argv.includes('--json-schema') && r.argv.includes('--no-session-persistence'))

  const x = buildCommand({ program: 'codex', route: gpt, effort: 'medium', prompt: 'p', cwd: '/w', readOnly: false, gitDir: '/repo/.git', scratch: '/s' })
  assert.deepEqual(x.argv.slice(0, 9), ['codex', 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '-C', '/w', '--sandbox', 'workspace-write'])
  assert.ok(x.argv.join(' ').includes('--add-dir /repo/.git -m gpt-6.1-sol -c model_reasoning_effort=medium -o /s/last.txt -'))
  const xr = buildCommand({ program: 'codex', route: gpt, prompt: 'p', cwd: '/w', readOnly: true, schema: REVIEW_SCHEMA, scratch: '/s' })
  assert.ok(xr.argv.includes('read-only') && !xr.argv.includes('--add-dir'))
  assert.match(xr.stdin, /ONE JSON object/)

  const h = buildCommand({ program: 'hermes', route: sonnet, effort: 'high', prompt: 'p', cwd: '/w', readOnly: false, scratch: '/s' })
  // --usage-file is a global flag: it must come before `chat`
  assert.deepEqual(h.argv.slice(0, 4), ['hermes', '--usage-file', '/s/usage.json', 'chat'])
  assert.ok(h.argv.join(' ').includes('--provider anthropic -m claude-sonnet-5-5 --reasoning high -t file,terminal,todo,skills --accept-hooks --yolo'))
  const hx = buildCommand({ program: 'hermes', route: gpt, prompt: 'p', cwd: '/w', readOnly: true, scratch: '/s' })
  assert.ok(hx.argv.join(' ').includes('--provider openai-codex -m gpt-6.1-sol') && !hx.argv.includes('--yolo') && hx.argv.includes('file,terminal'))
  // lean role agents: hermes skips the user's memory and rule injection; the other programs are untouched
  assert.ok(h.argv.includes('--ignore-rules') && hx.argv.includes('--ignore-rules'))
  assert.ok(![c, r, x, xr].some((cmd) => cmd.argv.includes('--ignore-rules')))
  assert.deepEqual(defaultHarness('hermes'), { claude: 'hermes', codex: 'hermes' })
  assert.deepEqual(defaultHarness('claude-code'), { claude: 'claude', codex: 'codex' })
  assert.ok(READ_ONLY_ROLES.has('reviewer') && !READ_ONLY_ROLES.has('implementer'))
})

test('commands: addDirs becomes --add-dir for claude (read-only too) and for a codex that can write; hermes and a read-only codex ignore it', () => {
  const dirs = ['/home/x/proof/A-1', '/home/x/other']
  const at = (argv) => argv.reduce((o, a, i) => (a === '--add-dir' ? [...o, i] : o), [])
  for (const readOnly of [false, true]) {
    const c = buildCommand({ program: 'claude', route: sonnet, prompt: 'p', cwd: '/w', readOnly, scratch: '/s', addDirs: dirs })
    const i = c.argv.indexOf('--add-dir')
    assert.deepEqual(c.argv.slice(i, i + 3), ['--add-dir', ...dirs], `claude readOnly=${readOnly}`)
    assert.equal(c.argv[i + 3], '--permission-mode') // the folders end before the next flag, and the prompt stays on stdin
  }
  assert.ok(!buildCommand({ program: 'claude', route: sonnet, prompt: 'p', cwd: '/w', scratch: '/s' }).argv.includes('--add-dir'))
  assert.ok(!buildCommand({ program: 'claude', route: sonnet, prompt: 'p', cwd: '/w', scratch: '/s', addDirs: [] }).argv.includes('--add-dir'))
  const x = buildCommand({ program: 'codex', route: gpt, prompt: 'p', cwd: '/w', readOnly: false, gitDir: '/repo/.git', scratch: '/s', addDirs: dirs })
  assert.deepEqual(at(x.argv).map((i) => x.argv[i + 1]), ['/repo/.git', ...dirs])
  const xr = buildCommand({ program: 'codex', route: gpt, prompt: 'p', cwd: '/w', readOnly: true, scratch: '/s', addDirs: dirs })
  assert.ok(!xr.argv.includes('--add-dir'))
  assert.ok(!buildCommand({ program: 'hermes', route: sonnet, prompt: 'p', cwd: '/w', scratch: '/s', addDirs: dirs }).argv.includes('--add-dir'))
})

test('results: Claude, Codex and Hermes outputs read the same way (tokens, model, session)', () => {
  const claude = [
    { type: 'system', subtype: 'hook_started' },
    { type: 'assistant', message: { model: 'claude-sonnet-5-5' } },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.24, resetsAt: 1794900000 } } } },
    { type: 'result', is_error: false, result: 'done', session_id: 's1', usage: { input_tokens: 2, output_tokens: 80, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 }, modelUsage: { 'claude-haiku-5-5': { outputTokens: 3 }, 'claude-sonnet-5-5': { outputTokens: 77 } }, structured_output: { ready: true, summary: 'ok', findings: [] }, num_turns: 4 },
  ].map((e) => JSON.stringify(e)).join('\n')
  const c = parseResult('claude', { code: 0, stdout: claude, stderr: '', schema: REVIEW_SCHEMA, route: sonnet })
  assert.equal(c.ok, true)
  assert.equal(c.model, 'claude-sonnet-5-5') // the model with most output, not the background haiku
  assert.deepEqual(c.usage, { input: 112, output: 80, cacheRead: 100, cacheWrite: 10, calls: 4 }) // input = 2 + 100 read + 10 written
  assert.equal(c.structured.ready, true)
  assert.deepEqual(c.windows, [{ name: 'five_hour', usedPercent: 24, resetsAt: 1794900000000 }])

  const codex = [
    { type: 'thread.started', thread_id: 't1' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Here: {"ready": false, "summary": "bug", "findings": []}' } },
    { type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 70, output_tokens: 5 } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 0 } },
  ].map((e) => JSON.stringify(e)).join('\n')
  const x = parseResult('codex', { code: 0, stdout: codex, stderr: '', schema: REVIEW_SCHEMA, route: gpt })
  assert.equal(x.sessionId, 't1')
  assert.deepEqual(x.usage, { input: 300, output: 5, cacheRead: 70, cacheWrite: 0, calls: 2 }) // codex input already holds the cache
  assert.equal(x.structured.summary, 'bug')

  const dir = mkdtempSync(join(tmpdir(), 'ardhan-h-'))
  writeFileSync(join(dir, 'usage.json'), JSON.stringify({ input_tokens: 11903, output_tokens: 4, cache_read_tokens: 0, cache_write_tokens: 11899, api_calls: 3, model: 'claude-haiku-5-5', provider: 'anthropic', estimated_cost_usd: 0.0015, failed: false }))
  const hermes = '{"type": "system", "subtype": "init", "model": "claude-haiku-5-5", "session_id": ""}\n{"type": "text", "text": "ok"}\n{"type": "result", "session_id": "local-1", "exit_code": 0, "text": "ok", "tokens": {"input": 1, "output": 1}}'
  const h = parseResult('hermes', { code: 0, stdout: hermes, stderr: '', files: { usage: join(dir, 'usage.json') }, route: { provider: 'claude', model: 'claude-haiku-5-5' } })
  assert.equal(h.ok, true)
  assert.deepEqual(h.usage, { input: 11903, output: 4, cacheRead: 0, cacheWrite: 11899, calls: 3 }) // the usage file wins; no dollar cost
  assert.equal(h.provider, 'anthropic')
  assert.equal(h.sessionId, 'local-1')

  // no call count reported: calls stays absent, never 0
  const bare = parseResult('hermes', { code: 0, stdout: hermes, stderr: '', route: { provider: 'claude', model: 'claude-haiku-5-5' } })
  assert.equal(bare.usage.calls, undefined)
  assert.equal(parseResult('codex', { code: 0, stdout: '', stderr: '', route: gpt }).usage.calls, undefined)
})

test('a Hermes turn lost with the gateway is flagged gatewayLost; other failures are not', () => {
  const lost = (result, extra = {}) => parseResult('hermes', { code: 1, stdout: JSON.stringify({ type: 'result', text: '', ...result }), stderr: '', route: sonnet, ...extra }).gatewayLost
  for (const error of [
    'Gateway disconnected; turn outcome is unknown. Resume the printed session ID to check whether it completed or was interrupted; do not resend the work.',
    'Gateway disconnected before the request was sent; nothing was sent.',
    'Gateway draining: an update is paused',
    'Gateway starting: deadline. Your message was not sent.',
    'Gateway connection/read failed; no local fallback',
    'Gateway connection failed; no local fallback',
  ]) assert.equal(lost({ exit_code: 1, error }), true, error)
  assert.equal(lost({ exit_code: 130, interrupted: true }), true)
  const usage = join(mkdtempSync(join(tmpdir(), 'ardhan-gw-')), 'usage.json')
  writeFileSync(usage, JSON.stringify({ failed: true, failure: 'Gateway disconnected' }))
  assert.equal(lost({ exit_code: 1 }, { files: { usage } }), true) // the reason only in the usage file
  const empty = parseResult('hermes', { code: 1, stdout: JSON.stringify({ type: 'result', text: '', exit_code: 1, error: '' }), stderr: '', files: { usage }, route: sonnet })
  assert.equal(empty.error, 'hermes failed: Gateway disconnected')
  assert.equal(empty.gatewayLost, true)
  assert.equal(lost({ exit_code: 0, text: 'ok' }), undefined)
  assert.equal(lost({ exit_code: 1 }), undefined)
  assert.equal(lost({ exit_code: 1, error: "You've hit your usage limit (429)" }), undefined)
  assert.equal(lost({ exit_code: 130 }, { stderr: 'rate limit reached' }), undefined) // a limit pauses the run, it is not retried
  assert.equal(lost({ exit_code: 1, error: 'Input required; detached from the session' }), undefined)
  assert.equal(parseResult('hermes', { code: 130, stdout: '', stderr: 'Gateway disconnected', route: sonnet }).gatewayLost, undefined) // no result at all
})

test('usage limits are recognised; ordinary errors are not', () => {
  const r = parseResult('hermes', { code: 1, stdout: '{"type": "result", "exit_code": 1, "error": "anthropic is rate-limiting requests right now (429)", "text": ""}', stderr: '', route: sonnet })
  assert.equal(r.ok, false)
  assert.ok(r.quota)
  const c = parseResult('claude', { code: 1, stdout: JSON.stringify({ type: 'result', is_error: true, result: "You've hit your usage limit · resets 1794900000" }), stderr: '', route: sonnet })
  assert.equal(c.quota.resetAt, 1794900000000)
  // what Claude Code really prints; the reset comes from the used-up window, not from the text
  const weekly = parseResult('claude', { code: 1, stdout: [
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798318800, unifiedWindows: { five_hour: { utilization: 0, resetsAt: 1798318800 }, seven_day: { utilization: 2.68, resetsAt: 1798369200 } } } },
    { type: 'result', is_error: true, result: "You've hit your weekly limit · resets 6pm (Asia/Jakarta)" }].map((e) => JSON.stringify(e)).join('\n'), stderr: '', route: sonnet })
  assert.deepEqual(weekly.quota, { resetAt: 1798369200000 })
  for (const said of ["You've hit your limit", "You've hit your session limit", "You've hit your Opus weekly limit"]) assert.equal(isUsageLimit(said), true, said)
  for (const said of ['TypeError: x is undefined', 'hit your breakpoint; the limit is 5', 'the body is over the size limit']) assert.equal(isUsageLimit(said), false, said)
  assert.equal(parseResult('codex', { code: 1, stdout: '{"type":"error","message":"sandbox denied"}', stderr: '', route: gpt }).quota, undefined)
})

test('JSON from prose: the last object with the required keys; models compare with snapshots', () => {
  assert.deepEqual(extractJson('I looked. {"a": 1}\n```json\n{"ready": true, "summary": "s}", "findings": []}\n```', ['ready', 'summary']), { ready: true, summary: 's}', findings: [] })
  assert.equal(extractJson('no json here', ['ready']), undefined)
  assert.equal(extractJson('{"other": 1}', ['ready']), undefined)
  assert.ok(sameModel('claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'))
  assert.ok(sameModel('claude-sonnet-5-5', ''))
  assert.equal(sameModel('claude-sonnet-5-5', 'claude-opus-5-5'), false)
})

test('a process with no output for idleMs is stopped (stalled), its whole group killed', async () => {
  const t0 = Date.now()
  const r = await streamRun(['node', '-e', "console.log('start'); setInterval(() => {}, 1000)"], { idleMs: 400, timeoutMs: 20_000 })
  assert.equal(r.stalled, true)
  assert.equal(r.code, 124)
  assert.ok(Date.now() - t0 < 8000)
  const lines = []
  const ok = await streamRun(['node', '-e', "let n=0; const t=setInterval(() => { console.log('tick'+n); if (++n === 4) { clearInterval(t) } }, 150)"], { idleMs: 1000, onLine: (l) => lines.push(l) })
  assert.equal(ok.code, 0)
  assert.deepEqual(lines, ['tick0', 'tick1', 'tick2', 'tick3'])
})

/** A real agent process: prints `lines`, then stays silent. With `quietMs` it prints `after` when that time is up and exits 0; else it never ends. */
const speaking = (lines, quietMs, after = []) => [process.execPath, '-e', `const say = (ls) => ls.forEach((l) => console.log(l)); say(${JSON.stringify(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))))}); ${quietMs ? `setTimeout(() => { say(${JSON.stringify(after.map((l) => JSON.stringify(l)))}); process.exit(0) }, ${quietMs})` : 'setInterval(() => {}, 1000)'}`]

const hermesUse = (id) => ({ type: 'tool_use', name: 'terminal', tool_call_id: id, input: { command: 'npm test' } })
const hermesEnd = (id) => ({ type: 'tool_result', name: 'terminal', tool_call_id: id })
const claudeUse = (id) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } })
const claudeEnd = (id) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
const codexItem = (type, id, kind = 'command_execution') => ({ type, item: { id, type: kind } })

test('AC1: a silent agent with an open tool call is not stalled and finishes (Hermes, Claude, Codex; one of two parallel calls ended)', async () => {
  for (const [name, use, end] of [
    ['hermes', [hermesUse('c1')], [hermesEnd('c1')]],
    ['claude', [claudeUse('t1')], [claudeEnd('t1')]],
    ['codex', [codexItem('item.started', 'i1')], [codexItem('item.completed', 'i1')]],
    ['two calls, one ended', [hermesUse('a'), hermesUse('b'), hermesEnd('a')], [hermesEnd('b')]],
  ]) {
    const r = await streamRun(speaking(use, 3000, end), { idleMs: 1000, timeoutMs: 20_000 })
    assert.equal(r.stalled, false, name)
    assert.equal(r.code, 0, name)
  }
})

test('AC1: once no tool call is open, a silent agent is stalled again (ended, repeated id, end without start, broken line, turn over)', async () => {
  // the end line never gets a newline and grows past the line cap; the agent builds it itself, a command line cannot carry it
  const endless = [process.execPath, '-e', `console.log(${JSON.stringify(JSON.stringify(hermesUse('c1')))}); process.stdout.write('{"type": "tool_result", "output": "' + 'x'.repeat(9 * 1024 * 1024)); setInterval(() => {}, 1000)`]
  for (const [name, argv] of [
    ['hermes ended', speaking([hermesUse('c1'), hermesEnd('c1')])],
    ['claude ended', speaking([claudeUse('t1'), claudeEnd('t1')])],
    ['codex ended', speaking([codexItem('item.started', 'i1'), codexItem('item.completed', 'i1')])],
    ['repeated id', speaking([hermesUse('c1'), hermesUse('c1'), hermesEnd('c1')])],
    ['end without start', speaking([hermesEnd('gone'), claudeEnd('gone'), codexItem('item.completed', 'gone')])],
    ['call without id', speaking([{ type: 'tool_use', name: 'terminal' }])],
    ['object id (hermes)', speaking([hermesUse({}), hermesEnd({})])],
    ['object id (claude)', speaking([claudeUse({}), claudeEnd({})])],
    ['object id (codex)', speaking([codexItem('item.started', {}), codexItem('item.completed', {})])],
    ['end with a malformed id (hermes)', speaking([hermesUse('c1'), hermesEnd({})])],
    ['end with no id (claude)', speaking([claudeUse('t1'), claudeEnd(undefined)])],
    ['end with a malformed id (codex)', speaking([codexItem('item.started', 'i1'), codexItem('item.completed', ['i1'])])],
    ['codex plan list', speaking([codexItem('item.started', 'p', 'todo_list')])],
    ['cut-off end line', speaking([hermesUse('c1'), '{"type": "tool_result", "tool_call_id": "c'])],
    ['end line behind other text', speaking([hermesUse('c1'), `warning ${JSON.stringify(hermesEnd('c1'))}`])],
    ['end line over the line cap', endless],
    ['hermes result', speaking([hermesUse('c1'), { type: 'result', exit_code: 0 }])],
    ['codex turn over', speaking([codexItem('item.started', 'i1'), { type: 'turn.completed' }])],
  ]) {
    const r = await streamRun(argv, { idleMs: 1000, timeoutMs: 15_000 })
    assert.equal(r.stalled, true, name)
    assert.equal(r.timedOut, false, name)
  }
})

test('AC1 E1: a tool call that never ends: the total time limit and a user stop still end the agent', async () => {
  const r = await streamRun(speaking([hermesUse('c1')]), { idleMs: 700, timeoutMs: 4000 })
  assert.equal(r.timedOut, true)
  assert.equal(r.stalled, false)
  assert.equal(r.code, 124)

  const stop = new AbortController()
  const done = streamRun(speaking([hermesUse('c1')]), { idleMs: 700, timeoutMs: 20_000, signal: stop.signal })
  setTimeout(() => stop.abort(), 2500)
  const s = await done
  assert.equal(s.aborted, true)
  assert.equal(s.stalled, false)
})

/** An agent that prints one line (its grandchild's pid), then goes silent while a grandchild runs `work`. */
const agentWith = (work) => ['node', '-e', `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(work)}], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000)`]
const onLinux = { skip: process.platform !== 'linux' && 'reads /proc' }

test('a silent agent whose tool is busy is not stalled; the timeout still ends it', onLinux, async () => {
  let grandchild
  const r = await streamRun(agentWith('for (;;) {}'), { idleMs: 400, timeoutMs: 3000, onLine: (l) => { grandchild = Number(l) } })
  assert.equal(r.timedOut, true)
  assert.equal(r.stalled, false)
  assert.ok(grandchild > 1)
  assert.equal(alive(grandchild), false)
})

test('a silent agent whose tool only sleeps is stalled', onLinux, async () => {
  const t0 = Date.now()
  let grandchild
  const r = await streamRun(agentWith('setInterval(() => {}, 1000)'), { idleMs: 400, timeoutMs: 20_000, onLine: (l) => { grandchild = Number(l) } })
  assert.equal(r.stalled, true)
  assert.equal(r.code, 124)
  assert.ok(Date.now() - t0 < 8000)
  assert.equal(alive(grandchild), false)
})

test('a silent agent that is itself busy, with no children, is stalled (its own CPU is not counted)', onLinux, async () => {
  const r = await streamRun(['node', '-e', 'for(;;){}'], { idleMs: 400, timeoutMs: 5000 })
  assert.equal(r.stalled, true)
  assert.equal(r.timedOut, false)
})

test('a silent agent whose command was busy and reaped between samples is not stalled until the next quiet window', onLinux, async () => {
  const busy = 'const e=Date.now()+3000; while(Date.now()<e){}'
  const r = await streamRun(['sh', '-c', `echo go; node -e "${busy}" | tail -1; sleep 20`], { idleMs: 2000, timeoutMs: 20_000 })
  assert.equal(r.stalled, true)
  assert.ok(r.ms >= 5500, `stopped at ${r.ms} ms: the reaped 3 s of CPU was not counted`)
})

test('process-tree CPU is null where /proc cannot be read', () => {
  assert.equal(descendantCpu(process.pid, { platform: 'darwin' }), null)
  assert.equal(descendantCpu(process.pid, { platform: 'linux', procRoot: join(tmpdir(), 'ardhan-no-such-proc') }), null)
})

/** A Win32_Process table as ConvertTo-Csv prints it: rows are [pid, ppid, user, kernel] in 100 ns units. */
const winCsv = (rows) => ['"ProcessId","ParentProcessId","UserModeTime","KernelModeTime"', ...rows.map((r) => r.map((v) => `"${v}"`).join(','))].join('\r\n') + '\r\n'

test('run defect: process-tree CPU on Windows reads the Win32_Process table; ticks are 1/100 s, the root counts 0', () => {
  const query = () => winCsv([[100, 1, 90_000_000, 90_000_000], [200, 100, 1_000_000, 500_000], [300, 200, 40_000_000, 10_000_000], [400, 1, 7_000_000, 7_000_000]])
  const cpu = descendantCpu(100, { platform: 'win32', query })
  assert.deepEqual([...cpu], [[100, { ticks: 0, ppid: 1 }], [200, { ticks: 15, ppid: 100 }], [300, { ticks: 500, ppid: 200 }]]) // 400 is no descendant
  const later = descendantCpu(100, { platform: 'win32', query: () => winCsv([[100, 1, 1, 1], [200, 100, 1_000_000, 500_000], [300, 200, 41_000_000, 10_000_000]]) })
  assert.equal(cpuSince(cpu, later), 10) // 1 000 000 x 100 ns = 10 ticks
})

test('run defect: on Windows a worker that exited does not erase the CPU a live sibling used', () => {
  const win = (rows) => descendantCpu(100, { platform: 'win32', query: () => winCsv(rows) })
  const before = win([[100, 1, 1, 1], [200, 100, 40_000_000, 10_000_000], [300, 100, 1_000_000, 0]]) // 200 has used 500 ticks, 300 has used 10
  const after = win([[100, 1, 1, 1], [300, 100, 6_000_000, 0]]) // 200 exited: Windows credits its CPU to nobody; 300 went on to 60
  assert.equal(cpuSince(before, after), 50)
})

test('run defect: process-tree CPU on Windows is null when the query fails, throws, or gives no table', () => {
  for (const query of [() => null, () => { throw new Error('powershell missing') }, () => '', () => 'Get-CimInstance : access denied', () => '"ProcessId","ParentProcessId"\r\n"1","0"\r\n', () => '"ProcessId","ParentProcessId","UserModeTime","KernelModeTime"\r\n']) {
    assert.equal(descendantCpu(100, { platform: 'win32', query }), null)
  }
  assert.deepEqual([...descendantCpu(100, { platform: 'win32', query: () => winCsv([[100, 1, 5, 5], ['x', 1, 5, 5]]) })], [[100, { ticks: 0, ppid: 1 }]]) // a malformed row is skipped
})

test('run defect: process-tree CPU on Windows really reads this machine', { skip: process.platform !== 'win32' && 'needs powershell' }, async () => {
  const child = spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' })
  try {
    const a = descendantCpu(process.pid)
    await new Promise((res) => setTimeout(res, 1500))
    const b = descendantCpu(process.pid)
    assert.ok(a && b, 'the query answered')
    assert.equal(b.get(child.pid).ppid, process.pid)
    assert.ok(cpuSince(a, b) >= 50, `child CPU seen: ${cpuSince(a, b)} ticks`)
  } finally { child.kill() }
})

test('run defect: a silent agent whose child burns CPU on Windows is timedOut, not stalled', { skip: process.platform !== 'win32' && 'needs the Windows CPU reader' }, async () => {
  // The worker stops itself after 12 s: streamRun kills only the agent on Windows, so a loop with no end would outlive the test.
  const work = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'const e = Date.now() + 12000; while (Date.now() < e) {}'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000)"
  let worker
  try {
    const r = await streamRun([process.execPath, '-e', work], { idleMs: 1500, timeoutMs: 7000, onLine: (l) => { worker ??= Number.parseInt(l, 10) } })
    assert.equal(r.timedOut, true)
    assert.equal(r.stalled, false)
  } finally { if (worker) try { process.kill(worker) } catch { /* already gone */ } }
})

test('run defect: agent env blocks git pager, editor and prompts, whatever the parent sets', async () => {
  const show = 'console.log(JSON.stringify([process.env.GIT_PAGER, process.env.PAGER, process.env.GIT_EDITOR, process.env.GIT_TERMINAL_PROMPT]))'
  const before = { GIT_PAGER: process.env.GIT_PAGER, PAGER: process.env.PAGER, GIT_EDITOR: process.env.GIT_EDITOR, GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT }
  Object.assign(process.env, { GIT_PAGER: 'less', PAGER: 'less', GIT_EDITOR: 'vim', GIT_TERMINAL_PROMPT: '1' })
  try {
    for (const inherit of [true, false]) { // false: the tester's env, built from scratch
      const r = await streamRun([process.execPath, '-e', show], { inherit })
      assert.deepEqual(JSON.parse(r.stdout), ['cat', 'cat', 'true', '0'], `inherit ${inherit}`)
    }
    const r = await streamRun([process.execPath, '-e', show], { env: { GIT_EDITOR: 'nano' } })
    assert.equal(JSON.parse(r.stdout)[2], 'nano') // a caller's own env still wins
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('run defect: agent env blocks git pager, editor and prompts for the implementer and the tester backend paths', async () => {
  // A fake program that also runs on Windows: the codex command line is `<exe> exec --json ...`, so node runs the file `exec` in the cwd.
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  writeFileSync(join(dir, 'exec'), `const e = process.env
process.stdin.resume().on('end', () => require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'seen-'))} + e.ARDHAN_ROLE + '.json', JSON.stringify([e.GIT_PAGER, e.PAGER, e.GIT_EDITOR, e.GIT_TERMINAL_PROMPT])))`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { codex: process.execPath } })
  const before = { GIT_PAGER: process.env.GIT_PAGER, PAGER: process.env.PAGER, GIT_EDITOR: process.env.GIT_EDITOR, GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT }
  Object.assign(process.env, { GIT_PAGER: 'less', PAGER: 'less', GIT_EDITOR: 'vim', GIT_TERMINAL_PROMPT: '1' })
  try {
    for (const role of ['implementer', 'tester']) {
      await backend({ role, route: { provider: 'codex', model: 'gpt-5' }, prompt: 'x', cwd: dir })
      assert.deepEqual(JSON.parse(readFileSync(join(dir, `seen-${role}.json`), 'utf8')), ['cat', 'cat', 'true', '0'], role)
    }
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('role agents run without service credentials and keep their own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  writeFileSync(join(dir, 'exec'), `const e = process.env
process.stdin.resume().on('end', () => require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'seen.json'))}, JSON.stringify(Object.keys(e))))`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { codex: process.execPath } })
  const mine = { NPM_TOKEN: 'a', AWS_SECRET_ACCESS_KEY: 'a', FOO_API_KEY: 'a', DATABASE_URL: 'a', ANTHROPIC_API_KEY: 'a', ARDHAN_X: 'a' }
  const before = Object.fromEntries(Object.keys(mine).map((k) => [k, process.env[k]]))
  Object.assign(process.env, mine)
  try {
    await backend({ role: 'implementer', route: { provider: 'codex', model: 'gpt-5' }, prompt: 'x', cwd: dir })
    const seen = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'))
    for (const k of ['NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'FOO_API_KEY', 'DATABASE_URL']) assert.ok(!seen.includes(k), `${k} leaked`)
    for (const k of ['PATH', 'ANTHROPIC_API_KEY', 'ARDHAN_X']) assert.ok(seen.includes(k), `${k} lost`)
    await backend({ role: 'tester', route: { provider: 'codex', model: 'gpt-5' }, prompt: 'x', cwd: dir })
    assert.ok(JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')).includes('ANTHROPIC_API_KEY'), 'the tester keeps the agent credentials (shared AGENT_ENV)')
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('process-tree CPU lists descendants with their ticks, and the pid itself', onLinux, async () => {
  const child = spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' })
  try {
    await new Promise((res) => setTimeout(res, 500))
    const cpu = descendantCpu(process.pid)
    assert.ok(cpu.get(child.pid).ticks > 0)
    assert.equal(cpu.get(child.pid).ppid, process.pid)
    assert.equal(cpu.get(process.pid).ppid, process.ppid) // the root is listed too (its ticks: only the children it reaped)
  } finally { child.kill('SIGKILL') }
})

test('process-tree CPU keeps the CPU of short-lived busy children their parent has reaped', onLinux, async () => {
  // The grandchild starts eight 100 ms busy children one after another, then sleeps: none of them is alive when we read.
  const work = "const { spawnSync } = require('child_process'); for (let i = 0; i < 8; i++) spawnSync(process.execPath, ['-e', 'const e = Date.now() + 100; while (Date.now() < e) {}']); console.log('done'); setInterval(() => {}, 1000)"
  const child = spawn(process.execPath, ['-e', work], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    await new Promise((res) => child.stdout.once('data', res))
    // 8 x 100 ms = about 80 ticks in the reaped children; the grandchild's own startup is a handful of ticks
    assert.ok(descendantCpu(process.pid).get(child.pid).ticks >= 60)
  } finally { child.kill('SIGKILL') }
})

/** A fake /proc: `procs` is { pid: [ppid, utime, stime, cutime, cstime] }. */
function fakeProc(procs) {
  const root = mkdtempSync(join(tmpdir(), 'ardhan-proc-'))
  for (const [pid, [ppid, ...t]] of Object.entries(procs)) {
    mkdirSync(join(root, pid))
    // after ')': state, ppid, pgid, session, tty, tpgid, flags, minflt, cminflt, majflt, cmajflt, utime, stime, cutime, cstime
    writeFileSync(join(root, pid, 'stat'), `${pid} (a b) c) S ${ppid} ${pid} 1 0 -1 0 0 0 0 0 ${t.join(' ')} 0 0\n`)
  }
  return root
}
const sampleOf = (procs) => descendantCpu(100, { platform: 'linux', procRoot: fakeProc(procs) })

test('process-tree CPU reads ticks and parent of every descendant from a fake /proc; the root counts only cutime + cstime', () => {
  const cpu = sampleOf({ 100: [1, 9, 9, 9, 9], 200: [100, 10, 5, 3, 2], 300: [200, 400, 100, 0, 0], 400: [1, 7, 7, 7, 7] })
  assert.deepEqual([...cpu], [[100, { ticks: 18, ppid: 1 }], [200, { ticks: 20, ppid: 100 }], [300, { ticks: 500, ppid: 200 }]])
})

test('process-tree CPU: the root\'s own utime and stime are not CPU the agent\'s tools used', () => {
  const before = sampleOf({ 100: [1, 10, 10, 0, 0] })
  const after = sampleOf({ 100: [1, 900, 900, 0, 0] }) // the agent itself is thinking or streaming
  assert.equal(cpuSince(before, after), 0)
})

test('process-tree CPU: a direct child reaped by the root is counted once, from the root\'s cutime', () => {
  const before = sampleOf({ 100: [1, 50, 0, 0, 0], 200: [100, 300, 0, 0, 0] })
  const gone = sampleOf({ 100: [1, 60, 0, 300, 0] }) // child 200 exited and the root waited for it: its 300 are now the root's cutime
  assert.equal(cpuSince(before, gone), 0) // not 300 (twice) and not -300 (loss)
  const later = sampleOf({ 100: [1, 60, 0, 350, 0] }) // its final count was 350
  assert.equal(cpuSince(before, later), 50)
  const ran = sampleOf({ 100: [1, 50, 0, 0, 0] }) // a fresh command ran and was reaped between the samples, before was empty of children
  assert.equal(cpuSince(sampleOf({ 100: [1, 50, 0, 0, 0] }), sampleOf({ 100: [1, 55, 0, 200, 0] })), 200)
  assert.equal(cpuSince(ran, ran), 0)
})

test('process-tree CPU: a reaped child is not counted twice when its parent has absorbed its ticks', () => {
  const before = sampleOf({ 100: [1, 0, 0, 0, 0], 200: [100, 10, 0, 0, 0], 300: [200, 500, 0, 0, 0] })
  const gone = sampleOf({ 100: [1, 0, 0, 0, 0], 200: [100, 10, 0, 500, 0] }) // C exited, P waited for it: P's cutime holds its 500
  assert.equal(cpuSince(before, gone), 0)
  const more = sampleOf({ 100: [1, 0, 0, 0, 0], 200: [100, 10, 0, 600, 0] }) // C's final count was 600
  assert.equal(cpuSince(before, more), 100)
})

test('cpuSince: plain growth, new pids, a vanished pid whose parent is not in the tree, and never below 0', () => {
  const t = (ticks, ppid) => ({ ticks, ppid })
  assert.equal(cpuSince(new Map([[200, t(10, 100)]]), new Map([[200, t(40, 100)], [300, t(5, 200)]])), 35)
  // C's parent (pid 100) is not in cur: its ticks were never added there, so none are subtracted
  assert.equal(cpuSince(new Map([[100, t(0, 1)], [300, t(500, 100)]]), new Map([[100, t(500, 1)]])), 0) // parent 100 in cur: netted out
  assert.equal(cpuSince(new Map([[200, t(10, 100)], [300, t(500, 100)]]), new Map([[200, t(10, 100)]])), 0)
  assert.equal(cpuSince(new Map([[200, t(10, 100)], [300, t(500, 200)]]), new Map([[200, t(10, 100)]])), 0) // clamped: 0 - 500
  assert.equal(cpuSince(new Map([[200, t(10, 100)], [300, t(500, 400)]]), new Map([[200, t(60, 100)]])), 50) // parent 400 is not in cur
})

/** A fake program: prints what `script` returns for its argv and stdin; records both. */
function fakeProgram(dir, name, body) {
  const path = join(dir, name)
  writeFileSync(path, `#!/usr/bin/env node
const fs = require('node:fs'); const argv = process.argv.slice(2); let stdin = ''
process.stdin.on('data', (d) => { stdin += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(join(dir, `${name}.calls`))}, JSON.stringify({ argv, stdin, cwd: process.cwd() }) + '\\n')
  ${body}
})`)
  chmodSync(path, 0o755)
  return path
}

test('backend: a Hermes run with the requested provider and model succeeds; a silent switch is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const hermes = fakeProgram(dir, 'hermes', `
    const usage = argv[argv.indexOf('--usage-file') + 1]
    const model = process.env.FAKE_MODEL || argv[argv.indexOf('-m') + 1]
    fs.writeFileSync(usage, JSON.stringify({ input_tokens: 10, output_tokens: 2, model, provider: process.env.FAKE_PROVIDER || argv[argv.indexOf('--provider') + 1] }))
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model }))
    console.log(JSON.stringify({ type: 'result', session_id: 'local-9', exit_code: 0, text: 'changed app.js' }))`)
  const backend = cliAgentBackend({ host: 'hermes', exe: { hermes } })
  const res = await backend({ role: 'implementer', route: sonnet, effort: 'high', prompt: 'do it', cwd: dir })
  assert.equal(res.ok, true, res.error)
  assert.equal(res.text, 'changed app.js')
  const call = JSON.parse(readFileSync(join(dir, 'hermes.calls'), 'utf8').trim().split('\n')[0])
  assert.equal(call.stdin, 'do it')
  assert.ok(call.argv.includes('anthropic'))

  process.env.FAKE_PROVIDER = 'openai-codex'
  const spilled = await backend({ role: 'implementer', route: sonnet, prompt: 'x', cwd: dir })
  delete process.env.FAKE_PROVIDER
  assert.equal(spilled.ok, false)
  assert.equal(spilled.mismatch, true)
  assert.match(spilled.error, /provider openai-codex, not claude/)

  process.env.FAKE_MODEL = 'claude-haiku-5-5'
  const wrong = await backend({ role: 'reviewer', route: sonnet, prompt: 'x', cwd: dir })
  delete process.env.FAKE_MODEL
  assert.equal(wrong.mismatch, true)
})

/** A tester on a fake Hermes that is killed before its usage file; `rows`: [session, model, provider, task] of a throwaway state.db. */
async function killedHermes({ rows, line = 'Session: s-1' }) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  if (rows) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'state.db'))
    db.exec("CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, task TEXT NOT NULL DEFAULT '')")
    for (const row of rows) db.prepare('INSERT INTO session_model_usage VALUES (?, ?, ?, ?)').run(...row)
    db.close()
  }
  const hermes = fakeProgram(dir, 'hermes', `
    console.error(${JSON.stringify(line)})
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '', model: argv[argv.indexOf('-m') + 1] }))
    setInterval(() => {}, 1000)`)
  const res = await cliAgentBackend({ host: 'hermes', exe: { hermes }, env: { HERMES_HOME: dir }, idleMs: 1000 })({ role: 'tester', route: sonnet, prompt: 'x', cwd: dir })
  assert.equal(res.stopReason, 'stalled', res.error)
  return res
}

test('backend: a killed Hermes tester has a known route only when every call Hermes recorded for it ran on the requested one', async () => {
  const own = ['s-1', sonnet.model, 'anthropic', '']
  const cases = {
    'one matching route': [{ rows: [own] }, true],
    'a helper on another model': [{ rows: [own, ['s-1', 'claude-haiku-5-5', 'anthropic', 'cache_warm']] }, true],
    'another session on another model': [{ rows: [own, ['s-2', 'claude-haiku-5-5', 'anthropic', '']] }, true],
    'a fallback to another model': [{ rows: [own, ['s-1', 'claude-haiku-5-5', 'anthropic', '']] }, false],
    'a fallback to another provider': [{ rows: [own, ['s-1', sonnet.model, 'openrouter', '']] }, false],
    'only a helper row': [{ rows: [['s-1', sonnet.model, 'anthropic', 'cache_warm']] }, false],
    'no row': [{ rows: [] }, false],
    'no database': [{}, false],
    'no session id': [{ rows: [own], line: 'starting' }, false],
  }
  await Promise.all(Object.entries(cases).map(async ([name, [input, known]]) => {
    const res = await killedHermes(input)
    assert.equal(!res.routeUnknown && !routeMismatch(sonnet, res), known, name)
  }))
})

test('a cut Claude turn is judged by the last real model of the parent, not by its limit message', () => {
  const said = (model, parent) => ({ type: 'assistant', ...(parent ? { parent_tool_use_id: parent } : {}), message: { model, content: [] } })
  const cut = (...events) => parseResult('claude', { code: 124, stdout: [{ type: 'system', subtype: 'init', model: sonnet.model }, ...events].map((e) => JSON.stringify(e)).join('\n'), stderr: '', route: sonnet })
  const wrong = cut(said('claude-haiku-5-5'), said('<synthetic>'))
  assert.equal(wrong.model, 'claude-haiku-5-5')
  assert.equal(routeMismatch(sonnet, wrong), 'model')
  const right = cut(said('claude-haiku-5-5', 'toolu_1'), said('<synthetic>')) // a subagent's model is not the parent's
  assert.equal(right.model, sonnet.model)
  assert.equal(routeMismatch(sonnet, right), null)
  assert.equal(routeMismatch(sonnet, { provider: 'anthropic', model: sonnet.model }), null) // Hermes' name for claude
  assert.equal(routeMismatch(sonnet, { provider: 'openai-codex', model: sonnet.model }), 'provider')
})

test('backend: a stalled agent is stopped and says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', 'setInterval(() => {}, 1000)')
  const backend = cliAgentBackend({ host: 'claude-code', exe: { claude }, idleMs: 300 })
  const res = await backend({ role: 'implementer', route: sonnet, prompt: 'x', cwd: dir })
  assert.equal(res.ok, false)
  assert.equal(res.stopReason, 'stalled')
  assert.match(res.error, /stalled/)
})

/** A work repo whose origin is a local bare repo, with one commit. */
function repoWithOrigin() {
  const root = mkdtempSync(join(tmpdir(), 'ardhan-push-'))
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' })
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'init', '-q', '-b', 'main', work)
  git(work, 'remote', 'add', 'origin', origin)
  git(work, 'commit', '-q', '--allow-empty', '-m', 'init')
  return { origin, work, git }
}

test('noPushEnv: appends after existing GIT_CONFIG pairs', () => {
  assert.deepEqual(noPushEnv({}), { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'remote.origin.pushurl', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'remote.origin.pushurl', GIT_CONFIG_VALUE_1: 'ardhan-agents-cannot-push://blocked' })
  const e = noPushEnv({ GIT_CONFIG_COUNT: '2' })
  assert.equal(e.GIT_CONFIG_COUNT, '4')
  assert.equal(e.GIT_CONFIG_KEY_2, 'remote.origin.pushurl')
  assert.equal(e.GIT_CONFIG_VALUE_3, 'ardhan-agents-cannot-push://blocked')
})

/**
 * A fake agent for any system: codex runs `<exe> exec …`, so node runs the file `exec` in the cwd. It writes `ran` when it
 * starts, holding what its own `git push` said. Returns the backend call.
 */
function pushingAgent(work, ran, cfg) {
  writeFileSync(join(work, 'exec'), `process.stdin.resume().on('end', () => {
  let said = 'pushed'
  try { require('node:child_process').execFileSync('git', ['push', 'origin', 'main:main'], { stdio: 'pipe' }) } catch (e) { said = String(e.stderr) }
  require('node:fs').writeFileSync(${JSON.stringify(ran)}, said)
})`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { codex: process.execPath }, ...cfg })
  return (call) => backend({ role: 'implementer', route: gpt, prompt: 'x', cwd: work, ...call })
}
const CANNOT_BLOCK = /the agent's push cannot be blocked.*Update Git, or remove remote\.origin\.pushurl/

test('a push from an agent environment fails even when .git/config already sets a pushurl; origin stays unchanged', async () => {
  const { origin, work, git } = repoWithOrigin()
  git(work, 'config', 'remote.origin.pushurl', origin)
  const ran = join(work, 'ran')
  const res = await pushingAgent(work, ran)()
  // What git leaves under the block decides which is right: only a Git that keeps the own address may refuse the agent.
  const left = execFileSync('git', ['remote', 'get-url', '--push', '--all', 'origin'], { cwd: work, env: { ...process.env, ...noPushEnv(process.env) }, encoding: 'utf8' })
  if (left.split(/\r?\n/).includes(origin)) {
    assert.match(res.error, CANNOT_BLOCK)
    assert.equal(existsSync(ran), false)
  } else {
    assert.equal(res.ok, true, res.error)
    assert.match(readFileSync(ran, 'utf8'), /ardhan-agents-cannot-push|remote helper/i)
  }
  assert.throws(() => git(origin, 'rev-parse', 'refs/heads/main'), 'the real pushurl was reached')
  execFileSync('git', ['-c', `remote.origin.pushurl=${origin}`, 'push', 'origin', 'main:main'], { cwd: work, stdio: 'pipe' })
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main').trim(), git(work, 'rev-parse', 'HEAD').trim())
})

test('backend: an agent that could push elsewhere is not started, and the error shows no address or login', async () => {
  const { work, git } = repoWithOrigin()
  git(work, 'config', 'remote.origin.pushurl', 'https://dev:hunter2@example.invalid/own.git')
  const ran = join(work, 'ran')
  const call = pushingAgent(work, ran)
  // A `-c` pair the agent inherits lands after the block, so this is an address no Git version replaces.
  const env = { GIT_CONFIG_PARAMETERS: "'remote.origin.pushurl=https://dev:hunter2@example.invalid/more.git'" }
  for (const role of ['implementer', 'tester']) { // the tester's env is built from scratch
    let started = false
    const res = await call({ role, env, onStart: () => { started = true } })
    assert.equal(res.ok, false, role)
    assert.equal(res.stopReason, 'error')
    assert.match(res.error, CANNOT_BLOCK)
    assert.doesNotMatch(res.error, /hunter2|example\.invalid/)
    assert.deepEqual([started, existsSync(ran)], [false, false], role)
  }
})

test('backend: a review clone, whose own push address is the blocked one, gets its agent', async () => {
  const { work, git } = repoWithOrigin()
  git(work, 'config', 'remote.origin.pushurl', 'ardhan-agents-cannot-push://blocked')
  const ran = join(work, 'ran')
  const res = await pushingAgent(work, ran)()
  assert.equal(res.ok, true, res.error)
  assert.equal(existsSync(ran), true)
})

test('backend: a stop that arrives during the push check starts no agent', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  const stop = new AbortController()
  const real = nodeRunner()
  const run = (argv, o) => { const answer = real(argv, o); stop.abort(); return answer } // git is running when the stop lands
  let started = false
  const res = await pushingAgent(work, ran, { run })({ signal: stop.signal, onStart: () => { started = true } })
  assert.equal(res.stopReason, 'cancelled', res.error)
  assert.deepEqual([started, existsSync(ran)], [false, false])
})

test('backend: a push check with no answer from git starts no agent and says why, with no address', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  const stdout = 'https://example.invalid/own.git\n'
  for (const [answer, why] of [
    [{ code: 127, stdout, stderr: 'spawn git ENOENT', spawnError: 'ENOENT', timedOut: false }, /could not check where the agent's push would go.*could not start git/],
    [{ code: 124, stdout, stderr: 'timed out after 60000 ms', timedOut: true }, /could not check where the agent's push would go.*no answer in 60 seconds/],
  ]) {
    let started = false
    const res = await pushingAgent(work, ran, { run: async () => answer })({ onStart: () => { started = true } })
    assert.equal(res.stopReason, 'error')
    assert.match(res.error, why)
    assert.doesNotMatch(res.error, /example\.invalid/)
    assert.deepEqual([started, existsSync(ran)], [false, false])
  }
})

const BLOCKED_ONLY = { stdout: 'ardhan-agents-cannot-push://blocked\n' }
const OWN_KEPT = { stdout: 'https://example.invalid/own.git\n\nardhan-agents-cannot-push://blocked\n' } // what a Git that keeps the own address says
/** A runner that answers the push check: `config` for `config --get-all`, `url(exe)` for each Git asked for its push addresses. */
const pushCheck = (calls, config, url) => async (argv) => {
  calls.push(argv[0])
  return { code: 0, stdout: '', stderr: '', timedOut: false, ...(argv.includes('config') ? config : url(argv[0])) }
}

test('backend: without an own push address the check is one git call', async () => {
  const { work } = repoWithOrigin()
  const real = nodeRunner()
  const calls = []
  const res = await pushingAgent(work, join(work, 'ran'), { platform: 'win32', run: (argv, o) => { calls.push(argv); return real(argv, o) } })()
  assert.equal(res.ok, true, res.error)
  assert.equal(calls.length, 1)
})

test('backend: on Windows the git on PATH must replace the own push address too', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  for (const [old, why] of [
    [OWN_KEPT, CANNOT_BLOCK],
    [{ code: 127, spawnError: 'ENOENT' }, /could not check where the agent's push would go.*could not start git/],
    [{ code: 128 }, /could not check where the agent's push would go.*git failed \(exit 128\)/],
  ]) {
    const calls = []
    const answer = pushCheck(calls, OWN_KEPT, (exe) => (exe === 'git' ? BLOCKED_ONLY : old))
    const onPath = [] // where the PATH git starts, and the folder it is asked about
    const run = (argv, o) => { if (argv[0] === 'git.exe') onPath.push(o.cwd, argv[argv.indexOf('-C') + 1]); return answer(argv, o) }
    const res = await pushingAgent(work, ran, { platform: 'win32', run })()
    assert.match(res.error, why)
    assert.doesNotMatch(res.error, /example\.invalid/)
    assert.deepEqual([calls, existsSync(ran)], [['git', 'git', 'git.exe'], false])
    assert.deepEqual(onPath, [homedir(), work])
  }
})

test('backend: an own push address that every git replaces starts the agent', async () => {
  const { work } = repoWithOrigin()
  for (const [platform, asked] of [['win32', ['git', 'git', 'git.exe']], ['linux', ['git', 'git']]]) {
    const calls = []
    const res = await pushingAgent(work, join(work, 'ran'), { platform, run: pushCheck(calls, OWN_KEPT, () => BLOCKED_ONLY) })()
    assert.equal(res.ok, true, res.error)
    assert.deepEqual(calls, asked)
  }
})

test('backend: an answer of 1 MiB may have lost an address, so no agent starts', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  const long = { stdout: '\n'.repeat(1024 * 1024) } // the kept end of a longer answer: only allowed lines
  for (const [config, url] of [
    [long, () => BLOCKED_ONLY],
    [OWN_KEPT, (exe) => (exe === 'git' ? long : BLOCKED_ONLY)],
    [OWN_KEPT, (exe) => (exe === 'git' ? BLOCKED_ONLY : long)],
  ]) {
    const res = await pushingAgent(work, ran, { platform: 'win32', run: pushCheck([], config, url) })()
    assert.match(res.error, /could not check where the agent's push would go.*answer was too long/)
    assert.equal(existsSync(ran), false)
  }
})

test('backend: exit 128 of the first push check starts an agent only outside a repository', async () => {
  const run = pushCheck([], { code: 128 }, () => BLOCKED_ONLY)
  const { work } = repoWithOrigin()
  const refused = await pushingAgent(work, join(work, 'ran'), { run })()
  assert.match(refused.error, /could not check where the agent's push would go.*git failed \(exit 128\)/)
  const plain = mkdtempSync(join(tmpdir(), 'ardhan-plain-'))
  const res = await pushingAgent(plain, join(plain, 'ran'), { run })()
  assert.equal(res.ok, true, res.error)
})

/** The real Git as one before 2.31 sees it: GIT_CONFIG_COUNT, and so the block, is not read. */
function gitBefore231() {
  const real = nodeRunner()
  return (argv, o) => real(argv, { ...o, env: { ...o.env, GIT_CONFIG_COUNT: undefined } })
}

test('backend: exit 1 of the first push check in a repository says Git ignored the block, so the real address is refused', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  const run = gitBefore231()
  const refused = await pushingAgent(work, ran, { run })()
  assert.match(refused.error ?? '', /the agent's push cannot be blocked.*this Git version ignores the push block\. Update Git\./)
  assert.doesNotMatch(refused.error, /pushurl/) // none is set, so there is none to remove
  assert.equal(existsSync(ran), false)
  const plain = mkdtempSync(join(tmpdir(), 'ardhan-plain-'))
  const res = await pushingAgent(plain, join(plain, 'ran'), { run })()
  assert.equal(res.ok, true, res.error)
})

test('backend: a Git before 2.31 starts the agent in a repository without an origin', async () => {
  const { work, git } = repoWithOrigin()
  git(work, 'remote', 'remove', 'origin')
  const old = gitBefore231()
  // A missing remote is exit 2 from Git 2.30 on, exit 128 before.
  const older = async (argv, o) => { const r = await old(argv, o); return argv.includes('get-url') ? { ...r, code: 128 } : r }
  for (const [platform, run] of [['win32', old], ['linux', old], ['linux', older]]) {
    const ran = join(mkdtempSync(join(tmpdir(), 'ardhan-ran-')), 'ran')
    const res = await pushingAgent(work, ran, { platform, run })()
    assert.equal(res.ok, true, res.error)
    assert.equal(existsSync(ran), true)
  }
})

test('backend: a Git before 2.31 that cannot say where an origin points starts no agent', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  const old = gitBefore231()
  const run = async (argv, o) => { const r = await old(argv, o); return argv.includes('get-url') ? { ...r, code: 128 } : r }
  const res = await pushingAgent(work, ran, { run })()
  assert.match(res.error ?? '', /could not check where the agent's push would go.*git failed \(exit 128\)/)
  assert.equal(existsSync(ran), false)
})

test('backend: the tester\'s push check does not see the parent\'s git settings, which the tester does not get', async () => {
  const { work } = repoWithOrigin()
  const ran = join(work, 'ran')
  const before = process.env.GIT_CONFIG_PARAMETERS
  process.env.GIT_CONFIG_PARAMETERS = "'remote.origin.pushurl=https://example.invalid/parent.git'"
  try {
    const res = await pushingAgent(work, ran)({ role: 'tester' })
    assert.equal(res.ok, true, res.error)
    assert.equal(existsSync(ran), true)
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_PARAMETERS
    else process.env.GIT_CONFIG_PARAMETERS = before
  }
})

test('backend: the auditor, which has its own Git block, starts in a repository with an own push address', async () => {
  const { origin, work, git } = repoWithOrigin()
  git(work, 'config', 'remote.origin.pushurl', origin)
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', "console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's1', result: 'ok' }))")
  const res = await cliAgentBackend({ host: 'claude-code', exe: { claude } })({ role: 'auditor', route: sonnet, prompt: 'x', cwd: work })
  assert.equal(res.ok, true, res.error)
})

test('a push from an agent environment fails; the engine push (-c remote.origin.pushurl) succeeds', () => {
  const { origin, work, git } = repoWithOrigin()
  const env = { ...process.env, ...noPushEnv(process.env) }
  assert.throws(() => execFileSync('git', ['push', 'origin', 'main:main'], { cwd: work, env, stdio: 'pipe' }), /ardhan-agents-cannot-push|not a git repository|Could not read|no path specified/i) // the last: a Git that keeps the empty value
  assert.throws(() => git(origin, 'rev-parse', 'refs/heads/main'))
  execFileSync('git', ['-c', `remote.origin.pushurl=${origin}`, 'push', 'origin', 'main:main'], { cwd: work, stdio: 'pipe' }) // the engine's own env has no block
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main').trim(), git(work, 'rev-parse', 'HEAD').trim())
})

test('backend: every agent starts with the push block in its environment', async () => {
  const { origin, work, git } = repoWithOrigin()
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', `
    let pushed = 'pushed'
    try { require('node:child_process').execFileSync('git', ['push', 'origin', 'main:main'], { stdio: 'pipe' }) } catch { pushed = 'blocked' }
    console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's1', result: pushed }))`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { claude } })
  const res = await backend({ role: 'implementer', route: sonnet, prompt: 'x', cwd: work })
  assert.equal(res.ok, true, res.error)
  assert.equal(res.text, 'blocked')
  assert.throws(() => git(origin, 'rev-parse', 'refs/heads/main'))
})

test('backend: the identity env reaches the agent (a plain git commit uses it); push and forge blocks still win', async () => {
  const { origin, work, git } = repoWithOrigin()
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', `
    const cp = require('node:child_process')
    cp.execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'by agent'], { stdio: 'pipe' })
    let pushed = 'pushed'
    try { cp.execFileSync('git', ['push', 'origin', 'main:main'], { stdio: 'pipe' }) } catch { pushed = 'blocked' }
    const author = cp.execFileSync('git', ['log', '-1', '--format=%an %ae %cn %ce'], { encoding: 'utf8' }).trim()
    fs.writeFileSync(${JSON.stringify(join(dir, 'env.json'))}, JSON.stringify({ author, pushed, role: process.env.ARDHAN_ROLE, gh: process.env.GH_TOKEN, name: process.env.GIT_AUTHOR_NAME, email: process.env.GIT_COMMITTER_EMAIL }))
    console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's1', result: 'ok' }))`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { claude }, env: { GIT_AUTHOR_NAME: 'from cfg', GH_TOKEN: 'cfg-token' } })
  const env = { GIT_AUTHOR_NAME: 'Repo Dev', GIT_AUTHOR_EMAIL: 'dev@repo.test', GIT_COMMITTER_NAME: 'Repo Dev', GIT_COMMITTER_EMAIL: 'dev@repo.test', GH_TOKEN: 'call-token' }
  const res = await backend({ role: 'implementer', route: sonnet, prompt: 'x', cwd: work, env })
  assert.equal(res.ok, true, res.error)
  const seen = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8'))
  assert.deepEqual(seen, { author: 'Repo Dev dev@repo.test Repo Dev dev@repo.test', pushed: 'blocked', role: 'implementer', gh: '', name: 'Repo Dev', email: 'dev@repo.test' }) // the call env beats cfg.env; the forge block beats both
  assert.throws(() => git(origin, 'rev-parse', 'refs/heads/main'))
})

test('agents run with the skill-autoroute prompt hook off: their skills come in the brief', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', `
    fs.writeFileSync(${JSON.stringify(join(dir, 'env.json'))}, JSON.stringify({ off: process.env.SKILL_AUTOROUTE_DISABLE }))
    console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's1', result: 'ok' }))`)
  for (const role of ['implementer', 'tester']) { // the tester's env is built from scratch, not inherited
    const res = await cliAgentBackend({ host: 'claude-code', exe: { claude } })({ role, route: sonnet, prompt: 'x', cwd: dir })
    assert.equal(res.ok, true, res.error)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')), { off: '1' }, role)
  }
})

test('agents get no forge login: glab/gh config points at an empty folder and token variables are blank', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  process.env.GITLAB_TOKEN = 'real-token'; process.env.GH_TOKEN = 'real-token'
  const hermes = fakeProgram(dir, 'hermes', `
    fs.writeFileSync(${JSON.stringify(join(dir, 'env.json'))}, JSON.stringify({ g: process.env.GLAB_CONFIG_DIR, h: process.env.GH_CONFIG_DIR, gl: process.env.GITLAB_TOKEN, gh: process.env.GH_TOKEN }))
    const usage = argv[argv.indexOf('--usage-file') + 1]
    fs.writeFileSync(usage, JSON.stringify({ input_tokens: 1, output_tokens: 1, model: argv[argv.indexOf('-m') + 1], provider: argv[argv.indexOf('--provider') + 1] }))
    console.log(JSON.stringify({ type: 'result', session_id: 's', exit_code: 0, text: 'ok' }))`)
  try {
    const backend = cliAgentBackend({ host: 'hermes', exe: { hermes } })
    const res = await backend({ role: 'reviewer', route: { provider: 'claude', model: 'claude-sonnet-5-5' }, effort: 'high', prompt: 'x', cwd: dir })
    assert.equal(res.ok, true, res.error)
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8'))
    assert.equal(env.gl, ''); assert.equal(env.gh, '')
    assert.equal(env.g, noForgeEnv().GLAB_CONFIG_DIR); assert.equal(env.h, env.g)
    for (const f of readdirSync(env.g)) assert.doesNotMatch(readFileSync(join(env.g, f), 'utf8'), /token:\s*\S{8,}|oauth_token/, `${f} holds a login`) // glab may write its blank default config here
  } finally { delete process.env.GITLAB_TOKEN; delete process.env.GH_TOKEN }
})

/** A fake agent that ignores SIGTERM, writes its pid, and starts a child in its own session that also ignores SIGTERM and writes its pid. */
function stubbornAgent(dir) {
  const child = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'child.pid'))}, String(process.pid)); setInterval(() => {}, 1000)`
  const path = join(dir, 'agent.js')
  writeFileSync(path, `process.on('SIGTERM', () => {})
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'agent.pid'))}, String(process.pid))
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { detached: true, stdio: 'ignore' }).unref()
setInterval(() => {}, 1000)
`)
  return path
}

test('streamRun: an aborted call resolves only after the agent and a SIGTERM-proof child in another session are dead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-agent-'))
  const c = new AbortController()
  const done = streamRun([process.execPath, stubbornAgent(dir)], { cwd: dir, signal: c.signal })
  for (let i = 0; i < 100 && !(existsSync(join(dir, 'agent.pid')) && existsSync(join(dir, 'child.pid'))); i++) await new Promise((r) => setTimeout(r, 50))
  const pids = ['agent.pid', 'child.pid'].map((f) => Number(readFileSync(join(dir, f), 'utf8')))
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  assert.ok(pids.every(alive))
  c.abort()
  const r = await done
  assert.equal(r.aborted, true)
  assert.deepEqual(pids.map(alive), [false, false], 'both are gone when the call resolves')
})

test('streamRun: an orphan in the group of a leader that already exited is ended before the call resolves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-agent-'))
  const worker = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'worker.pid'))}, String(process.pid)); setInterval(() => {}, 1000)`
  const path = join(dir, 'leader.js')
  writeFileSync(path, `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit' }).unref()
setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(join(dir, 'worker.pid'))})) process.exit(0) }, 20)
`)
  const c = new AbortController()
  const done = streamRun([process.execPath, path], { cwd: dir, signal: c.signal })
  for (let i = 0; i < 100 && !existsSync(join(dir, 'worker.pid')); i++) await new Promise((r) => setTimeout(r, 50))
  await new Promise((r) => setTimeout(r, 300)) // the leader is gone; the worker holds the output pipes
  const pid = Number(readFileSync(join(dir, 'worker.pid'), 'utf8'))
  const alive = (p) => { try { process.kill(p, 0); return true } catch { return false } }
  assert.ok(alive(pid))
  c.abort()
  const r = await done
  assert.equal(r.aborted, true)
  assert.equal(alive(pid), false, 'the orphan is gone when the call resolves')
})

test('backend: the tester starts with a clean environment (no service credentials) and other roles lose them too (scrubEnv)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', `
    const seen = ['DATABASE_URL', 'AWS_SECRET_ACCESS_KEY', 'PATH', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB'].filter((k) => process.env[k] !== undefined)
    console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's1', result: seen.join(',') }))`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { claude } })
  process.env.DATABASE_URL = 'postgres://user:pw@db.example/prod'
  process.env.AWS_SECRET_ACCESS_KEY = 'not-for-the-app'
  try {
    const tester = await backend({ role: 'tester', route: sonnet, prompt: 'x', cwd: dir })
    assert.equal(tester.ok, true, tester.error)
    assert.equal(tester.text, 'PATH,CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')
    const other = await backend({ role: 'implementer', route: sonnet, prompt: 'x', cwd: dir })
    assert.equal(other.text, 'PATH')
  } finally { delete process.env.DATABASE_URL; delete process.env.AWS_SECRET_ACCESS_KEY }
  const env = testerEnv({ DATABASE_URL: 'x', HOME: '/h', ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', AWS_PROFILE: 'prod' }, mkdtempSync(join(tmpdir(), 'ardhan-cloud-test-')))
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AZURE_CONFIG_DIR', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB', 'CLOUDSDK_CONFIG', 'DOCKER_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS', 'HOME', 'KUBECONFIG', 'NETRC'])
})

test('testerEnv: HOME stays but the cloud SDK credential files under it are pointed at nothing', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ardhan-cloud-test-'))
  const env = testerEnv({ HOME: '/h', AWS_SHARED_CREDENTIALS_FILE: '/h/.aws/credentials', GOOGLE_APPLICATION_CREDENTIALS: '/h/key.json', KUBECONFIG: '/h/.kube/config', DOCKER_CONFIG: '/h/.docker', NETRC: '/h/.netrc' }, dataDir)
  assert.equal(env.HOME, '/h')
  assert.equal(env.AWS_SHARED_CREDENTIALS_FILE, '/dev/null')
  assert.equal(env.AWS_CONFIG_FILE, '/dev/null')
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, '')
  for (const k of ['CLOUDSDK_CONFIG', 'AZURE_CONFIG_DIR']) assert.deepEqual(readdirSync(env[k]), [], `${k} is an empty folder`)
  // kubectl, Docker and curl: a path inside the attempt's empty folder, where nothing exists
  for (const k of ['KUBECONFIG', 'DOCKER_CONFIG', 'NETRC']) {
    assert.ok(env[k].startsWith(`${env.CLOUDSDK_CONFIG}/`), `${k} is inside the empty config folder`)
    assert.equal(existsSync(env[k]), false, `${k} points at nothing`)
  }
  assert.ok(env.CLOUDSDK_CONFIG.startsWith(`${dataDir}/`), 'the empty folder is inside the data folder')
  assert.deepEqual(readdirSync(env.CLOUDSDK_CONFIG), [])
})

test('testerEnv: two attempts never share a config folder', () => {
  const a = testerEnv({}, mkdtempSync(join(tmpdir(), 'ardhan-cloud-test-')))
  const b = testerEnv({}, mkdtempSync(join(tmpdir(), 'ardhan-cloud-test-')))
  assert.notEqual(a.CLOUDSDK_CONFIG, b.CLOUDSDK_CONFIG)
  assert.notEqual(a.KUBECONFIG, b.KUBECONFIG)
})

test('cliAgentBackend: a tester gets its config folder inside the dataDir the engine passed; none passed, a folder of its own call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-fake-'))
  const claude = fakeProgram(dir, 'claude', `
    console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's1', result: process.env.KUBECONFIG }))`)
  const backend = cliAgentBackend({ host: 'claude-code', exe: { claude } })
  const dataDir = mkdtempSync(join(tmpdir(), 'ardhan-tester-'))
  const given = await backend({ role: 'tester', route: sonnet, prompt: 'x', cwd: dir, dataDir })
  assert.equal(given.text, join(dataDir, 'no-cloud', 'kubeconfig'))
  const [one, two] = [await backend({ role: 'tester', route: sonnet, prompt: 'x', cwd: dir }), await backend({ role: 'tester', route: sonnet, prompt: 'x', cwd: dir })]
  assert.ok(one.text && two.text && one.text !== two.text, 'no dataDir: each call has its own folder, not a shared one')
})

test('native runAgent: a tester\'s activation gets the attempt\'s environment (config folder, KUBECONFIG, DOCKER_CONFIG, NETRC); another role gets only the blanked credentials; the effort retry keeps it', async () => {
  const requests = []
  const subagents = { async startActivation(spec) {
    requests.push(spec.request)
    if (spec.request.agentOptions.reasoningEffort) throw new Error('unsupported effort')
    return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }), dispose: async () => {} }
  } }
  process.env.DATABASE_URL = 'postgres://user:***@db.example/prod'
  try {
    const dataDir = mkdtempSync(join(tmpdir(), 'ardhan-native-'))
    const res = await nativeAgent({ subagents, parent: {}, role: 'tester', route: sonnet, effort: 'medium', prompt: 'x', cwd: dataDir, dataDir })
    assert.equal(res.ok, true, res.error)
    assert.equal(requests.length, 2) // the first start refused the effort, the retry started it
    for (const { env } of requests) {
      assert.equal(env.DATABASE_URL, '') // blanked: the host may merge this env over its own
      assert.equal(env.CLOUDSDK_CONFIG, join(dataDir, 'no-cloud'))
      for (const k of ['KUBECONFIG', 'DOCKER_CONFIG', 'NETRC']) assert.ok(env[k].startsWith(`${env.CLOUDSDK_CONFIG}/`) && !existsSync(env[k]), k)
    }
    assert.deepEqual(readdirSync(join(dataDir, 'no-cloud')), [])
    requests.length = 0
    await nativeAgent({ subagents, parent: {}, role: 'implementer', route: sonnet, prompt: 'x', cwd: dataDir })
    for (const { env } of requests) { // the retry too
      assert.equal(env.DATABASE_URL, '')
      assert.deepEqual(Object.values(env).filter(Boolean), [])
    }
    const noDir = await nativeAgent({ subagents, parent: {}, role: 'tester', route: sonnet, prompt: 'x', cwd: dataDir })
    assert.equal(noDir.ok, false) // a tester with no data folder is not started with a shared environment
  } finally { delete process.env.DATABASE_URL }
})
