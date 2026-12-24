import test from 'node:test'
import assert from 'node:assert/strict'
import { adfText, orcaCli, readJira, readPlane, readTrello } from '../src/tracker-orca.js'

delete process.env.ORCA_CLI_COMMAND
delete process.env.ORCA_DEV_REPO_ROOT

// A runner that records argv and answers the orca calls of one read: tab create, wait, eval (the fixed API fetch or the
// page read) and tab close. `api` / `page` are the eval replies (a value is the page's answer; a function gets the argv);
// `create` / `wait` replace those two answers.
const PAGE = 'page-1'
const PAGE_EXPR = `JSON.stringify([document.title, (document.querySelector('main') || document.body).innerText.slice(0, 30000)])`
const ok = (result) => ({ code: 0, stdout: JSON.stringify({ id: 'x', ok: true, result }), stderr: '' })
const evalOk = (value) => ok({ result: JSON.stringify(value), origin: 'https://trello.com/' })
const evalFail = (message) => ({ code: 0, stdout: JSON.stringify({ ok: false, error: { code: 'browser_eval_error', message } }), stderr: '' })
const pageOk = (title, text = '') => evalOk([title, text])
const fake = ({ api, page, create = ok({ browserPageId: PAGE }), wait = { code: 0, stdout: '', stderr: '' } } = {}) => {
  const calls = []
  const answer = (r, argv) => (typeof r === 'function' ? r(argv) : r)
  const run = async (argv, opts) => {
    calls.push({ argv, opts })
    const [, a, b] = argv
    if (a === 'tab' && b === 'create') return answer(create, argv)
    if (a === 'wait') return answer(wait, argv)
    if (a === 'tab' && b === 'close') return { code: 0, stdout: '', stderr: '' }
    if (a === 'eval') return answer(argv.at(-1).startsWith('fetch(') ? api : page, argv) ?? evalFail('no answer')
    throw new Error(`unexpected orca call ${argv.join(' ')}`)
  }
  return { calls, run, steps: () => calls.map((c) => c.argv.slice(1, c.argv[1] === 'tab' ? 3 : 2).join(' ')) }
}

const CARD = {
  id: '5f1', name: 'Add dark mode', desc: 'Users want it.\n\n- toggle', url: 'https://trello.com/c/aBcD1234/12-add-dark-mode',
  labels: [{ id: 'l1', name: 'ui', color: 'green' }, { id: 'l2', name: '', color: 'red' }],
  actions: [
    { type: 'commentCard', date: '2026-11-02T10:00:00.000Z', memberCreator: { fullName: 'Bo', username: 'bo' }, data: { text: 'newest' } },
    { type: 'commentCard', date: '2026-11-01T10:00:00.000Z', memberCreator: { username: 'al' }, data: { text: 'oldest' } },
  ],
}

test('readTrello: the card page opens in a tab, one fixed fetch runs in it, the tab closes, card mapped', async () => {
  const f = fake({ api: evalOk(CARD) })
  const t = await readTrello({ shortLink: 'aBcD1234', ref: 'https://trello.com/c/aBcD1234' }, { run: f.run, cwd: '/repo' })
  assert.deepEqual(f.calls.map((c) => c.argv), [
    [orcaCli(), 'tab', 'create', '--url', 'https://trello.com/c/aBcD1234', '--json'],
    [orcaCli(), 'wait', '--page', PAGE, '--timeout', '15000'],
    [orcaCli(), 'eval', '--page', PAGE, '--json', '--expression',
      `fetch("https://trello.com/1/cards/aBcD1234?fields=name,desc,url,labels&actions=commentCard&actions_limit=20", { credentials: 'include' }).then((r) => r.ok ? r.json() : { __httpStatus: r.status })`],
    [orcaCli(), 'tab', 'close', '--page', PAGE],
  ])
  assert.ok(f.calls.every((c) => c.opts.cwd === '/repo'))
  assert.deepEqual(t, {
    kind: 'trello', ref: 'https://trello.com/c/aBcD1234', url: CARD.url, title: 'Add dark mode', body: 'Users want it.\n\n- toggle',
    labels: ['ui', 'red'],
    comments: [{ author: 'al', at: '2026-11-01T10:00:00.000Z', text: 'oldest' }, { author: 'Bo', at: '2026-11-02T10:00:00.000Z', text: 'newest' }],
    state: '',
  })
})

test('readTrello: a bad short link never reaches orca (nothing from the ticket text enters the expression)', async () => {
  const f = fake({ api: evalOk(CARD) })
  for (const shortLink of ['abc', 'aBcD123!', `aBcD12'); alert(1)//`, 'aBcD12345', undefined]) {
    const t = await readTrello({ shortLink }, { run: f.run })
    assert.match(t.error, /short link/)
  }
  assert.equal(f.calls.length, 0)
})

test('readTrello: failures are one line with a hint, never a throw, and the tab is closed', async () => {
  const read = (f) => readTrello({ shortLink: 'aBcD1234' }, { run: f.run })
  // an API status that is not 200 and a page that is no card: the API's message stands
  const f401 = fake({ api: evalOk({ __httpStatus: 401 }), page: pageOk('Log in to continue') })
  assert.match((await read(f401)).error, /^Trello: HTTP 401\. log in to Trello in the Orca browser/)
  assert.deepEqual(f401.steps(), ['tab create', 'wait', 'eval', 'eval', 'tab close'])
  assert.match((await read(fake({ api: evalOk({ __httpStatus: 404 }), page: pageOk('404') }))).error, /not found.*log in to Trello/)
  const cors = fake({ api: evalFail('TypeError: Failed to fetch\n    at <anonymous>:1:1'), page: pageOk('') })
  assert.equal((await read(cors)).error, 'Trello: TypeError: Failed to fetch. log in to Trello in the Orca browser (open trello.com there)')
  assert.equal((await read(fake({ api: evalOk({ __httpStatus: 500 }), page: pageOk('') }))).error, 'Trello: HTTP 500. Try again later.')
  const down = fake({ create: { code: 127, stdout: '', stderr: 'could not start orca: ENOENT' } })
  assert.equal((await read(down)).error, 'Trello: Orca is not installed on this device. Install Orca and log in there, or paste the ticket text into `ardhan run`.')
  assert.deepEqual(down.steps(), ['tab create'], 'no tab, nothing to close')
  const refusedRun = fake({ create: { code: 1, stdout: '', stderr: 'connect ECONNREFUSED' } }) // started, but no answer: the old hint stays
  assert.match((await read(refusedRun)).error, /Orca did not answer \(connect ECONNREFUSED\)\. Start Orca/)
  assert.equal((await read(fake({ create: evalFail('No active worktree') }))).error, 'Trello: No active worktree. Start Orca and try again.')
  const boom = await readTrello({ shortLink: 'aBcD1234' }, { run: async () => { throw new Error('spawn failed\n  at stack') } })
  assert.equal(boom.error, 'Trello: could not run orca: spawn failed. Start Orca.')
  assert.match((await read(fake({ api: ok({ result: 'not json' }), page: pageOk('') }))).error, /unreadable answer/)
  assert.match((await read(fake({ create: ok({ browserPageId: '--worktree' }) }))).error, /did not open a tab/, 'a page id that looks like a flag never reaches argv')
})

test('readTrello: a failing API falls back to the page text; the tab closes even when the read fails', async () => {
  const f = fake({ api: evalOk({ __httpStatus: 401 }), page: pageOk('Add dark mode on Board | Trello', 'Add dark mode\nUsers want it.') })
  const t = await readTrello({ shortLink: 'aBcD1234' }, { run: f.run })
  assert.deepEqual(t, {
    kind: 'trello', ref: 'https://trello.com/c/aBcD1234', url: 'https://trello.com/c/aBcD1234', title: 'Add dark mode on Board | Trello',
    body: 'Add dark mode\nUsers want it.', labels: [], comments: [], state: '',
  })
  assert.deepEqual(f.steps(), ['tab create', 'wait', 'eval', 'eval', 'tab close'])
  assert.equal(f.calls[3].argv.at(-1), PAGE_EXPR)
  const stuck = fake({ api: () => { throw new Error('boom') } })
  assert.match((await readTrello({ shortLink: 'aBcD1234' }, { run: stuck.run })).error, /could not run orca: boom/)
  assert.equal(stuck.steps().at(-1), 'tab close', 'closed after a failure')
  const late = fake({ wait: { code: 1, stdout: '', stderr: 'timeout' } })
  assert.match((await readTrello({ shortLink: 'aBcD1234' }, { run: late.run })).error, /Orca did not answer \(timeout\)/)
  assert.deepEqual(late.steps(), ['tab create', 'wait', 'tab close'])
})

const p = (...content) => ({ type: 'paragraph', content })
const txt = (text) => ({ type: 'text', text })
const ISSUE = {
  key: 'PROJ-12',
  fields: {
    summary: 'Export fails',
    labels: ['backend', 'bug'],
    status: { name: 'To Do' },
    description: { type: 'doc', version: 1, content: [
      p(txt('Export '), { type: 'text', text: 'breaks', marks: [{ type: 'strong' }] }, { type: 'hardBreak' }, txt('on big files')),
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(txt('one'))] }, { type: 'listItem', content: [p(txt('two'))] }] },
    ] },
    comment: { comments: Array.from({ length: 25 }, (_, n) => ({
      author: { displayName: `U${n}` }, created: `2026-11-01T10:${String(n).padStart(2, '0')}:00.000+0700`,
      body: { type: 'doc', version: 1, content: [p({ type: 'mention', attrs: { id: '1', text: '@ann' } }, txt(` see #${n}`))] },
    })) },
  },
}

test('readJira: one fixed orca eval, ADF flattened, last 20 comments', async () => {
  const f = fake({ api: evalOk(ISSUE) })
  const t = await readJira({ site: 'acme', key: 'PROJ-12' }, { run: f.run })
  assert.deepEqual(f.calls[0].argv, [orcaCli(), 'tab', 'create', '--url', 'https://acme.atlassian.net/browse/PROJ-12', '--json'])
  assert.deepEqual(f.calls[2].argv, [orcaCli(), 'eval', '--page', PAGE, '--json', '--expression',
    `fetch("https://acme.atlassian.net/rest/api/3/issue/PROJ-12?fields=summary,description,labels,status,comment", { credentials: 'include' }).then((r) => r.ok ? r.json() : { __httpStatus: r.status })`])
  assert.equal(f.steps().at(-1), 'tab close')
  assert.equal(t.kind, 'jira')
  assert.equal(t.ref, 'https://acme.atlassian.net/browse/PROJ-12')
  assert.equal(t.url, 'https://acme.atlassian.net/browse/PROJ-12')
  assert.equal(t.title, 'Export fails')
  assert.equal(t.state, 'To Do')
  assert.deepEqual(t.labels, ['backend', 'bug'])
  assert.equal(t.body, 'Export breaks\non big files\n- one\n- two')
  assert.equal(t.comments.length, 20)
  assert.deepEqual(t.comments[0], { author: 'U5', at: '2026-11-01T10:05:00.000+0700', text: '@ann see #5' })
  assert.equal(t.comments.at(-1).author, 'U24')
})

test('readJira: null description, bad site or key never reach orca, errors carry a hint', async () => {
  const f = fake({ api: evalOk({ key: 'PROJ-1', fields: { summary: 'S', description: null } }) })
  const t = await readJira({ site: 'acme', key: 'PROJ-1', ref: 'PROJ-1' }, { run: f.run })
  assert.deepEqual([t.body, t.labels, t.comments, t.ref], ['', [], [], 'PROJ-1'])
  const g = fake({ api: evalOk({}) })
  for (const bad of [{ site: 'a.evil.com', key: 'PROJ-1' }, { site: 'acme', key: 'proj-1' }, { site: 'acme', key: 'PROJ-1/../x' }, { site: 'ac me', key: 'PROJ-1' }]) {
    assert.match((await readJira(bad, { run: g.run })).error, /bad site or issue key/)
  }
  assert.equal(g.calls.length, 0)
  const login = await readJira({ site: 'acme', key: 'PROJ-1' }, { run: fake({ api: evalOk({ __httpStatus: 403 }), page: pageOk('Log in with Atlassian account') }).run })
  assert.match(login.error, /^Jira: HTTP 403\. log in to Jira in the Orca browser \(open acme\.atlassian\.net there\)/)
  const srv = await readJira({ site: 'acme', key: 'PROJ-1' }, { run: fake({ api: evalOk({ __httpStatus: 500 }), page: pageOk('') }).run })
  assert.equal(srv.error, 'Jira: HTTP 500. Try again later.')
})

test('readJira: a failing API falls back to the issue page text', async () => {
  const f = fake({ api: evalOk({ __httpStatus: 403 }), page: pageOk('[PROJ-12] Export fails - Jira', 'Export fails\nbreaks on big files') })
  const t = await readJira({ site: 'acme', key: 'PROJ-12', ref: 'PROJ-12' }, { run: f.run })
  assert.deepEqual(t, {
    kind: 'jira', ref: 'PROJ-12', url: 'https://acme.atlassian.net/browse/PROJ-12', title: '[PROJ-12] Export fails - Jira',
    body: 'Export fails\nbreaks on big files', labels: [], comments: [], state: '',
  })
  assert.equal(f.steps().at(-1), 'tab close')
})

test('fallback: a ticket whose title says "login" is read; a real login page is still an error', async () => {
  const api = evalOk({ __httpStatus: 401 })
  const trello = await readTrello({ shortLink: 'aBcD1234' }, { run: fake({ api, page: pageOk('Fix login flow | Trello', 'Users cannot sign in.') }).run })
  assert.deepEqual([trello.title, trello.body], ['Fix login flow | Trello', 'Users cannot sign in.'])
  const jira = await readJira({ site: 'acme', key: 'PROJ-12' }, { run: fake({ api, page: pageOk('[PROJ-12] Sign in page crashes - Jira', 'Crash') }).run })
  assert.deepEqual([jira.title, jira.body], ['[PROJ-12] Sign in page crashes - Jira', 'Crash'])
  for (const title of ['Log in to continue - Log in with Atlassian account', 'Log in | Trello', 'Sign in']) {
    assert.match((await readTrello({ shortLink: 'aBcD1234' }, { run: fake({ api, page: pageOk(title) }).run })).error, /^Trello: HTTP 401/, title)
  }
})

// ---------------------------------------------------------------- Plane

const PLANE_URL = 'https://plane.example.com/acme/projects/11111111-2222-4333-8444-555555555555/issues/66666666-7777-4888-9999-aaaaaaaaaaaa'

test('readPlane: opens the page in a tab, reads title and main text with one fixed expression, closes the tab', async () => {
  const f = fake({ page: pageOk('PROJ-75 Fix the login flow', 'Description\nUsers cannot log in.') })
  const t = await readPlane({ url: PLANE_URL, ref: PLANE_URL }, { run: f.run })
  assert.deepEqual(f.calls.map((c) => c.argv), [
    [orcaCli(), 'tab', 'create', '--url', PLANE_URL, '--json'],
    [orcaCli(), 'wait', '--page', PAGE, '--timeout', '15000'],
    [orcaCli(), 'eval', '--page', PAGE, '--json', '--expression', PAGE_EXPR],
    [orcaCli(), 'tab', 'close', '--page', PAGE],
  ])
  assert.deepEqual(t, {
    kind: 'plane', ref: PLANE_URL, url: PLANE_URL, number: null, key: 'PROJ-75', title: 'Fix the login flow',
    body: 'Description\nUsers cannot log in.', labels: [], comments: [], state: null,
  })
  assert.ok(!PAGE_EXPR.includes('acme'), 'no ticket data inside the expression')
})

test('readPlane: the key may be bracketed; text is cut to 30000 characters', async () => {
  const f = fake({ page: pageOk('[ABC-12] - Add export', 'x'.repeat(40_000)) })
  const t = await readPlane({ url: PLANE_URL }, { run: f.run })
  assert.deepEqual([t.key, t.title, t.body.length, t.ref], ['ABC-12', 'Add export', 30_000, PLANE_URL])
})

test('readPlane: a 404 or login page is an error with the log-in hint, and the tab still closes', async () => {
  for (const title of ['404', 'Plane | Login', '']) {
    const f = fake({ page: pageOk(title, 'Sign in to Plane') })
    const t = await readPlane({ url: PLANE_URL }, { run: f.run })
    assert.match(t.error, /^Plane: .*open Plane in the Orca browser and log in$/, title)
    assert.equal(f.steps().at(-1), 'tab close')
  }
  const dead = fake({ page: () => { throw new Error('boom') } })
  assert.match((await readPlane({ url: PLANE_URL }, { run: dead.run })).error, /^Plane: could not run orca: boom/)
  assert.equal(dead.steps().at(-1), 'tab close')
  assert.match((await readPlane({ url: PLANE_URL }, { run: fake({ page: evalOk('just a string') }).run })).error, /unreadable answer/)
})

test('adfText: plain strings pass through, empty input gives an empty string', () => {
  assert.equal(adfText('plain'), 'plain')
  assert.equal(adfText(null), '')
  assert.equal(adfText({ type: 'doc', content: [] }), '')
})

test('orcaCli follows Orca\'s documented order: ORCA_CLI_COMMAND, orca-dev, orca-ide on Linux, orca', () => {
  assert.equal(orcaCli({ ORCA_CLI_COMMAND: 'my-orca', ORCA_DEV_REPO_ROOT: '/x' }, 'linux'), 'my-orca')
  assert.equal(orcaCli({ ORCA_DEV_REPO_ROOT: '/x' }, 'linux'), 'orca-dev')
  assert.equal(orcaCli({}, 'linux'), 'orca-ide', 'bare orca is the screen reader on Linux')
  assert.equal(orcaCli({}, 'darwin'), 'orca')
  assert.equal(orcaCli({}, 'win32'), 'orca')
})

test('a read with no Orca variables set runs the resolved executable, never bare orca on Linux', async () => {
  const f = fake({ api: evalOk(CARD) })
  await readTrello({ shortLink: 'aBcD1234' }, { run: f.run })
  assert.equal(f.calls[0].argv[0], process.platform === 'linux' ? 'orca-ide' : 'orca')
  process.env.ORCA_CLI_COMMAND = 'orca-custom'
  try {
    const g = fake({ api: evalOk(CARD) })
    await readTrello({ shortLink: 'aBcD1234' }, { run: g.run })
    assert.ok(g.calls.every((c) => c.argv[0] === 'orca-custom'))
  } finally { delete process.env.ORCA_CLI_COMMAND }
})

test('a read on a device where the Orca CLI cannot start (code 127) says Orca is not installed, for Trello, Jira and Plane', async () => {
  const hint = (name) => `${name}: Orca is not installed on this device. Install Orca and log in there, or paste the ticket text into \`ardhan run\`.`
  const gone = () => fake({ create: { code: 127, stdout: '', stderr: 'spawn orca-ide ENOENT' } })
  assert.equal((await readTrello({ shortLink: 'aBcD1234' }, { run: gone().run })).error, hint('Trello'))
  assert.equal((await readJira({ site: 'acme', key: 'PROJ-12' }, { run: gone().run })).error, hint('Jira'))
  assert.equal((await readPlane({ url: PLANE_URL }, { run: gone().run })).error, hint('Plane'))
})
