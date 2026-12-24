import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, chmodSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { orcaCards, orcaHiddenWarning } from '../src/orca.js'
import { orcaCli } from '../src/tracker-orca.js'
import { tasksOf } from '../src/team.js'
import { waitGone } from './gone.mjs'

delete process.env.ORCA_CLI_COMMAND
delete process.env.ORCA_DEV_REPO_ROOT

const ARDHAN_BIN = new URL('../bin/ardhan.mjs', import.meta.url).pathname
const WT = mkdtempSync(join(tmpdir(), 'ardhan-orca-wt-')) // a real folder: the hook skips a run whose worktree is gone
const ok = (result = {}) => ({ code: 0, stdout: JSON.stringify({ id: 'x', ok: true, result }), stderr: '' })
const refused = (code, message = 'no') => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }), stderr: '' })

/** A runner that records argv and answers like Orca; `answer(argv)` overrides the reply of any call. */
function fake(answer = () => undefined) {
  const calls = []
  const run = async (argv, opts) => {
    calls.push({ argv, opts })
    const own = await answer(argv)
    if (own) return own
    const [, a, b] = argv
    if (a === 'terminal' && b === 'create') return ok({ terminal: { handle: 'term_1' } })
    return ok({})
  }
  const verbs = () => calls.map((c) => c.argv.slice(1, 3).join(' '))
  const of = (verb) => calls.filter((c) => c.argv.slice(1, 3).join(' ') === verb).map((c) => c.argv)
  const arg = (argv, flag) => argv[argv.indexOf(flag) + 1]
  /** The card writes of `worktree set` (those with a board status); links and lineage are `worktree set` calls without one. */
  const cards = () => of('worktree set').filter((a) => a.includes('--workspace-status'))
  /** `worktree set` calls that carry `flag` (a link or the lineage). */
  const sets = (flag) => of('worktree set').filter((a) => a.includes(flag))
  /** The needs-you chats (terminal tabs) and the progress tabs. */
  const chats = () => of('terminal create').filter((a) => arg(a, '--title').endsWith('needs you'))
  const tabs = () => of('terminal create').filter((a) => !arg(a, '--title').endsWith('needs you'))
  return { calls, run, verbs, of, arg, cards, sets, chats, tabs }
}

function setup(config = { orca: true }, answer) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-orca-'))
  const store = new Store()
  const f = fake(answer)
  const hook = orcaCards({ config, run: f.run, store })
  /** A run in the store at `stage`, with a worktree. */
  const make = (stage, extra = {}) => store.save({
    ...newRun(store, { sessionId: 's', repo: '/repos/app', goal: 'Add dark mode' }),
    stage, stageAt: Date.now(), worktree: { path: WT, branch: 'feat/x', baseCommit: 'abc' },
    spec: { title: 'Add dark mode', text: 't', sha256: 's' }, ...extra,
  })
  const move = (id, stage, extra = {}) => store.update(id, (r) => { r.stage = stage; r.stageAt = Date.now(); Object.assign(r, extra) })
  return { store, f, hook, make, move }
}

const STATUS = {
  plan: ['in-progress'], implement: ['in-progress'], checks: ['in-progress'], review: ['in-progress'], repair: ['in-progress'],
  ready: ['needs-you', '--unread'], ship: ['needs-you', '--unread'], blocked: ['needs-you', '--unread'], paused: ['needs-you', '--unread'],
  done: ['completed', '--read'], cancelled: ['completed'],
}

test('AC1: every stage maps to its board status, one worktree set call each', async () => {
  for (const [stage, flags] of Object.entries(STATUS)) {
    const { f, hook, make, store } = setup()
    const r = make(stage, stage === 'blocked' ? { blocked: { reason: 'repeated_failure' } } : {})
    await hook(store.get(r.id), 'implement')
    const [argv] = f.cards()
    assert.deepEqual(argv.slice(0, 5), [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}`], stage)
    assert.equal(argv[5], '--display-name')
    assert.equal(argv[7], '--comment')
    assert.deepEqual(argv.slice(9), ['--workspace-status', ...flags, '--json'], stage)
    assert.equal(f.cards().length, 1, stage)
  }
})

test('AC1: no card for a stage without a status (approve)', async () => {
  const { f, hook, make, store } = setup()
  const r = make('approve')
  await hook(store.get(r.id), 'plan')
  assert.deepEqual(f.cards(), [])
})

test('AC1: the name is ticket key + title cut to 60; running comment: now, step N of M, round; waiting: why and You:', async () => {
  const { f, hook, make, store } = setup()
  const long = 'Make the dark mode switch follow the system setting and remember the choice per user'
  const r = make('repair', { round: 2, ticket: { ref: 'https://x/1', key: 'ABC-12' }, spec: { title: long, text: 't', sha256: 's' }, steps: [{ key: 'implement', label: 'Implement', state: 'done', startedAt: 1, endedAt: 2 }] })
  await hook(store.get(r.id), 'checks')
  let argv = f.cards()[0]
  assert.equal(argv[6], `ABC-12 ${long}`.slice(0, 60))
  assert.match(argv[8], /^Repairing · step 1 of \d+/)
  assert.match(argv[8], /round 2$/)
  assert.doesNotMatch(argv[8], /\d+s/) // no clock: the comment only changes with the stage

  const n = setup()
  const w = n.make('blocked', { ticket: { ref: '#7', number: 7 }, blocked: { reason: 'repeated_failure' } })
  await n.hook(n.store.get(w.id), 'review')
  argv = n.f.cards()[0]
  assert.match(argv[6], /^#7 Add dark mode$/)
  assert.equal(argv[8], 'Blocked: repeated_failure · You: decide on the block')
})

test('AC1: a Bash command in the agent activity never reaches the card', async () => {
  const { f, hook, make, store } = setup()
  const r = make('implement', { agents: [{ id: 'a1', role: 'implementer', model: 'claude-sonnet-5-5', status: 'running', startedAt: 1, activity: 'Bash curl -H "Authorization: Bearer SECRET"' }], steps: [{ key: 'implement', label: 'Implement', state: 'running', startedAt: Date.now() }] })
  await hook(store.get(r.id), 'plan')
  assert.doesNotMatch(f.calls.map((c) => c.argv.join(' ')).join('\n'), /SECRET|curl/)
})

test('AC2: the written card is stored; orca is called again only when name, comment or status changed', async () => {
  const { f, hook, make, move, store } = setup()
  const r = make('implement')
  await hook(store.get(r.id), 'plan')
  await hook(store.get(r.id), 'plan')
  assert.equal(f.cards().length, 1)
  const card = store.get(r.id).orca.card
  assert.equal(card.status, 'in-progress')
  assert.match(card.comment, /Implementing/)
  move(r.id, 'checks')
  await hook(store.get(r.id), 'implement')
  assert.equal(f.cards().length, 2)
  assert.match(store.get(r.id).orca.card.comment, /Running checks/)
  move(r.id, 'checks') // same card again
  await hook(store.get(r.id), 'checks')
  assert.equal(f.cards().length, 2)
})

test('AC3: the progress tab opens once, with no focus; its handle is stored; later stages and a re-created worktree open no second', async () => {
  const { f, hook, make, move, store } = setup()
  const r = make('implement')
  await hook(store.get(r.id)) // the worktree was made
  assert.deepEqual(f.of('terminal create'), [[orcaCli(), 'terminal', 'create', '--worktree', `path:${WT}`, '--title', `Ardhan ${r.id}`, '--command', `node ${new URL('../bin/ardhan.mjs', import.meta.url).pathname} follow ${r.id} --every 600`, '--json']])
  assert.ok(!f.calls.some((c) => c.argv.includes('--focus')))
  assert.equal(store.get(r.id).orca.terminal, 'term_1')
  move(r.id, 'checks')
  await hook(store.get(r.id), 'implement')
  await hook(store.get(r.id)) // worktree re-created
  assert.equal(f.of('terminal create').length, 1)
})

test('AC3: two quick stage changes queue behind each other: one tab, no chat', async () => {
  const { f, hook, make, store } = setup()
  const r = make('ready')
  const first = hook(store.get(r.id), 'review')
  const second = hook(store.get(r.id), 'review')
  await Promise.all([first, second])
  assert.equal(f.tabs().length, 1)
  assert.equal(f.chats().length, 0)
})

test('AC3: a run without a worktree path gets nothing', async () => {
  const { f, hook, make, store } = setup()
  const r = make('plan', { worktree: null })
  await hook(store.get(r.id), undefined)
  assert.deepEqual(f.calls, [])
})

test('AC4: no chat, no brief: ready, ship, blocked and paused make one card and no needs-you chat, no hermes call, no briefs folder', async () => {
  for (const stage of ['ready', 'ship', 'blocked', 'paused']) {
    const { f, hook, make, store } = setup({ orca: true, exe: { hermes: '/opt/h b/hermes' } })
    const r = make(stage, stage === 'blocked' ? { blocked: { reason: 'no_progress' } } : {})
    await hook(store.get(r.id), 'review')
    assert.deepEqual(f.chats(), [], stage)
    assert.equal(f.tabs().length, 1, stage) // only the progress tab
    assert.equal(f.of('agent launch').length, 0, stage)
    assert.ok(!f.calls.some((c) => c.argv.join(' ').replaceAll(WT, '').replaceAll(ARDHAN_BIN, '').includes('hermes')), stage) // the temp folder or checkout path may hold the word
    assert.equal(existsSync(join(process.env.ARDHAN_HOME, 'briefs')), false, stage)
    assert.equal(f.cards().length, 1, stage)
    assert.deepEqual(f.cards()[0].slice(9), ['--workspace-status', 'needs-you', '--unread', '--json'], stage)
    assert.equal(store.get(r.id).orca.episode, undefined, stage)
  }
})

test('a run waiting on the main chat: a needs-you --unread card with the why line, no chat, and the card follows the count', async () => {
  const { f, hook, make, store } = setup()
  const tester = { head: 'h', cases: { 'AC1#1': { status: 'pass' }, 'AC1#2': { status: 'not-run' } } }
  const r = make('review', { outcome: 'WAITING', mainChat: { head: 'h', cases: ['AC1#2'], at: 1 }, tester })
  await hook(store.get(r.id), 'review')
  assert.equal(f.cards().length, 1)
  assert.deepEqual(f.cards()[0].slice(9), ['--workspace-status', 'needs-you', '--unread', '--json'])
  assert.match(f.arg(f.cards()[0], '--comment'), /Waiting on main chat: 1 not-run cases/)
  assert.doesNotMatch(f.arg(f.cards()[0], '--comment'), /READY|Ready to ship/)
  assert.deepEqual(f.chats(), [])
  const plain = make('review') // the same stage, no marker: a run in progress
  await hook(store.get(plain.id), 'checks')
  assert.deepEqual(f.cards().at(-1).slice(9), ['--workspace-status', 'in-progress', '--json'])
})

test('a run waiting on the main chat after the branch moved: the card says so and names no proof-report case', async () => {
  const { f, hook, make, store } = setup()
  const r = make('review', { outcome: 'WAITING', mainChat: { head: 'h', cases: [], movedTo: 'x', at: 1 }, tester: { head: 'h', cases: { 'AC1#1': { status: 'pass' } } } })
  await hook(store.get(r.id), 'review')
  assert.deepEqual(f.cards()[0].slice(9), ['--workspace-status', 'needs-you', '--unread', '--json'])
  assert.match(f.arg(f.cards()[0], '--comment'), /Waiting on main chat: the branch moved after the proof/)
  assert.doesNotMatch(f.arg(f.cards()[0], '--comment'), /0 not-run|proof-report/)
})

test('AC4: a new waiting episode (blocked → resume → blocked) still opens no chat, and the card follows', async () => {
  const { f, hook, make, move, store } = setup()
  const r = make('blocked', { blocked: { reason: 'x' } })
  await hook(store.get(r.id), 'implement')
  move(r.id, 'implement')
  await hook(store.get(r.id), 'blocked')
  move(r.id, 'blocked', { blocked: { reason: 'y' } })
  await hook(store.get(r.id), 'implement')
  assert.deepEqual(f.chats(), [])
  assert.equal(f.tabs().length, 1)
  assert.equal(f.cards().length, 3) // needs-you, in-progress, needs-you
})

test('AC5: opt-in off (no key, or anything but true) makes no hook and no call', async () => {
  for (const config of [{}, { orca: false }, { orca: 'true' }, { orca: 1 }, undefined]) {
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-orca-'))
    const f = fake()
    assert.equal(orcaCards({ config, run: f.run, store: new Store() }), null, JSON.stringify(config))
    assert.deepEqual(f.calls, [])
  }
})

test('AC5: the executable is ORCA_CLI_COMMAND, else orca-ide on Linux', async () => {
  if (process.platform === 'linux') {
    const { f, hook, make, store } = setup()
    await hook(store.get(make('implement').id), 'plan')
    assert.ok(f.calls.length && f.calls.every((c) => c.argv[0] === 'orca-ide'))
  }
  process.env.ORCA_CLI_COMMAND = '/opt/orca/bin/orca-x'
  try {
    const { f, hook, make, store } = setup()
    await hook(store.get(make('implement').id), 'plan')
    assert.ok(f.calls.length && f.calls.every((c) => c.argv[0] === '/opt/orca/bin/orca-x'))
  } finally { delete process.env.ORCA_CLI_COMMAND }
})

test('AC5: every call has --json and a timeout of about 10 s', async () => {
  const { f, hook, make, store } = setup()
  await hook(store.get(make('ready').id), 'review')
  assert.equal(f.calls.filter((c) => !c.argv.includes('--parent-worktree')).length, 2) // the tab and the card (the lineage link is another call)
  for (const c of f.calls) { assert.equal(c.argv.at(-1), '--json'); assert.equal(c.opts.timeoutMs, 10_000) }
})

const isRepoShow = (argv) => argv[1] === 'repo' && argv[2] === 'show'
const visibility = (v) => ok({ repo: { externalWorktreeVisibility: v } })

// `hides`: the answer to `repo show` is `hide`, so orcaHiddenWarning itself warns (and each refused call costs one extra `repo show`)
const FAILS = {
  'a failing CLI': { answer: () => ({ code: 1, stdout: '', stderr: 'connect ECONNREFUSED' }), note: /start Orca/ },
  'a CLI that hangs past the timeout': { answer: () => ({ code: 124, stdout: '', stderr: 'timed out', timedOut: true }), note: /start Orca/ },
  'a missing CLI (runner throws ENOENT)': { answer: () => { throw Object.assign(new Error('spawn orca-ide ENOENT'), { code: 'ENOENT' }) }, note: /install orca-ide or set ORCA_CLI_COMMAND/ },
  'a missing CLI (runner answers 127)': { answer: () => ({ code: 127, stdout: '', stderr: 'spawn orca-ide ENOENT' }), note: /install orca-ide or set ORCA_CLI_COMMAND/ },
  'a hidden worktree (selector_not_found, repo show says hide)': { answer: (argv) => (isRepoShow(argv) ? visibility('hide') : refused('selector_not_found', 'worktree not found')), note: /in Orca, show external worktrees for app/, hides: true },
  'a refused answer': { answer: () => refused('runtime_unavailable'), note: /start Orca/ },
}

for (const [name, { answer, note }] of Object.entries(FAILS)) {
  test(`AC6: ${name}: run unchanged, exactly one plain note naming the fix`, async () => {
    const { f, hook, make, move, store } = setup({ orca: true }, answer)
    const r = make('ready')
    const before = store.get(r.id)
    await hook(before, 'review')
    const after = store.get(r.id)
    assert.equal(after.stage, 'ready')
    assert.equal(after.stageAt, before.stageAt)
    assert.equal(after.outcome, before.outcome)
    assert.equal(after.notes.length, 1)
    assert.match(after.notes[0].text, note)
    assert.equal(after.orca.warned, true)
    // later calls are still tried (Orca can start mid-run) but stay silent
    const tried = f.calls.length
    move(r.id, 'implement')
    await hook(store.get(r.id), 'ready')
    assert.ok(f.calls.length > tried)
    assert.equal(store.get(r.id).notes.length, 1)
    assert.equal(store.get(r.id).stage, 'implement')
  })
}

test('AC6: a hidden worktree: after the note no more repo show reads are made', async () => {
  const { f, hook, make, move, store } = setup({ orca: true }, FAILS['a hidden worktree (selector_not_found, repo show says hide)'].answer)
  const r = make('ready')
  await hook(store.get(r.id), 'review')
  assert.equal(f.of('repo show').length, 1)
  move(r.id, 'implement')
  await hook(store.get(r.id), 'ready')
  assert.equal(f.of('repo show').length, 1)
  assert.equal(store.get(r.id).notes.length, 1)
})

for (const [name, show] of Object.entries({ show: () => visibility('show'), inherit: () => visibility('inherit'), 'a failing repo show': () => ({ code: 1, stdout: '', stderr: 'connect ECONNREFUSED' }), 'a refused repo show': () => refused('runtime_unavailable') })) {
  test(`AC5: selector_not_found while the repo setting is ${name}: no note, no warned flag; the next healthy hook opens the one tab`, async () => {
    let healthy = false
    let accepted = 0 // progress tabs Orca accepted
    const { f, hook, make, store } = setup({ orca: true }, (argv) => {
      if (isRepoShow(argv)) return show()
      if (!healthy) return refused('selector_not_found', 'worktree not found')
      if (argv[2] === 'create' && !argv.includes('Ardhan ' + r.id + ' needs you')) accepted++
    })
    const r = make('ready')
    await hook(store.get(r.id), 'review')
    const first = store.get(r.id)
    assert.equal(first.notes.length, 0)
    assert.equal(first.orca?.warned, undefined)
    assert.ok(f.of('repo show').length >= 1)
    assert.equal(first.orca?.terminal, undefined)
    healthy = true
    await hook(store.get(r.id))
    const after = store.get(r.id)
    assert.equal(after.notes.length, 0)
    assert.equal(after.orca.warned, undefined)
    assert.equal(after.orca.terminal, 'term_1')
    assert.ok(after.orca.card)
    assert.equal(accepted, 1)
    assert.equal(f.of('repo set').length, 0)
  })
}

test('AC6: a call that ignores the timeout kill is dropped after the grace, and the queue goes on', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let n = 0
    const { f, hook, make, store } = setup({ orca: true }, () => (n++ === 0 ? new Promise(() => {}) : undefined))
    const r = make('implement')
    const done = hook(store.get(r.id), 'plan')
    await new Promise((res) => setImmediate(res))
    mock.timers.tick(16_001)
    await done
    assert.match(store.get(r.id).notes[0].text, /start Orca/)
    assert.ok(f.calls.length >= 2) // the card was still tried
  } finally { mock.timers.reset() }
})

/** A lost create reply, then a list answering with `tabs(id)`: the progress tab must be found (or not) without a second create. */
async function lostReply(tabs) {
  let created = false
  const t = setup({ orca: true }, (argv) => {
    if (argv[2] === 'create' && !argv.some((a) => a.startsWith('hermes chat'))) { created = true; return { code: 124, stdout: '', stderr: 'timed out', timedOut: true } } // created, reply lost
    if (argv[2] === 'list') return ok({ terminals: created ? tabs(t.r.id) : [] })
  })
  t.r = t.make('implement')
  await t.hook(t.store.get(t.r.id), 'plan')
  assert.equal(t.f.tabs().length, 1)
  assert.ok(t.store.get(t.r.id).orca.terminalAsked) // the request is stored
  assert.equal(t.store.get(t.r.id).orca.terminal, undefined)
  t.move(t.r.id, 'checks')
  await t.hook(t.store.get(t.r.id), 'implement')
  return t
}

// Orca reports the shell's own title (`zsh`), never ours: the tab is found by command, preview or handle.
for (const [name, tab] of Object.entries({
  'its command': (id) => ({ handle: 'term_9', title: 'zsh', command: `node /x/ardhan.mjs follow ${id} --every 600`, preview: '' }),
  'its preview': (id) => ({ handle: 'term_9', title: 'zsh', preview: `$ ardhan follow ${id}\nrun ${id} implement` }),
})) {
  test(`AC3: a lost reply after a created tab: the next hook finds the tab by ${name}, never creates a second`, async () => {
    const { f, store, r } = await lostReply((id) => [tab(id)])
    assert.equal(f.tabs().length, 1) // reconciled, not repeated
    assert.equal(f.of('terminal list').length, 1)
    assert.equal(store.get(r.id).orca.terminal, 'term_9')
  })
}

test('AC3: a lost reply: the needs-you chat tab is not taken for the progress tab', async () => {
  const chat = (id) => ({ handle: 'term_5', title: 'zsh', command: `hermes chat --cli --yolo --query-file /h/briefs/${id}-1.txt`, preview: `Ardhan run ${id} waits for the user` })
  const { f, store, r } = await lostReply((id) => [chat(id)])
  assert.equal(f.tabs().length, 2) // the progress tab was not found: tried again
  assert.notEqual(store.get(r.id).orca.terminal, 'term_5')
})

const read = (tails) => (argv) => (argv[2] === 'read' ? ok({ terminal: { handle: argv[4], tail: tails[argv[4]] ?? '' } }) : undefined)

test('AC5: a lost reply and list rows with only a handle and the shell title: the tab whose output shows `follow <RUN>` is taken', async () => {
  let created = false
  const t = setup({ orca: true }, (argv) => {
    if (argv[2] === 'create') { created = true; return { code: 124, stdout: '', stderr: 'timed out', timedOut: true } }
    if (argv[2] === 'list') return ok({ terminals: created ? [{ handle: 'term_7', title: 'dev@host: ~/path' }, { handle: 'term_8', title: 'dev@host: ~/path' }, { handle: 'term_9', title: 'dev@host: ~/path' }] : [] })
    return read({
      term_7: `$ hermes chat --cli --yolo --query-file /h/briefs/${t.r.id}-1.txt\nfollow ${t.r.id}`, // the chat: not the progress tab
      term_8: 'dev@host:~$ ls',
      term_9: `$ node /x/ardhan.mjs follow ${t.r.id} --every 600\nrun ${t.r.id} implement`,
    })(argv)
  })
  t.r = t.make('implement')
  await t.hook(t.store.get(t.r.id), 'plan')
  t.move(t.r.id, 'checks')
  await t.hook(t.store.get(t.r.id), 'implement')
  assert.equal(t.f.tabs().length, 1) // no second create
  assert.equal(t.store.get(t.r.id).orca.terminal, 'term_9')
  assert.deepEqual(t.f.of('terminal read').map((a) => a.slice(1)), ['term_7', 'term_8', 'term_9'].map((h) => ['terminal', 'read', '--terminal', h, '--json'])) // stops at the match
})

test('AC5: a lost reply and a read that times out on the original tab: no second tab; the next hook finds it', async () => {
  let created = false
  let readable = false
  const t = setup({ orca: true }, (argv) => {
    if (argv[2] === 'create') { created = true; return { code: 124, stdout: '', stderr: 'timed out', timedOut: true } }
    if (argv[2] === 'list') return ok({ terminals: created ? [{ handle: 'term_9', title: 'dev@host: ~/path' }] : [] })
    if (argv[2] === 'read') return readable ? ok({ terminal: { handle: 'term_9', tail: `$ node /x/ardhan.mjs follow ${t.r.id} --every 600` } }) : { code: 124, stdout: '', stderr: 'timed out', timedOut: true }
  })
  t.r = t.make('implement')
  await t.hook(t.store.get(t.r.id), 'plan')
  t.move(t.r.id, 'checks')
  await t.hook(t.store.get(t.r.id), 'implement') // the read of the only tab times out
  assert.equal(t.f.tabs().length, 1) // creation stays pending, no duplicate
  assert.ok(t.store.get(t.r.id).orca.terminalAsked)
  assert.equal(t.store.get(t.r.id).orca.terminal, undefined)
  readable = true
  await t.hook(t.store.get(t.r.id), 'checks')
  assert.equal(t.f.tabs().length, 1)
  assert.equal(t.store.get(t.r.id).orca.terminal, 'term_9')
})

test('AC5: no terminal read outside the lost-reply path', async () => {
  const plain = setup()
  const a = plain.make('implement')
  await plain.hook(plain.store.get(a.id), 'plan')
  plain.move(a.id, 'ready')
  await plain.hook(plain.store.get(a.id), 'implement')
  assert.equal(plain.f.of('terminal read').length, 0)
  // a lost reply found by the list row itself needs no read either
  const { f } = await lostReply((id) => [{ handle: 'term_9', title: 'zsh', command: `node /x/ardhan.mjs follow ${id} --every 600` }])
  assert.equal(f.of('terminal read').length, 0)
  // a list that cannot answer reads nothing
  const down = setup({ orca: true }, (argv) => (argv[2] === 'create' || argv[2] === 'list' ? { code: 1, stdout: '', stderr: 'timed out' } : undefined))
  const b = down.make('implement')
  await down.hook(down.store.get(b.id), 'plan')
  await down.hook(down.store.get(b.id), 'plan')
  assert.equal(down.f.of('terminal read').length, 0)
})

test('AC3: a lost reply and a list that cannot answer: no second tab either; a refused create is retried', async () => {
  const lost = setup({ orca: true }, (argv) => (argv[2] === 'create' || argv[2] === 'list' ? { code: 1, stdout: '', stderr: 'timed out' } : undefined))
  const a = lost.make('implement')
  await lost.hook(lost.store.get(a.id), 'plan')
  await lost.hook(lost.store.get(a.id), 'plan')
  assert.equal(lost.f.of('terminal create').length, 1)
  const refusing = setup({ orca: true }, (argv) => (argv[2] === 'create' ? refused('runtime_unavailable') : undefined))
  const b = refusing.make('implement')
  await refusing.hook(refusing.store.get(b.id), 'plan')
  await refusing.hook(refusing.store.get(b.id), 'plan')
  assert.equal(refusing.f.of('terminal create').length, 2) // an answer of "no": nothing was created
  assert.equal(refusing.f.of('terminal list').length, 0)
})

test('AC1: the card shows the step that started after the stage changed (engine step start refreshes it)', async () => {
  const { f, hook, make, store } = setup()
  const r = make('implement')
  await hook(store.get(r.id), 'plan') // the stage changed: no step yet
  assert.match(f.cards()[0][8], /step 0 of/)
  store.update(r.id, (x) => { x.steps = [{ key: 'implement', label: 'Implement', state: 'running', startedAt: Date.now() }] })
  await hook(store.get(r.id)) // the engine's stepStart
  assert.match(f.cards()[1][8], /step 1 of \d+/)
})

test('AC6: a CLI that ignores SIGTERM is killed (SIGKILL) and the queue goes on', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-orca-cli-'))
  const cli = join(dir, 'orca-stubborn')
  // sh records the pid and execs node under the same pid: under load node's own start can lose the race with the kill
  writeFileSync(cli, `#!/bin/sh\necho $$ > ${JSON.stringify(join(dir, 'pid'))}\nexec ${JSON.stringify(process.execPath)} -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"\n`)
  chmodSync(cli, 0o755)
  process.env.ORCA_CLI_COMMAND = cli
  try {
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-orca-'))
    const store = new Store()
    const hook = orcaCards({ config: { orca: true }, run: nodeRunner(), store, callMs: 3000 }) // long enough for node to start the stub on a loaded machine: it must write its pid before the kill
    const r = store.save({ ...newRun(store, { sessionId: 's', repo: '/repos/app', goal: 'Add dark mode' }), stage: 'implement', stageAt: Date.now(), worktree: { path: WT, branch: 'b', baseCommit: 'a' }, orca: { terminal: 'term_1' } })
    await hook(store.get(r.id), 'plan') // one call: the card
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    await waitGone(pid) // gone, not only abandoned; bounded wait: the kill can land late under load
    assert.match(store.get(r.id).notes[0].text, /start Orca/)
  } finally { delete process.env.ORCA_CLI_COMMAND }
})

// ---- the engine: Orca never changes a run

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-orca-repo-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 2, lessons: false }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

const subagents = {
  async startActivation(spec) {
    const role = spec.label.replace('ardhan ', '')
    if (role === 'implementer') writeFileSync(join(spec.request.cwd, 'app.js'), 'export const a = 2\n')
    const structured = role === 'reviewer' ? { ready: true, summary: 'ok', findings: [] } : undefined
    return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], structured }), dispose: async () => {} }
  },
}

async function runWith(orcaFor) {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-orca-home-'))
  const store = new Store()
  const pending = []
  const hook = orcaFor(store)
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), orca: hook && Object.assign((r, prev) => { const p = hook(r, prev); pending.push(p); return p }, { close: hook.close }) })
  const r = store.save(newRun(store, { sessionId: 's1', repo, goal: 'set a to 2' }))
  const out = await engine.execute(r.id, {})
  await Promise.allSettled(pending)
  return { out, store, id: r.id, engine }
}

test('engine: a run with cards opens the tab at the worktree and writes the card, and no chat, at READY', async () => {
  const f = fake()
  const { out, store, id } = await runWith((store) => orcaCards({ config: { orca: true }, run: f.run, store }))
  assert.equal(out.stage, 'ready')
  const wt = out.worktree.path
  assert.equal(f.tabs().length, 1)
  assert.ok(f.tabs()[0].includes(`path:${wt}`))
  const sets = f.cards()
  assert.ok(sets.length >= 2 && sets.every((a) => a[4] === `path:${wt}`))
  assert.deepEqual(sets.at(-1).slice(-4), ['--workspace-status', 'needs-you', '--unread', '--json'])
  assert.equal(f.chats().length, 0)
  assert.equal(store.get(id).orca.card.status, 'needs-you --unread')
  assert.ok(sets.some((a) => /^Implementing · step 1 of/.test(a[8])), sets.map((a) => a[8]).join('\n')) // a step started: the card follows
})

test('engine: a rejecting orca dep leaves the run in the same stage as without it', async () => {
  const without = await runWith(() => null)
  const rejecting = await runWith(() => async () => { throw new Error('orca exploded') })
  const throwing = await runWith(() => () => { throw new Error('orca exploded') })
  for (const w of [rejecting, throwing]) {
    assert.equal(w.out.stage, without.out.stage)
    assert.equal(w.out.outcome, without.out.outcome)
    assert.deepEqual(w.out.steps.map((s) => s.key), without.out.steps.map((s) => s.key))
  }
  assert.equal(without.out.stage, 'ready')
})

test('engine: a CLI that fails leaves the run at READY with one note', async () => {
  const f = fake(() => ({ code: 127, stdout: '', stderr: 'ENOENT' }))
  const { out } = await runWith((store) => orcaCards({ config: { orca: true }, run: f.run, store }))
  assert.equal(out.stage, 'ready')
  assert.equal(out.notes.filter((n) => /Orca cards/.test(n.text)).length, 1)
})

// ---- P1+P2: MR and ticket links, lineage, task cards, clean, hidden-worktree warning, off per device

const GL_MR = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const link = (flag, value) => [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}`, flag, value, '--json']
const task = (id, extra = {}) => ({ id, title: `Do ${id}`, files: ['a.js'], depends: [], done: [], state: 'running', worktree: { path: `${WT}-${id.toLowerCase()}`, branch: `feat/x-${id.toLowerCase()}`, baseCommit: 'abc' }, ...extra })

test('links: MR linked once (gitlab, github)', async () => {
  const { f, hook, make, move, store } = setup()
  const r = make('implement')
  await hook(store.get(r.id), 'plan')
  assert.deepEqual(f.sets('--gitlab-mr').concat(f.sets('--pr')), []) // no MR yet: no call
  store.update(r.id, (x) => { x.mr = { url: GL_MR, forge: 'gitlab' } })
  await hook(store.get(r.id)) // the next hook picks it up
  assert.deepEqual(f.sets('--gitlab-mr'), [link('--gitlab-mr', GL_MR)])
  assert.equal(store.get(r.id).orca.mr, GL_MR)
  move(r.id, 'checks')
  await hook(store.get(r.id), 'implement')
  await hook(store.get(r.id))
  assert.equal(f.sets('--gitlab-mr').length, 1) // the same URL: no second call

  const gh = setup()
  const g = gh.make('implement', { mr: { url: 'https://github.com/o/r/pull/12', forge: 'github' } })
  await gh.hook(gh.store.get(g.id))
  assert.deepEqual(gh.f.sets('--pr'), [link('--pr', '12')])
  assert.equal(gh.f.sets('--gitlab-mr').length, 0)
  const ad = setup()
  const a = ad.make('implement', { mr: { url: 'https://github.com/o/r/pull/12', forge: 'github', adopted: { iid: 99 } } })
  await ad.hook(ad.store.get(a.id))
  assert.deepEqual(ad.f.sets('--pr'), [link('--pr', '99')]) // the adopted iid wins
})

test('links: ticket linked once per kind', async () => {
  const GH = { kind: 'github', ref: '#5', url: 'https://github.com/o/r/issues/5', number: 5 }
  const cases = [
    [{ kind: 'gitlab', ref: '#4', url: 'https://gitlab.example.com/g/p/-/issues/4', number: 4 }, (f, t) => assert.deepEqual(f.sets('--gitlab-issue'), [link('--gitlab-issue', t.url)])],
    [GH, (f) => assert.deepEqual(f.sets('--issue'), [link('--issue', '5')])],
    ...[['plane', 'https://plane.example.com/w/projects/p/issues/i'], ['trello', 'https://trello.com/c/aBcD1234'], ['jira', 'https://acme.atlassian.net/browse/PROJ-12']].map(([kind, url]) => [
      { kind, ref: url, url },
      (f) => assert.deepEqual(f.of('reference add'), [[orcaCli(), 'reference', 'add', url, '--worktree', `path:${WT}`, '--json']]),
    ]),
  ]
  for (const [ticket, check] of cases) {
    const { f, hook, make, store } = setup()
    const r = make('implement', { ticket })
    await hook(store.get(r.id), 'plan')
    await hook(store.get(r.id))
    check(f, ticket)
    assert.equal(store.get(r.id).orca.ticket, ticket.url, ticket.kind)
    assert.equal(f.sets('--issue').length + f.sets('--gitlab-issue').length + f.of('reference add').length, 1, ticket.kind) // once
  }
  // no ticket, or a ticket without a kind and url (a bare #7): no call
  const none = setup()
  const n = none.make('implement', { ticket: { ref: '#7', number: 7 } })
  await none.hook(none.store.get(n.id))
  assert.equal(none.f.sets('--issue').length + none.f.of('reference add').length, 0)
  assert.equal(none.store.get(n.id).orca.ticket, undefined)
})

test('lineage: run and task parents once; task card follows state', async () => {
  const { f, hook, make, store } = setup()
  const r = make('implement', { tasks: [task('T1'), task('T2', { state: 'merged' }), task('T3', { state: 'pending', worktree: { path: `${WT}-t3`, removed: true } }), task('T4', { state: 'pending', worktree: undefined })] })
  await hook(store.get(r.id), 'plan')
  await hook(store.get(r.id))
  const parents = f.sets('--parent-worktree')
  assert.deepEqual(parents, [
    [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}`, '--parent-worktree', 'path:/repos/app', '--json'],
    [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}-t1`, '--parent-worktree', `path:${WT}`, '--json'],
    [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}-t2`, '--parent-worktree', `path:${WT}`, '--json'],
  ]) // a removed task worktree and a task without one get nothing
  const cards = f.cards().filter((a) => a[4] !== `path:${WT}`)
  assert.deepEqual(cards.map((a) => a.slice(4, -1)), [
    [`path:${WT}-t1`, '--display-name', 'T1 Do T1', '--comment', 'running', '--workspace-status', 'in-progress'],
    [`path:${WT}-t2`, '--display-name', 'T2 Do T2', '--comment', 'merged', '--workspace-status', 'completed'],
  ])
  assert.equal(store.get(r.id).orca.parent, '/repos/app')
  assert.deepEqual(store.get(r.id).orca.tasks.T1, { parent: WT, card: { name: 'T1 Do T1', comment: 'running', status: 'in-progress' } })

  const before = f.calls.length
  await hook(store.get(r.id)) // nothing changed: no call
  assert.equal(f.calls.length, before)

  store.update(r.id, (x) => { x.tasks[0].state = 'blocked'; x.tasks[0].blocked = { reason: 'merge_conflict', detail: 'a.js' }; x.tasks[0].title = 'x'.repeat(80) })
  await hook(store.get(r.id))
  const last = f.cards().at(-1)
  assert.deepEqual(last.slice(4, -1), [`path:${WT}-t1`, '--display-name', `T1 ${'x'.repeat(80)}`.slice(0, 60), '--comment', 'blocked: merge_conflict', '--workspace-status', 'needs-you'])
  assert.equal(f.sets('--parent-worktree').length, 3) // the parents were not set again
})

/** A run with an MR, a ticket and a task, and a CLI that answers `answer` until `heal()`. */
function failing(answer) {
  let healthy = false
  const t = setup({ orca: true }, (argv) => (healthy ? undefined : answer(argv)))
  const r = t.make('ready', { mr: { url: GL_MR, forge: 'gitlab' }, ticket: { kind: 'trello', ref: 'x', url: 'https://trello.com/c/aBcD1234' }, tasks: [task('T1')] })
  return { ...t, r, heal: () => { healthy = true } }
}

for (const [name, { answer, note }] of Object.entries(FAILS)) {
  test(`AC4: ${name}, run with MR, ticket and tasks: run unchanged, one note, no link stored, the next hook retries`, async () => {
    const { f, hook, store, r, heal } = failing(answer)
    const before = store.get(r.id)
    await hook(before, 'review')
    const after = store.get(r.id)
    assert.equal(after.stage, 'ready')
    assert.equal(after.stageAt, before.stageAt)
    assert.equal(after.outcome, before.outcome)
    assert.equal(after.notes.length, 1)
    assert.match(after.notes[0].text, note)
    for (const k of ['mr', 'ticket', 'parent', 'tasks']) assert.equal(after.orca[k], undefined, k)
    heal()
    await hook(store.get(r.id))
    const now = store.get(r.id).orca
    assert.equal(now.mr, GL_MR)
    assert.equal(now.ticket, 'https://trello.com/c/aBcD1234')
    assert.equal(now.parent, '/repos/app')
    assert.equal(now.tasks.T1.parent, WT)
    assert.equal(store.get(r.id).notes.length, 1)
    assert.equal(f.sets('--gitlab-mr').length > 1, true) // tried again, then stored
  })
}

test('AC4: a link that Orca refuses never stops the card, the tab or the other links', async () => {
  const refuse = (argv) => (['--gitlab-mr', '--parent-worktree'].some((flag) => argv.includes(flag)) ? refused('invalid_argument', 'unknown flag') : undefined)
  const { f, hook, store, r } = failing(refuse)
  await hook(store.get(r.id), 'review')
  const o = store.get(r.id).orca
  assert.equal(f.tabs().length, 1)
  assert.equal(f.chats().length, 0)
  assert.equal(o.card.status, 'needs-you --unread')
  assert.equal(o.ticket, 'https://trello.com/c/aBcD1234') // the ticket link still went
  assert.equal(o.mr, undefined)
  assert.equal(o.tasks.T1.card.status, 'in-progress') // the task card still went
  assert.equal(store.get(r.id).notes.length, 1)
})

test('clean: closes tabs then completes card', async () => {
  const { f, hook, make, store } = setup()
  const r = make('done')
  await hook(store.get(r.id), 'review')
  const before = f.calls.length
  const pending = hook(store.get(r.id), 'review') // a job still queued: the close waits for it
  await hook.close(store.get(r.id))
  await pending
  const calls = f.calls.slice(before).map((c) => c.argv)
  assert.deepEqual(calls.slice(-2), [
    [orcaCli(), 'terminal', 'close', '--worktree', `path:${WT}`, '--all', '--json'],
    [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}`, '--workspace-status', 'completed', '--read', '--json'],
  ])
  assert.equal(calls.filter((a) => a[2] === 'close').length, 1)
  assert.equal(store.get(r.id).notes.length, 0)
  // a run without a worktree path gets nothing
  const none = setup()
  await none.hook.close(none.store.get(none.make('done', { worktree: null }).id))
  assert.deepEqual(none.f.calls, [])
})

test('clean: a close that gets no answer is one note and skips the card call; it never rejects', async () => {
  for (const [name, { answer, note }] of Object.entries(FAILS)) {
    const { f, hook, make, store } = setup({ orca: true }, answer)
    const r = make('done')
    await hook.close(store.get(r.id))
    assert.deepEqual(f.verbs().filter((v) => v !== 'repo show'), ['terminal close'], name) // a hidden worktree also reads the repo setting
    assert.equal(store.get(r.id).notes.length, 1, name)
    assert.match(store.get(r.id).notes[0].text, note, name)
  }
})

const taskOf = (id, extra = {}) => ({ id, title: `Do ${id}`, state: 'merged', worktree: { path: `${WT}-${id.toLowerCase()}`, branch: `feat/x-${id.toLowerCase()}`, baseCommit: 'abc' }, ...extra })

test('closeTasks: each task worktree gets its tabs closed and its card completed; the main card and tabs are not touched; a removed task is skipped', async () => {
  const { f, hook, make, store } = setup()
  const r = make('done', { tasks: [taskOf('T1'), taskOf('T2'), taskOf('T3', { worktree: { path: `${WT}-t3`, branch: 'b', baseCommit: 'a', removed: true } }), { id: 'T4', title: 'no worktree', state: 'merged' }] })
  await hook.closeTasks(store.get(r.id))
  assert.deepEqual(f.calls.map((c) => c.argv), [
    [orcaCli(), 'terminal', 'close', '--worktree', `path:${WT}-t1`, '--all', '--json'],
    [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}-t1`, '--workspace-status', 'completed', '--read', '--json'],
    [orcaCli(), 'terminal', 'close', '--worktree', `path:${WT}-t2`, '--all', '--json'],
    [orcaCli(), 'worktree', 'set', '--worktree', `path:${WT}-t2`, '--workspace-status', 'completed', '--read', '--json'],
  ])
  assert.ok(!f.calls.some((c) => c.argv.includes(`path:${WT}`)), 'nothing for the main worktree')
  assert.equal(store.get(r.id).notes.length, 0)
  // a run with no tasks, and a run with no worktree path, get no call at all
  const none = setup()
  await none.hook.closeTasks(none.store.get(none.make('done').id))
  await none.hook.closeTasks(none.store.get(none.make('done', { worktree: null, tasks: [taskOf('T1')] }).id))
  assert.deepEqual(none.f.calls, [])
})

test('closeTasks: a close that gets no answer is one note for the run and skips that card call; it never rejects', async () => {
  for (const [name, { answer, note }] of Object.entries(FAILS)) {
    const { f, hook, make, store } = setup({ orca: true }, answer)
    const r = make('done', { tasks: [taskOf('T1'), taskOf('T2')] })
    await hook.closeTasks(store.get(r.id))
    assert.deepEqual(f.verbs().filter((v) => v !== 'repo show'), ['terminal close', 'terminal close'], name) // no card call after a failed close
    assert.equal(store.get(r.id).notes.length, 1, name)
    assert.match(store.get(r.id).notes[0].text, note, name)
  }
})

test('visibility: hide warns; show, inherit, fail and off are silent; never repo set', async () => {
  const shows = (v) => fake((argv) => (argv[2] === 'show' ? ok({ repo: { externalWorktreeVisibility: v } }) : undefined))
  const f = shows('hide')
  const w = await orcaHiddenWarning({ config: { orca: true }, run: f.run, repo: '/repos/app' })
  assert.equal(typeof w, 'string')
  assert.ok(!w.includes('\n'), 'one line')
  assert.match(w, /in Orca, show external worktrees for app/)
  assert.ok(w.includes('orca repo set --repo path:/repos/app --external-worktree-visibility show'), w)
  assert.deepEqual(f.calls.map((c) => c.argv), [[orcaCli(), 'repo', 'show', '--repo', 'path:/repos/app', '--json']])
  assert.equal(f.calls[0].opts.timeoutMs, 10_000)

  for (const v of ['show', 'inherit', undefined]) {
    const g = shows(v)
    assert.equal(await orcaHiddenWarning({ config: { orca: true }, run: g.run, repo: '/repos/app' }), null, String(v))
    assert.equal(g.of('repo set').length, 0)
  }
  for (const [name, { answer, hides }] of Object.entries(FAILS)) {
    if (hides) continue // its `repo show` answers hide: the case above
    const g = fake(answer)
    assert.equal(await orcaHiddenWarning({ config: { orca: true }, run: g.run, repo: '/repos/app' }), null, name)
    assert.deepEqual(g.verbs(), ['repo show'], name)
  }
  for (const config of [{}, { orca: false }, { orca: 'true' }, undefined]) {
    const g = shows('hide')
    assert.equal(await orcaHiddenWarning({ config, run: g.run, repo: '/repos/app' }), null)
    assert.deepEqual(g.calls, [], 'config off: zero calls')
  }
})

async function engineRun(orca, { run: runner = run } = {}) {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-orca-home-'))
  const store = new Store()
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog), orca: orca(store) })
  const r = store.save(newRun(store, { sessionId: 's1', repo, goal: 'set a to 2' }))
  const out = await engine.execute(r.id, {})
  return { engine, store, id: r.id, out }
}

test('engine: clean closes the tabs before the worktree goes, and the card is completed', async () => {
  const f = fake()
  let wtThere
  const { engine, store, id, out } = await engineRun((s) => orcaCards({ config: { orca: true }, run: (argv, opts) => { if (argv[1] === 'terminal' && argv[2] === 'close') wtThere = existsSync(out?.worktree?.path ?? store.get(id)?.worktree?.path); return f.run(argv, opts) }, store: s }))
  await new Promise((res) => setTimeout(res, 50)) // the run's own hooks settle
  store.update(id, (x) => { x.stage = 'done' })
  assert.equal(await engine.removeWorktree(id), true)
  assert.equal(wtThere, true, 'the worktree still existed when the tabs were closed')
  assert.ok(!existsSync(out.worktree.path))
  assert.deepEqual(f.verbs().slice(-2), ['terminal close', 'worktree set'])
  assert.deepEqual(f.cards().at(-1).slice(-3), ['completed', '--read', '--json'])
})

test('engine: removeWorktree removes even when close fails', async () => {
  const rejecting = Object.assign(async () => {}, { close: async () => { throw new Error('orca exploded') } })
  const a = await engineRun(() => rejecting)
  assert.equal(await a.engine.removeWorktree(a.id), true)
  assert.ok(!existsSync(a.out.worktree.path))
  // Orca down: removed, and the run has one note
  const f = fake(() => ({ code: 127, stdout: '', stderr: 'ENOENT' }))
  const b = await engineRun((store) => orcaCards({ config: { orca: true }, run: f.run, store }))
  await new Promise((res) => setTimeout(res, 50))
  assert.equal(await b.engine.removeWorktree(b.id), true)
  assert.ok(!existsSync(b.out.worktree.path))
  assert.equal(b.store.get(b.id).notes.filter((n) => /Orca cards/.test(n.text)).length, 1)
})

test('off: zero orca calls on every new path', async () => {
  const seen = []
  const spy = (argv, opts) => { if (argv[0] === orcaCli()) seen.push(argv); return run(argv, opts) }
  for (const config of [undefined, {}, { orca: false }]) {
    assert.equal(orcaCards({ config, run: spy, store: new Store() }), null)
    assert.equal(await orcaHiddenWarning({ config, run: spy, repo: '/repos/app' }), null)
  }
  // a whole run on an engine with no hook (what makeHost builds with orca off), then clean, with a spy runner
  const t = await engineRun(() => orcaCards({ config: {}, run: spy, store: new Store() }), { run: spy })
  assert.equal(t.out.stage, 'ready')
  t.store.update(t.id, (x) => { x.stage = 'done' })
  assert.equal(await t.engine.removeWorktree(t.id), true)
  assert.deepEqual(seen, [])
})

test('engine: a new task worktree nests under the run and gets its card; a later hook rewrites the card with the new state', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-orca-home-'))
  const store = new Store()
  const pending = []
  const f = fake()
  const hook = orcaCards({ config: { orca: true }, run: f.run, store })
  const engine = new Engine({ run, store, subagents, roles: () => resolveRoles(catalog), orca: (r, prev) => { const p = hook(r, prev); pending.push(p); return p } })
  const spec = '# Two\n## Goal\ng\n## Acceptance criteria\n- [ ] AC1: x\n## Tasks\n### T1: Add b\n- Files: src/b.js\n- Done when: b\n'
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'two' }), spec: { title: 'Two', text: spec, sha256: 'x' }, tasks: tasksOf(spec) })
  const wt = await engine.worktree(r.id)
  const tw = await engine.taskWorktree(r.id, 'T1', wt.baseCommit)
  await Promise.all(pending)
  assert.deepEqual(f.sets('--parent-worktree').map((a) => a.slice(4, 7)), [[`path:${wt.path}`, '--parent-worktree', `path:${repo}`], [`path:${tw.path}`, '--parent-worktree', `path:${wt.path}`]])
  assert.deepEqual(f.cards().filter((a) => a[4] === `path:${tw.path}`).map((a) => a.slice(5, -1)), [['--display-name', 'T1 Add b', '--comment', 'pending', '--workspace-status', 'in-progress']])
  engine.updateUnit(r.id, 'T1', (u) => { u.state = 'merged' })
  engine.worktreeReady(r.id)
  await Promise.all(pending)
  assert.equal(f.cards().filter((a) => a[4] === `path:${tw.path}`).at(-1).at(-2), 'completed')
})

/** Run `fn` with the cwd and ORCA_WORKTREE_ID set (`undefined`: unset, `null` cwd: unchanged); both are restored. */
async function whereabouts({ cwd = null, id }, fn) {
  const oldCwd = process.cwd()
  const oldId = process.env.ORCA_WORKTREE_ID
  try {
    if (cwd) process.chdir(cwd)
    if (id === undefined) delete process.env.ORCA_WORKTREE_ID
    else process.env.ORCA_WORKTREE_ID = id
    await fn()
  } finally {
    process.chdir(oldCwd)
    if (oldId === undefined) delete process.env.ORCA_WORKTREE_ID
    else process.env.ORCA_WORKTREE_ID = oldId
  }
}

test("clean: inside the run's own worktree (cwd or ORCA_WORKTREE_ID) closes nothing, no note", async () => {
  mkdirSync(join(WT, 'sub'), { recursive: true })
  const cases = {
    'cwd is the worktree': { cwd: WT },
    'cwd is a folder inside it': { cwd: join(WT, 'sub') },
    'ORCA_WORKTREE_ID path is the worktree': { id: `0b8c1f0e-1111-4222-8333-444455556666::${WT}` },
  }
  for (const [name, where] of Object.entries(cases)) {
    await whereabouts({ id: undefined, ...where }, async () => {
      const { f, hook, make, store } = setup()
      const r = make('done')
      await hook.close(store.get(r.id))
      assert.deepEqual(f.calls, [], name)
      assert.equal(store.get(r.id).notes.length, 0, name)
    })
  }
  // both elsewhere: the close and the completed card go as before
  await whereabouts({ cwd: tmpdir(), id: '0b8c1f0e-1111-4222-8333-444455556666::/somewhere/else' }, async () => {
    const { f, hook, make, store } = setup()
    const r = make('done')
    await hook.close(store.get(r.id))
    assert.deepEqual(f.verbs(), ['terminal close', 'worktree set'])
    assert.deepEqual(f.cards().at(-1).slice(-3), ['completed', '--read', '--json'])
  })
  // a sibling that only shares the name prefix is not inside
  await whereabouts({ cwd: tmpdir(), id: `u::${WT}-t1` }, async () => {
    const { f, hook, make, store } = setup()
    await hook.close(store.get(make('done').id))
    assert.deepEqual(f.verbs(), ['terminal close', 'worktree set'])
  })
})

test('links: a removed or missing worktree gets no link, lineage or card call and no note', async () => {
  const extra = {
    mr: { url: 'https://github.com/o/r/pull/5', forge: 'github' },
    ticket: { ref: 'https://trello.com/c/aBcD1234', kind: 'trello', url: 'https://trello.com/c/aBcD1234' },
    tasks: [{ id: 'T1', title: 'Do T1', state: 'running', worktree: { path: `${WT}-t1`, branch: 'b', baseCommit: 'a' } }],
  }
  const gone = {
    'worktree.removed': { worktree: { path: WT, branch: 'feat/x', baseCommit: 'abc', removed: true } },
    'path missing on disk': { worktree: { path: join(WT, 'never-made'), branch: 'feat/x', baseCommit: 'abc' } },
  }
  for (const [name, w] of Object.entries(gone)) {
    const { f, hook, make, store } = setup()
    const r = make('done', { ...extra, ...w })
    await hook(store.get(r.id), 'ship')
    assert.deepEqual(f.calls, [], name)
    assert.equal(store.get(r.id).notes.length, 0, name)
    assert.equal(store.get(r.id).orca, undefined, name)
  }
  // the worktree goes while the job runs (ship's removal): the links are not sent
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-orca-wt-'))
  const { f, hook, make, store } = setup({ orca: true }, (argv) => { if (argv.includes('--workspace-status')) rmSync(dir, { recursive: true }) })
  const r = make('done', { ...extra, worktree: { path: dir, branch: 'feat/x', baseCommit: 'abc' } })
  await hook(store.get(r.id), 'ship')
  assert.equal(f.cards().length, 1)
  assert.deepEqual(f.sets('--parent-worktree'), [])
  assert.deepEqual(f.sets('--pr'), [])
  assert.deepEqual(f.of('reference add'), [])
  assert.equal(store.get(r.id).notes.length, 0)
  assert.equal(store.get(r.id).orca.parent, undefined)
})

test("engine: clean inside the run's own chat removes the worktree without closing tabs", async () => {
  const f = fake()
  const { engine, store, id, out } = await engineRun((s) => orcaCards({ config: { orca: true }, run: f.run, store: s }))
  await new Promise((res) => setTimeout(res, 50))
  store.update(id, (x) => { x.stage = 'done' })
  const before = f.calls.length
  await whereabouts({ id: `0b8c1f0e-1111-4222-8333-444455556666::${out.worktree.path}` }, async () => {
    assert.equal(await engine.removeWorktree(id), true)
  })
  assert.ok(!existsSync(out.worktree.path))
  assert.equal(f.of('terminal close').length, 0)
  assert.equal(f.calls.length, before, 'no Orca call at all')
  assert.equal(store.get(id).notes.filter((n) => /Orca cards/.test(n.text)).length, 0) // the engine's own "worktree removed" note is not Orca's
})

test('engine: a done hook that fires after the worktree was removed links nothing and notes nothing', async () => {
  const f = fake()
  let hook
  const { engine, store, id } = await engineRun((s) => (hook = orcaCards({ config: { orca: true }, run: f.run, store: s })))
  await new Promise((res) => setTimeout(res, 50))
  store.update(id, (x) => {
    x.stage = 'done'
    x.mr = { url: 'https://github.com/o/r/pull/5', forge: 'github' }
    x.ticket = { ref: '#5', kind: 'github', number: 5, url: 'https://github.com/o/r/issues/5' }
  })
  const old = structuredClone(store.get(id)) // the hook fires with the record it had before the removal
  assert.equal(await engine.removeWorktree(id), true)
  const before = f.calls.length
  await hook(old, 'ship')
  assert.equal(f.calls.slice(before).filter((c) => /^(worktree set|reference add)$/.test(c.argv.slice(1, 3).join(' '))).length, 0)
  assert.equal(f.calls.length, before)
  assert.equal(store.get(id).notes.filter((n) => /Orca cards/.test(n.text)).length, 0)
})

test('engine: a removal that fails after close sets the card back to needs-you with the failure', async () => {
  const f = fake()
  const { engine, store, id, out } = await engineRun((s) => orcaCards({ config: { orca: true }, run: f.run, store: s }))
  await new Promise((res) => setTimeout(res, 50))
  store.update(id, (x) => { x.stage = 'done' })
  writeFileSync(join(out.worktree.path, 'app.js'), 'export const a = 3\n') // uncommitted: git refuses without force
  await whereabouts({ id: undefined }, async () => {
    assert.equal(await engine.removeWorktree(id, { safe: true }), false)
  })
  assert.ok(existsSync(out.worktree.path))
  const verbs = f.verbs()
  assert.ok(verbs.lastIndexOf('worktree set') > verbs.lastIndexOf('terminal close'))
  const last = f.cards().at(-1)
  assert.deepEqual(last.slice(-4), ['--workspace-status', 'needs-you', '--unread', '--json'])
  assert.equal(f.arg(last, '--comment').startsWith('worktree kept: could not remove ('), true)
  assert.match(f.arg(last, '--comment'), /modified or untracked files/)
  assert.equal(store.get(id).orca.card.status, 'needs-you --unread')
  assert.equal(store.get(id).orca.card.comment, f.arg(last, '--comment'))
  assert.equal(store.get(id).notes.filter((n) => /Orca cards/.test(n.text)).length, 0)
  // Orca down: the run still gets its one note and the removal still reports false
  const g = fake(() => ({ code: 127, stdout: '', stderr: 'ENOENT' }))
  const b = await engineRun((s) => orcaCards({ config: { orca: true }, run: g.run, store: s }))
  await new Promise((res) => setTimeout(res, 50))
  b.store.update(b.id, (x) => { x.stage = 'done' })
  writeFileSync(join(b.out.worktree.path, 'app.js'), 'export const a = 3\n')
  assert.equal(await b.engine.removeWorktree(b.id, { safe: true }), false)
  assert.equal(b.store.get(b.id).notes.filter((n) => /Orca cards/.test(n.text)).length, 1)
})
