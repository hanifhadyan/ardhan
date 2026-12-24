import test from 'node:test'
import assert from 'node:assert/strict'
import { assignTicket, commentTicket, moveTicket, parseRef, readTicket } from '../src/tracker.js'

// a runner that records argv and answers by the endpoint text (a string or an object is a JSON reply)
const fake = (replies = {}) => {
  const calls = []
  const run = async (argv, opts) => {
    calls.push({ argv, opts })
    const hit = Object.entries(replies).find(([k]) => argv.some((a) => a.includes(k)))?.[1] ?? { code: 0, stdout: '{}', stderr: '' }
    const r = typeof hit === 'function' ? hit(argv) : hit
    return r.code === undefined ? { code: 0, stdout: JSON.stringify(r), stderr: '' } : r
  }
  return { run, calls }
}

const GL_REMOTE = 'git@gitlab.example.com:team/sub/app.git'
const GH_REMOTE = 'https://github.com/me/app.git'

// ---------------------------------------------------------------- parseRef

test('parseRef: a number goes to the project tracker, project from config or origin', () => {
  assert.deepEqual(parseRef('#12', { remote: GL_REMOTE, tracker: { kind: 'gitlab' } }), {
    kind: 'gitlab', ref: '#12', url: 'https://gitlab.example.com/team/sub/app/-/issues/12', host: 'gitlab.example.com', project: 'team/sub/app', number: 12,
  })
  assert.equal(parseRef('12', { remote: GH_REMOTE, tracker: { kind: 'github' } }).url, 'https://github.com/me/app/issues/12')
  assert.equal(parseRef('#3', { remote: GH_REMOTE }).kind, 'github', 'no tracker setting: the origin host decides')
  const cfg = parseRef('#3', { remote: GL_REMOTE, tracker: { kind: 'gitlab', project: 'other/thing' } })
  assert.equal(cfg.project, 'other/thing')
  assert.equal(cfg.host, 'gitlab.example.com')
  assert.equal(parseRef('#3', { tracker: { kind: 'gitlab', project: 'a/b' } }).host, 'gitlab.com', 'no origin: gitlab.com')
})

test('parseRef: explicit tracker kind trusts an origin host without "gitlab" in its name', () => {
  const remote = 'git@git.corp.io:team/app.git'
  const bare = parseRef('#12', { remote, tracker: { kind: 'gitlab' } })
  assert.equal(bare.host, 'git.corp.io')
  assert.equal(bare.project, 'team/app')
  assert.equal(bare.url, 'https://git.corp.io/team/app/-/issues/12')
  const cfg = parseRef('#12', { remote, tracker: { kind: 'gitlab', project: 'other/thing' } })
  assert.equal(cfg.host, 'git.corp.io', 'tracker.project does not move the call to gitlab.com')
  assert.equal(cfg.project, 'other/thing')
})

test('parseRef: a number with no tracker or project is an error naming the forms', () => {
  assert.match(parseRef('#12', { remote: 'https://bitbucket.org/me/app' }).error, /Accepted: .*Trello/)
  assert.match(parseRef('#12', { tracker: { kind: 'gitlab' } }).error, /no project/)
  assert.match(parseRef('#12', { remote: GL_REMOTE, tracker: { kind: 'gitlab', project: 'bad path' } }).error, /no project/)
})

test('parseRef: issue and card urls', () => {
  assert.deepEqual(parseRef('https://gitlab.com/team/app/-/issues/7'), {
    kind: 'gitlab', ref: '#7', url: 'https://gitlab.com/team/app/-/issues/7', host: 'gitlab.com', project: 'team/app', number: 7,
  })
  assert.equal(parseRef('https://gitlab.example.com/a/b/c/-/issues/7/?x=1#note_2').project, 'a/b/c')
  assert.equal(parseRef('https://git.corp.io/a/b/-/issues/7', { remote: 'git@git.corp.io:a/b.git' }).kind, 'gitlab', 'a host that is the origin counts')
  const corp = parseRef('https://code.company.test/a/b/-/issues/7')
  assert.deepEqual([corp.kind, corp.host, corp.project, corp.number], ['gitlab', 'code.company.test', 'a/b', 7], 'any host: the url shape is what makes it GitLab')
  assert.ok(parseRef('https://code.company.test/a/b/issues/7').error, 'but only the GitLab issue shape')
  assert.deepEqual(parseRef('https://github.com/me/app/issues/9'), {
    kind: 'github', ref: '#9', url: 'https://github.com/me/app/issues/9', host: 'github.com', project: 'me/app', number: 9,
  })
  assert.deepEqual(parseRef('https://trello.com/c/AbC12345/12-some-card'), { kind: 'trello', ref: 'AbC12345', url: 'https://trello.com/c/AbC12345', shortLink: 'AbC12345' })
  assert.deepEqual(parseRef('https://acme.atlassian.net/browse/PROJ-42'), { kind: 'jira', ref: 'PROJ-42', url: 'https://acme.atlassian.net/browse/PROJ-42', site: 'acme', key: 'PROJ-42' })
})

const PLANE = 'https://plane.example.com/acme/projects/11111111-2222-4333-8444-555555555555/issues/66666666-7777-4888-9999-aaaaaaaaaaaa'

const PLANE_CFG = { hosts: ['plane.example.com'] }

test('parseRef: a Plane work item url, only on a host in tracker.hosts', () => {
  assert.deepEqual(parseRef(`${PLANE}/?peek=1#x`, { tracker: PLANE_CFG }), { kind: 'plane', ref: PLANE, url: PLANE, host: 'plane.example.com' })
  const wi = PLANE.replace('/issues/', '/work-items/')
  assert.equal(parseRef(wi, { tracker: PLANE_CFG }).url, wi)
  const own = PLANE.replace('plane.example.com', 'plane.corp.test')
  for (const tracker of [undefined, {}, { hosts: 'plane.corp.test' }, PLANE_CFG]) assert.match(parseRef(own, { tracker }).error, /add "plane\.corp\.test" to tracker\.hosts/, 'a host nobody listed is refused, and the reply says where to list it')
  assert.equal(parseRef(own, { tracker: { hosts: ['Plane.Corp.Test'] } }).kind, 'plane')
})

test('parseRef: bad Plane urls and a bare Plane key are refused', () => {
  for (const bad of [
    PLANE.replace('https', 'http'), PLANE.replace('.com', '.com:8443'), PLANE.replace('/issues/', '/cycles/'), PLANE.replace('acme', 'a b'),
    PLANE.replace('11111111-2222-4333-8444-555555555555', 'x'), `${PLANE}/../x`, 'https://plane.example.com/acme/browse/PROJ-75/',
  ]) assert.ok(parseRef(bad, { tracker: PLANE_CFG }).error, bad)
  const key = parseRef('PROJ-75')
  assert.match(key.error, /PROJ-75 needs the full Plane link.*no browse-by-key URL/)
})

test('parseRef: bad values are refused before any command or url', () => {
  const bad = [
    'https://trello.com/c/short', 'https://trello.com/c/AbC12345x', 'https://trello.com/c/AbC1234;', 'https://trello.com/b/AbC12345',
    'https://acme.atlassian.net/browse/proj-1', 'https://acme.atlassian.net/browse/PROJ-1x', 'https://a.cme.atlassian.net/browse/PROJ-1', 'https://evil.com/browse/PROJ-1',
    'https://github.com/me/app/issues/x', 'https://github.com/me/app/issues/1x', 'https://github.com/me/app/pull/1', 'http://github.com/me/app/issues/1',
    'https://gitlab.com/a/b/-/issues/1e3', 'https://gitlab.com/a/b$(x)/-/issues/1', 'https://gitlab.com/a/../b/-/issues/1', 'https://gitlab.com/-/issues/1',
    '#abc', '', 'fix the bug', 'javascript:alert(1)', '--hostname=x',
  ]
  for (const ref of bad) {
    const r = parseRef(ref, { remote: GL_REMOTE, tracker: { kind: 'gitlab' } })
    assert.ok(r.error, `${ref} should fail`)
    assert.match(r.error, /Accepted: /)
  }
})

// ---------------------------------------------------------------- readTicket

const GL_ISSUE = {
  iid: 12, title: 'Login fails', description: 'Steps:\n1. open', state: 'opened', labels: ['bug', 'ready-for-agent'], web_url: 'https://gitlab.com/team/app/-/issues/12', milestone: { id: 3, title: 'E5 · Chat' },
}
const GL_NOTES = [
  { id: 1, body: 'added label', system: true, author: { username: 'bot' }, created_at: '2026-01-01T00:00:00Z' },
  { id: 2, body: 'first', system: false, author: { username: 'ann', name: 'Ann' }, created_at: '2026-01-02T00:00:00Z' },
]

test('readTicket gitlab: the two calls, system notes dropped, shape', async () => {
  const f = fake({ '/notes': GL_NOTES, '/issues/12': GL_ISSUE })
  const t = await readTicket('https://gitlab.com/team/app/-/issues/12', { run: f.run })
  assert.deepEqual(f.calls.map((c) => c.argv), [
    ['glab', 'api', 'projects/team%2Fapp/issues/12', '--hostname', 'gitlab.com'],
    ['glab', 'api', 'projects/team%2Fapp/issues/12/notes?sort=asc&per_page=100', '--hostname', 'gitlab.com'],
  ])
  assert.deepEqual(t, {
    kind: 'gitlab', ref: '#12', url: 'https://gitlab.com/team/app/-/issues/12', number: 12, host: 'gitlab.com', project: 'team/app',
    title: 'Login fails', body: 'Steps:\n1. open', labels: ['bug', 'ready-for-agent'], state: 'open', milestone: 'E5 · Chat',
    comments: [{ author: 'ann', at: '2026-01-02T00:00:00Z', text: 'first' }],
  })
})

test('readTicket gitlab: --hostname for another host, last 20 comments, null description', async () => {
  const notes = Array.from({ length: 25 }, (_, i) => ({ id: i, body: `n${i}`, author: { username: 'u' }, created_at: '' }))
  const f = fake({ '/notes': notes, '/issues/12': { ...GL_ISSUE, description: null } })
  const t = await readTicket('#12', { run: f.run, remote: GL_REMOTE, tracker: { kind: 'gitlab' }, cwd: '/repo' })
  assert.deepEqual(f.calls[0].argv, ['glab', 'api', 'projects/team%2Fsub%2Fapp/issues/12', '--hostname', 'gitlab.example.com'])
  assert.equal(f.calls[0].opts.cwd, '/repo')
  assert.equal(t.body, '')
  assert.equal(t.comments.length, 20)
  assert.equal(t.comments[0].text, 'n5')
  assert.equal(t.comments[19].text, 'n24')
})

test('readTicket gitlab: a gitlab.com ticket read from a self-hosted checkout still names its own host', async () => {
  const f = fake({ '/notes': GL_NOTES, '/issues/12': GL_ISSUE })
  await readTicket('https://gitlab.com/team/app/-/issues/12', { run: f.run, remote: GL_REMOTE, tracker: { kind: 'gitlab' } })
  assert.equal(f.calls.length, 2)
  for (const c of f.calls) assert.deepEqual(c.argv.slice(-2), ['--hostname', 'gitlab.com'], c.argv.join(' '))
  const w = fake()
  await commentTicket({ ...GL_T, url: 'https://gitlab.com/team/app/-/issues/12' }, 'hi', { run: w.run })
  assert.deepEqual(w.calls[0].argv.slice(-2), ['--hostname', 'gitlab.com'])
})

test('readTicket: a long discussion is paged through fixed endpoints and the newest 20 comments are kept', async () => {
  const page = (from, n) => Array.from({ length: n }, (_, i) => ({ id: from + i, body: `n${from + i}`, author: { username: 'u' }, created_at: '' }))
  const all = [...page(1, 250)] // 3 pages: 100, 100, 50
  const byPage = (argv) => {
    const p = Number(/[?&]page=(\d+)/.exec(argv.join(' '))?.[1] ?? 1)
    return all.slice((p - 1) * 100, p * 100)
  }
  const gl = fake({ '/notes': byPage, '/issues/12': GL_ISSUE })
  const t = await readTicket('https://gitlab.com/team/app/-/issues/12', { run: gl.run })
  assert.deepEqual(gl.calls.slice(1).map((c) => c.argv[2]), [
    'projects/team%2Fapp/issues/12/notes?sort=asc&per_page=100',
    'projects/team%2Fapp/issues/12/notes?sort=asc&per_page=100&page=2',
    'projects/team%2Fapp/issues/12/notes?sort=asc&per_page=100&page=3',
  ])
  assert.deepEqual(t.comments.map((c) => c.text), Array.from({ length: 20 }, (_, i) => `n${231 + i}`))
  // exactly 101 comments: the newest one is on page 2 and must not be lost
  const hundredOne = Array.from({ length: 101 }, (_, i) => ({ user: { login: 'u' }, created_at: '', body: `c${i + 1}` }))
  const gh = fake({ '/comments': (argv) => hundredOne.slice(argv.some((a) => a.endsWith('&page=2')) ? 100 : 0, argv.some((a) => a.endsWith('&page=2')) ? 200 : 100), '/issues/5': { number: 5, title: 'T', state: 'open', labels: [] } })
  const g = await readTicket('https://github.com/me/app/issues/5', { run: gh.run })
  assert.deepEqual(gh.calls.slice(1).map((c) => c.argv[2]), ['repos/me/app/issues/5/comments?per_page=100', 'repos/me/app/issues/5/comments?per_page=100&page=2'])
  assert.equal(g.comments.length, 20)
  assert.equal(g.comments.at(-1).text, 'c101')
  assert.equal(g.comments[0].text, 'c82')
  // system notes do not count toward the 20, a failing later page is an error
  const sys = fake({ '/notes': (argv) => (argv.some((a) => a.endsWith('&page=2')) ? { code: 1, stdout: '', stderr: 'HTTP 500 boom' } : page(1, 100)), '/issues/12': GL_ISSUE })
  assert.match((await readTicket('https://gitlab.com/team/app/-/issues/12', { run: sys.run })).error, /^glab failed: /)
})

test('readTicket github: a number that is a pull request is refused before its comments are read', async () => {
  const f = fake({ '/issues/9': { number: 9, title: 'Fix', state: 'open', labels: [], pull_request: { url: 'https://api.github.com/repos/me/app/pulls/9' } } })
  const t = await readTicket('https://github.com/me/app/issues/9', { run: f.run })
  assert.deepEqual(t, { error: '#9 is a pull request, not an issue' })
  assert.equal(f.calls.length, 1, 'no comments call')
})

test('readTicket: milestone is its title, or null', async () => {
  const gh = fake({ '/comments': [], '/issues/5': { number: 5, title: 'T', state: 'open', labels: [], milestone: { number: 2, title: 'v1.2' } } })
  assert.equal((await readTicket('https://github.com/me/app/issues/5', { run: gh.run })).milestone, 'v1.2')
  const gl = fake({ '/notes': [], '/issues/12': { ...GL_ISSUE, milestone: null } })
  assert.equal((await readTicket('https://gitlab.com/team/app/-/issues/12', { run: gl.run })).milestone, null)
})

test('readTicket github: the two calls and shape', async () => {
  const f = fake({
    '/comments': [{ user: { login: 'bob' }, created_at: '2026-02-02T00:00:00Z', body: 'me too' }],
    '/issues/5': { number: 5, title: 'Crash', body: null, state: 'open', labels: [{ name: 'bug' }, { name: 'need-review' }], html_url: 'https://github.com/me/app/issues/5', milestone: null },
  })
  const t = await readTicket('https://github.com/me/app/issues/5', { run: f.run })
  assert.deepEqual(f.calls.map((c) => c.argv), [
    ['gh', 'api', 'repos/me/app/issues/5'],
    ['gh', 'api', 'repos/me/app/issues/5/comments?per_page=100'],
  ])
  assert.deepEqual(t, {
    kind: 'github', ref: '#5', url: 'https://github.com/me/app/issues/5', number: 5, host: 'github.com', project: 'me/app',
    title: 'Crash', body: '', labels: ['bug', 'need-review'], state: 'open', milestone: null, comments: [{ author: 'bob', at: '2026-02-02T00:00:00Z', text: 'me too' }],
  })
})

test('readTicket: failures are one-line hints, never a throw or a stack', async () => {
  const ref = 'https://github.com/me/app/issues/5'
  const out = async (reply) => readTicket(ref, { run: fake({ '': reply }).run })
  assert.match((await out({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })).error, /not found/)
  assert.match((await out({ code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' })).error, /gh auth login/)
  assert.match((await out({ code: 127, stdout: '', stderr: 'could not start gh: spawn ENOENT' })).error, /not installed/)
  assert.match((await out({ code: 1, stdout: '', stderr: 'boom\nsecond line\n' })).error, /^gh failed: second line$/)
  assert.match((await out({ code: 0, stdout: 'not json', stderr: '' })).error, /not JSON/)
  const thrown = await readTicket(ref, { run: async () => { throw new Error('spawn blew up\n    at x (file.js:1)') } })
  assert.match(thrown.error, /^gh failed: /)
  assert.ok(!thrown.error.includes('\n'))
  assert.match((await readTicket('nonsense', { run: fake().run })).error, /Accepted/)
})

// ---------------------------------------------------------------- writes

const GL_T = { kind: 'gitlab', ref: '#12', url: 'https://gitlab.com/team/app/-/issues/12', number: 12 }
const GH_T = { kind: 'github', ref: '#5', url: 'https://github.com/me/app/issues/5', number: 5 }
const config = { tracker: { kind: 'gitlab', states: { ready: 'ready-for-agent', in_progress: 'in-progress', needs_info: 'needs-info', review: 'need-review' } } }

test('moveTicket gitlab: one PUT adds the new label and removes the other state labels', async () => {
  const f = fake()
  assert.deepEqual(await moveTicket(GL_T, 'in_progress', { config, run: f.run }), { ok: true })
  assert.deepEqual(f.calls.map((c) => c.argv), [[
    'glab', 'api', '-X', 'PUT', 'projects/team%2Fapp/issues/12', '-f', 'add_labels=in-progress', '-f', 'remove_labels=ready-for-agent,needs-info,need-review', '--hostname', 'gitlab.com',
  ]])
  const own = fake()
  await moveTicket({ ...GL_T, url: 'https://gitlab.example.com/a/b/-/issues/3', number: 3 }, 'review', { config, run: own.run })
  assert.deepEqual(own.calls[0].argv.slice(-2), ['--hostname', 'gitlab.example.com'])
})

test('moveTicket github: POST the label, DELETE each other state label (404 is fine)', async () => {
  const f = fake({ '/labels/needs-info': { code: 1, stdout: '', stderr: 'gh: Label does not exist (HTTP 404)' } })
  assert.deepEqual(await moveTicket(GH_T, 'review', { config, run: f.run }), { ok: true })
  assert.deepEqual(f.calls.map((c) => c.argv), [
    ['gh', 'api', '-X', 'POST', 'repos/me/app/issues/5/labels', '-f', 'labels[]=need-review'],
    ['gh', 'api', '-X', 'DELETE', 'repos/me/app/issues/5/labels/ready-for-agent'],
    ['gh', 'api', '-X', 'DELETE', 'repos/me/app/issues/5/labels/in-progress'],
    ['gh', 'api', '-X', 'DELETE', 'repos/me/app/issues/5/labels/needs-info'],
  ])
})

test('moveTicket: a state with no label is skipped; a failure is { ok: false, error }, not a throw', async () => {
  const f = fake()
  assert.deepEqual(await moveTicket(GL_T, 'review', { config: { tracker: { states: { ready: 'r' } } }, run: f.run }), { ok: true, skipped: 'no label for state review' })
  assert.deepEqual(await moveTicket(GL_T, 'review', { config: {}, run: f.run }), { ok: true, skipped: 'no label for state review' })
  assert.equal(f.calls.length, 0)
  const down = fake({ '': { code: 1, stdout: '', stderr: 'HTTP 403' } })
  const r = await moveTicket(GH_T, 'review', { config, run: down.run })
  assert.equal(r.ok, false)
  assert.match(r.error, /gh auth login/)
  assert.equal(down.calls.length, 1, 'stops at the first failed call')
  const thrown = await moveTicket(GL_T, 'review', { config, run: async () => { throw new Error('x') } })
  assert.equal(thrown.ok, false)
})

test('readTicket: a Plane link is read through a tab in the Orca browser', async () => {
  const calls = []
  const run = async (argv) => {
    calls.push(argv.slice(1, 3).join(' '))
    if (argv[1] === 'tab' && argv[2] === 'create') return { code: 0, stdout: JSON.stringify({ ok: true, result: { browserPageId: 'p9' } }), stderr: '' }
    if (argv[1] === 'eval') return { code: 0, stdout: JSON.stringify({ ok: true, result: { result: JSON.stringify(['PROJ-75 Fix login', 'text']) } }), stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const t = await readTicket(PLANE, { run, tracker: PLANE_CFG })
  assert.deepEqual([t.kind, t.key, t.title, t.body, t.number], ['plane', 'PROJ-75', 'Fix login', 'text', null])
  assert.deepEqual(calls, ['tab create', 'wait --page', 'eval --page', 'tab close'])
})

test('writes on trello, jira and plane tickets do nothing', async () => {
  const f = fake()
  for (const kind of ['trello', 'jira', 'plane']) {
    const t = { kind, ref: 'X', url: 'https://trello.com/c/AbC12345' }
    assert.deepEqual(await moveTicket(t, 'review', { config, run: f.run }), { ok: true, skipped: 'read-only' })
    assert.deepEqual(await commentTicket(t, 'hi', { run: f.run }), { ok: true, skipped: 'read-only' })
    assert.deepEqual(await assignTicket(t, 'me', { run: f.run }), { ok: true, skipped: 'read-only' })
  }
  assert.equal(f.calls.length, 0)
})

test('writes refuse a ticket whose url is not a gitlab or github issue', async () => {
  const f = fake()
  const bad = { kind: 'github', url: 'https://evil.example.com/me/app/issues/5' }
  assert.equal((await commentTicket(bad, 'hi', { run: f.run })).ok, false)
  assert.equal((await moveTicket({ kind: 'gitlab' }, 'review', { config, run: f.run })).ok, false)
  assert.equal(f.calls.length, 0)
})

test('commentTicket: the text is one -f field value, never part of the endpoint', async () => {
  const text = 'Question?\n$(rm -rf ~) @/etc/passwd'
  const gl = fake()
  assert.deepEqual(await commentTicket(GL_T, text, { run: gl.run }), { ok: true })
  assert.deepEqual(gl.calls[0].argv, ['glab', 'api', '-X', 'POST', 'projects/team%2Fapp/issues/12/notes', '-f', `body=${text}`, '--hostname', 'gitlab.com'])
  const gh = fake()
  await commentTicket(GH_T, text, { run: gh.run })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', '-X', 'POST', 'repos/me/app/issues/5/comments', '-f', `body=${text}`])
  assert.equal((await commentTicket(GH_T, 'x', { run: fake({ '': { code: 1, stdout: '', stderr: 'HTTP 404' } }).run })).ok, false)
})

test('assignTicket: github assignees; gitlab looks the user id up first; no user is a no-op', async () => {
  const gh = fake()
  assert.deepEqual(await assignTicket(GH_T, 'ann', { run: gh.run }), { ok: true })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', '-X', 'POST', 'repos/me/app/issues/5/assignees', '-f', 'assignees[]=ann'])
  const gl = fake({ 'users?username=': [{ id: 77, username: 'ann' }] })
  assert.deepEqual(await assignTicket(GL_T, 'ann', { run: gl.run }), { ok: true })
  assert.deepEqual(gl.calls.map((c) => c.argv), [
    ['glab', 'api', 'users?username=ann', '--hostname', 'gitlab.com'],
    ['glab', 'api', '-X', 'PUT', 'projects/team%2Fapp/issues/12', '-f', 'assignee_ids=77', '--hostname', 'gitlab.com'],
  ])
  const none = fake({ 'users?username=': [] })
  assert.deepEqual(await assignTicket(GL_T, 'ghost', { run: none.run }), { ok: false, error: 'GitLab user ghost not found' })
  assert.equal(none.calls.length, 1)
  assert.deepEqual(await assignTicket(GL_T, '', { run: none.run }), { ok: true, skipped: 'no assignee' })
  assert.equal((await assignTicket(GL_T, 'a b;c', { run: none.run })).ok, false)
  assert.equal(none.calls.length, 1)
})
