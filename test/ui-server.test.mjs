// `ardhan ui`: the local page server and its /proof/ route (AC3). The server runs on a random free port. The page itself
// is tested in ui-page.test.mjs.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { createHash } from 'node:crypto'
import { startUi } from '../src/ui-server.js'
import { SCRIPT_SHA256 } from '../src/proof-report.js'
import { main } from '../bin/ardhan.mjs'

const PAGE = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
const emptyStore = () => new Store(mkdtempSync(join(tmpdir(), 'ardhan-ui-')))

/** One request with an explicit Host header (fetch cannot set it). */
const get = (port, { path = '/', method = 'GET', host = `127.0.0.1:${port}` } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
    const chunks = []
    res.on('data', (d) => chunks.push(d)).on('end', () => { const raw = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, raw, body: raw.toString('utf8') }) })
  })
  req.on('error', reject).end()
})

async function withServer(store, fn) {
  const server = await startUi({ store, port: 0 })
  try { await fn(server.address().port) } finally { server.close(); server.closeAllConnections() }
}

test('serves the page on / and the board JSON on /api/board', async () => {
  await withHome(async () => await withServer(emptyStore(), async (port) => {
    const page = await get(port)
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /^text\/html/)
    assert.equal(page.body, PAGE)
    assert.equal((await get(port, { path: '/?x=1', host: `localhost:${port}` })).status, 200)
    const api = await get(port, { path: '/api/board' })
    assert.equal(api.status, 200)
    assert.match(api.headers['content-type'], /^application\/json/)
    const b = JSON.parse(api.body)
    assert.deepEqual({ ...b, at: 0 }, { at: 0, needsYou: [], running: [], recent: [], runs: [], plans: [{ name: 'Claude Max', provider: 'claude', new: 0, runs: 0, models: [] }, { name: 'ChatGPT Plus', provider: 'codex', new: 0, runs: 0, models: [] }] }) // no quota.json: no windows
    assert.equal(typeof b.at, 'number')
  }))
})

test('binds 127.0.0.1 only', async () => {
  const server = await startUi({ store: emptyStore(), port: 0 })
  try { assert.equal(server.address().address, '127.0.0.1') } finally { server.close() }
})

test('anything else is 404, a method other than GET is 405', async () => {
  await withServer(emptyStore(), async (port) => {
    for (const path of ['/index.html', '/api', '/api/board/', '/api/board/x', '/ui/index.html', '/../package.json']) {
      assert.equal((await get(port, { path })).status, 404, path)
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const r = await get(port, { method, path: '/api/board' })
      assert.equal(r.status, 405, method)
      assert.equal(r.headers.allow, 'GET')
    }
  })
})

test('a malformed request path is 400 and the server stays up', async () => {
  await withServer(emptyStore(), async (port) => {
    assert.equal((await get(port, { path: '//[' })).status, 400)
    assert.equal((await get(port, { path: '/api/board' })).status, 200)
  })
})

test('a Host header other than 127.0.0.1:<port> or localhost:<port> is 403 (DNS rebinding)', async () => {
  await withServer(emptyStore(), async (port) => {
    for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `localhost.evil.example:${port}`, `[::1]:${port}`]) {
      for (const path of ['/', '/api/board']) assert.equal((await get(port, { path, host })).status, 403, `${host} ${path}`)
    }
    assert.equal((await get(port, { host: `localhost:${port}` })).status, 200)
  })
})

test('a taken port rejects with EADDRINUSE, and `ardhan ui` says so and exits 1', async () => {
  const blocker = net.createServer()
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  const { port } = blocker.address()
  try {
    await assert.rejects(startUi({ store: emptyStore(), port }), { code: 'EADDRINUSE' })
    const lines = []
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-ui-home-'))
    const code = await main(['ui', '--port', String(port)], (s) => lines.push(s))
    assert.equal(code, 1)
    assert.match(lines.join('\n'), new RegExp(`Port ${port} is taken`))
  } finally { blocker.close() }
})

// ---- /proof/<run>/<file> ----

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const REVIEW_ID = 'A-r-review-64'

/** A throwaway ARDHAN_HOME whose run A-x has shot.png, deep/b b.png, index.html, manifest.json and a few symlinks. */
async function withHome(fn) {
  const was = process.env.ARDHAN_HOME
  const home = mkdtempSync(join(tmpdir(), 'ardhan-ui-home-'))
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-ui-outside-'))
  const dir = join(home, 'proof', 'A-x')
  mkdirSync(join(dir, 'deep'), { recursive: true })
  writeFileSync(join(dir, 'shot.png'), PNG)
  writeFileSync(join(dir, 'SHOUT.PNG'), PNG)
  writeFileSync(join(dir, 'deep', 'b b.png'), PNG)
  writeFileSync(join(dir, 'deep', 'index.html'), '<p>nested</p>')
  writeFileSync(join(dir, 'index.html'), '<p>report</p>')
  writeFileSync(join(dir, 'manifest.json'), '{"secret":1}')
  writeFileSync(join(outside, 'out.png'), PNG)
  writeFileSync(join(outside, 'index.html'), '<p>outside</p>')
  symlinkSync(join(outside, 'out.png'), join(dir, 'link-out.png'))
  symlinkSync(outside, join(dir, 'link-dir'))
  symlinkSync(join(outside, 'index.html'), join(dir, 'deep', 'link.html'))
  symlinkSync(join(dir, 'manifest.json'), join(dir, 'looks-like.png')) // inside the folder, but not an image
  symlinkSync(join(dir, 'manifest.json'), join(dir, 'index-link.html'))
  writeFileSync(join(outside, 'shot.png'), PNG)
  symlinkSync(outside, join(home, 'proof', 'A-root-link')) // the run folder itself points out of ARDHAN_HOME
  process.env.ARDHAN_HOME = home
  try { await fn({ home, dir }) } finally { if (was === undefined) delete process.env.ARDHAN_HOME; else process.env.ARDHAN_HOME = was }
}

test('/proof/: a PNG is 200 image/png with nosniff, and the CSP adds img-src self only', async () => {
  await withHome(async () => withServer(emptyStore(), async (port) => {
    for (const path of ['/proof/A-x/shot.png', '/proof/A-x/deep/b%20b.png', '/proof/A-x/SHOUT.PNG']) {
      const r = await get(port, { path })
      assert.equal(r.status, 200, path)
      assert.equal(r.headers['content-type'], 'image/png')
      assert.equal(r.headers['x-content-type-options'], 'nosniff')
      assert.deepEqual(r.raw, PNG, path)
    }
    const csp = (await get(port, { path: '/proof/A-x/shot.png' })).headers['content-security-policy']
    assert.equal(csp, "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; media-src 'self'; frame-ancestors 'none'") // the board's own policy, img-src added
    assert.equal((await get(port)).headers['content-security-policy'], csp)
  }))
})

test('/proof/: a video plays and can be jumped in: whole, a part, the end, a bad range; a link out stays 404', async () => {
  await withHome(async ({ dir, home }) => withServer(emptyStore(), async (port) => {
    writeFileSync(join(dir, 'v.mp4'), '0123456789')
    writeFileSync(join(home, 'out.mp4'), 'secret')
    symlinkSync(join(home, 'out.mp4'), join(dir, 'link.mp4'))
    const ask = async (name, range) => { const r = await fetch(`http://127.0.0.1:${port}/proof/A-x/${name}`, { headers: range ? { range } : {} }); return [r.status, r.headers.get('content-type'), r.headers.get('content-range'), await r.text()] }
    assert.deepEqual(await ask('v.mp4'), [200, 'video/mp4', null, '0123456789'])
    assert.deepEqual(await ask('v.mp4', 'bytes=2-4'), [206, 'video/mp4', 'bytes 2-4/10', '234'])
    assert.deepEqual(await ask('v.mp4', 'bytes=7-'), [206, 'video/mp4', 'bytes 7-9/10', '789'])
    assert.deepEqual(await ask('v.mp4', 'bytes=-3'), [206, 'video/mp4', 'bytes 7-9/10', '789'])
    assert.deepEqual(await ask('v.mp4', 'bytes=5-99'), [206, 'video/mp4', 'bytes 5-9/10', '56789'])
    assert.equal((await ask('v.mp4', 'bytes=10-'))[0], 416)
    assert.equal((await ask('link.mp4'))[0], 404)
  }))
})

test('/proof/: the root index.html is served as html; a nested index.html is not', async () => {
  await withHome(async () => withServer(emptyStore(), async (port) => {
    const r = await get(port, { path: '/proof/A-x/index.html' })
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /^text\/html/)
    assert.equal(r.body, '<p>report</p>')
    assert.equal((await get(port, { path: '/proof/A-x/deep/index.html' })).status, 404)
    // a proof page is a file the tester can write: it never gets the board's script policy, and runs in an opaque origin
    const csp = r.headers['content-security-policy']
    assert.notEqual(csp, (await get(port)).headers['content-security-policy'])
    assert.match(csp, /(^|; )sandbox allow-scripts(;|$)/)
    assert.doesNotMatch(csp, /allow-same-origin|unsafe-inline'?\s*;?\s*connect|script-src[^;]*unsafe-inline/)
    assert.match(csp, new RegExp(`script-src 'sha256-${SCRIPT_SHA256.replace(/[+/]/g, '\\$&')}'`))
    assert.match(csp, /connect-src 'none'/)
    assert.match(csp, /default-src 'none'/)
  }))
})

test('/proof/: traversal, encoded traversal, symlinks out, absolute paths, non-images and bad run ids are 404 with no path in the body', async () => {
  await withHome(async ({ home }) => withServer(emptyStore(), async (port) => {
    const paths = [
      '/proof/A-x/../runs/x.json', '/proof/A-x/%2e%2e/runs/x.json', '/proof/A-x/..%2fshot.png', '/proof/A-x/%2e%2e%2fshot.png', '/proof/A-x/%2E%2E%5Cshot.png',
      '/proof/A-x/deep%2Fb%20b.png', '/proof/A-x/..', '/proof/A-x/deep/%2e%2e%2f%2e%2e%2fshot.png',
      '/proof/A-x//etc/passwd', '/proof/A-x/%2Fetc%2Fpasswd', '/proof/A-x/%2Fetc%2Fpasswd.png', '/proof/A-x/%00.png', '/proof/A-x/shot.png%00', '/proof/A-x/%zz.png',
      '/proof/A-x/deep/%2e%2e/shot.png', '/proof/A-x/deep/../shot.png', '/proof/A-x/deep/%2E%2E/index.html', '/proof/A-x/./shot.png', '/proof/A-x/%2e/shot.png', '/proof/A-x/deep/.%2e/shot.png', '/proof/A-x/deep/%2e./SHOUT.PNG', // each would name an existing file once normalized
      '/proof/A-root-link/shot.png', '/proof/A-root-link/out.png', '/proof/A-root-link/index.html', // the run folder is a symlink out
      '/proof/A-x/link-out.png', '/proof/A-x/link-dir/out.png', '/proof/A-x/link-dir/index.html', '/proof/A-x/deep/link.html',
      '/proof/A-x/manifest.json', '/proof/A-x/looks-like.png', '/proof/A-x/index-link.html', '/proof/A-x/deep', '/proof/A-x/missing.png', '/proof/A-x/', '/proof/A-x', '/proof/',
      '/proof/bad%20id/shot.png', '/proof/x/shot.png', '/proof/A-/shot.png', '/proof/A-x%2Fshot.png', '/proof/..%2fA-x/shot.png', '/proof/A-nope/shot.png',
    ]
    for (const path of paths) {
      const r = await get(port, { path })
      assert.equal(r.status, 404, path)
      assert.equal(r.body, 'Not found\n', path)
      assert.ok(!r.body.includes(home) && !r.body.includes('A-x'), path)
    }
    assert.equal((await get(port, { path: '/proof/A-x/shot.png' })).status, 200) // still up
  }))
})

test('/proof/: a proof folder that does not exist is 404', async () => {
  const was = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = join(tmpdir(), 'ardhan-ui-no-such-home')
  try { await withServer(emptyStore(), async (port) => assert.equal((await get(port, { path: '/proof/A-x/shot.png' })).status, 404)) } finally { if (was === undefined) delete process.env.ARDHAN_HOME; else process.env.ARDHAN_HOME = was }
})

test('/proof/: a method other than GET is 405 with Allow: GET, a foreign Host is 403', async () => {
  await withHome(async () => withServer(emptyStore(), async (port) => {
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
      const r = await get(port, { method, path: '/proof/A-x/shot.png' })
      assert.equal(r.status, 405, method)
      assert.equal(r.headers.allow, 'GET')
    }
    for (const host of ['evil.example', `evil.example:${port}`]) assert.equal((await get(port, { path: '/proof/A-x/shot.png', host })).status, 403, host)
  }))
})

test('/api/board: readers map /uploads/ paths to served files and read the review draft; a broken map costs only the images', async () => {
  await withHome(async ({ home, dir }) => {
    const store = new Store(home)
    store.save({ id: 'A-x', goal: 'g', repo: '/p/shop', stage: 'ready', createdAt: 1, steps: [], agents: [], notes: [], history: [], ready: { head: 'h'.repeat(40), at: 2 },
      shipPreview: { head: 'h'.repeat(40), id: 'p'.repeat(32), title: 't', body: 'b', commits: '', stat: '', reviewer: 'sam', proof: '' }, shipPreparedAt: 3 })
    store.save({ id: REVIEW_ID, kind: 'review', goal: 'Review !64', repo: '/p/shop', stage: 'ready', createdAt: 1, steps: [], agents: [], notes: [], history: [], ready: { head: 'h', at: 2 },
      mr: { url: 'https://git.example.test/m/a/-/merge_requests/64', forge: 'gitlab', iid: 64 }, reviewOf: { iid: 64, ref: '!64', forge: 'gitlab' }, review: { verdict: 'approve', counts: {}, round: 1, sha256: createHash('sha256').update('# Review of !64').digest('hex') }, reviewPreparedAt: 3 })
    writeFileSync(join(dir, 'uploads.json'), JSON.stringify({ 'deep/b b.png': '/uploads/aa/b%20b.png', 'gone.png': '/uploads/bb/gone.png', 'link-out.png': '/uploads/cc/link.png', 'manifest.json': '/uploads/dd/m.json' }))
    mkdirSync(join(home, 'reviews'), { recursive: true })
    writeFileSync(join(home, 'reviews', `${REVIEW_ID}.json`), '{}')
    writeFileSync(join(home, 'reviews', `${REVIEW_ID}.md`), '# Review of !64')
    await withServer(store, async (port) => {
      const by = Object.fromEntries(JSON.parse((await get(port, { path: '/api/board' })).body).runs.map((r) => [r.id, r]))
      // only files the route serves are mapped: not a missing file, a symlink out, or a non-image
      assert.deepEqual(by['A-x'].images, { '/uploads/aa/b%20b.png': '/proof/A-x/deep/b%20b.png' })
      assert.equal(by['A-x'].preview.proofPage, '/proof/A-x/index.html')
      assert.equal(by[REVIEW_ID].draft.markdown, '# Review of !64')
      assert.equal(by[REVIEW_ID].wait.message.startsWith('Ardhan, yes post the review of !64'), true) // readable, and the draft the run recorded
      assert.equal((await get(port, { path: by['A-x'].images['/uploads/aa/b%20b.png'] })).status, 200) // a mapped path is served
    })
    writeFileSync(join(dir, 'uploads.json'), '{ not json')
    await withServer(store, async (port) => {
      const r = await get(port, { path: '/api/board' })
      assert.equal(r.status, 200)
      assert.ok(!('images' in JSON.parse(r.body).runs.find((x) => x.id === 'A-x')))
    })
  })
})

// ---- settle on /api/board (AC4): fire and forget ----

async function withSettle(settle, fn) {
  const server = await startUi({ store: emptyStore(), port: 0, settle })
  try { await fn(server.address().port) } finally { server.close(); server.closeAllConnections() }
}
const tick = () => new Promise((r) => setTimeout(r, 20))

test('/api/board: a settle that never resolves still gets a 200 at once, and a second request does not start another', async () => {
  let started = 0
  await withSettle(() => { started++; return new Promise(() => {}) }, async (port) => {
    assert.equal((await get(port, { path: '/api/board' })).status, 200)
    await tick() // it starts after the response, on a later turn
    assert.equal(started, 1)
    assert.equal((await get(port, { path: '/api/board' })).status, 200)
    await tick()
    assert.equal(started, 1)
    assert.equal((await get(port, { path: '/' })).status, 200) // only /api/board settles
  })
})

test('/api/board: the settle starts after the response is written, never inside the request', async () => {
  let last
  const seen = []
  const server = await startUi({ store: emptyStore(), port: 0, settle: () => { seen.push(last.writableEnded); return new Promise(() => {}) } })
  server.prependListener('request', (req, res) => { last = res })
  try {
    assert.equal((await get(server.address().port, { path: '/api/board' })).status, 200)
    await tick()
    assert.deepEqual(seen, [true]) // a settle that blocks at its start (locks, a scan) cannot hold the response
  } finally { server.close(); server.closeAllConnections() }
})

test('/api/board: the next settle starts once the earlier one is over', async () => {
  let started = 0
  await withSettle(() => { started++; return Promise.resolve() }, async (port) => {
    await get(port, { path: '/api/board' })
    await tick()
    await get(port, { path: '/api/board' })
    assert.equal(started, 2)
  })
})

test('/api/board: a rejecting or throwing settle still gets a 200, the server stays up and settles again', async () => {
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  try {
    for (const settle of [() => Promise.reject(new Error('boom')), () => { throw new Error('sync boom') }]) {
      let started = 0
      await withSettle(() => { started++; return settle() }, async (port) => {
        assert.equal((await get(port, { path: '/api/board' })).status, 200)
        await tick()
        assert.equal((await get(port, { path: '/api/board' })).status, 200)
        assert.equal(started, 2) // the failure cleared the in-flight flag
      })
    }
    await tick()
    assert.deepEqual(unhandled, [])
  } finally { process.off('unhandledRejection', onUnhandled) }
})

// ---- usage, Now rows and plans on /api/board ----

const aRun = (id, over = {}) => ({ id, goal: 'g', repo: '/p/shop', stage: 'review', createdAt: Date.now() - 60_000, steps: [], agents: [], notes: [], history: [], usage: { input: 0, output: 0, cacheRead: 0, byModel: {} }, ...over })

test('/api/board: a running reviewer\'s Now row reads "running curl"; the secret in its command is nowhere in the body', async () => {
  await withHome(async ({ home }) => {
    const store = new Store(home)
    const t = Date.now()
    store.save(aRun('A-live', {
      steps: [{ key: 'review', label: 'Review', state: 'running', startedAt: t - 90_000 }, { key: 'tester', label: 'Real test', state: 'running', startedAt: t - 90_000 }, { key: 'implement', label: 'Implement', state: 'running', startedAt: t - 90_000 }],
      agents: [
        { id: 'reviewer-1', role: 'reviewer', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', status: 'running', startedAt: t - 89_000, activity: 'Bash curl -H "Authorization: Bearer abc123" https://x', liveTokens: { input: 2000, output: 100, cacheRead: 500, cacheWrite: 0, at: t } },
        { id: 'tester-1', role: 'tester', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'low', status: 'running', startedAt: t - 89_000, activity: 'Read src/a.js' },
        { id: 'implementer-1', role: 'implementer', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', status: 'running', startedAt: t - 89_000, activity: 'Bash echo hunter' }, // a plain-word argument
      ],
    }))
    await withServer(store, async (port) => {
      const res = await get(port, { path: '/api/board' })
      assert.ok(!res.body.includes('abc123') && !res.body.includes('Authorization') && !res.body.includes('hunter'))
      const run = JSON.parse(res.body).runs[0]
      assert.deepEqual(run.now.map((x) => `${x.label}: ${x.verb} ${x.target}`), ['Review: running curl', 'Real test: reading src/a.js', 'Implement: running echo'])
      assert.equal(run.usage.totals.new, 1600) // the live count: 2000 - 500 + 100
    })
  })
})

test('/api/board: plans carry the quota.json windows and their age, even when the file is older than 15 minutes; a missing or broken file costs only the windows', async () => {
  await withHome(async ({ home }) => {
    const store = new Store(home)
    const at = Date.now() - 20 * 3600_000
    writeFileSync(join(home, 'quota.json'), JSON.stringify({ claude: { windows: [{ name: 'five_hour', usedPercent: 17, resetsAt: at + 24 * 3600_000 }, { name: 'seven_day', usedPercent: 33 }, { name: { toString: null }, usedPercent: 50 }], at } })) // the last window is malformed: it is dropped, the board stays up
    await withServer(store, async (port) => {
      const [claude, codex] = JSON.parse((await get(port, { path: '/api/board' })).body).plans
      assert.deepEqual([claude.name, claude.at, claude.windows.map((w) => [w.name, w.usedPercent])], ['Claude Max', at, [['five_hour', 17], ['seven_day', 33]]])
      assert.deepEqual([codex.name, 'windows' in codex, 'at' in codex], ['ChatGPT Plus', false, false])
    })
    for (const text of ['{ not json', '[]', '"x"']) {
      writeFileSync(join(home, 'quota.json'), text)
      await withServer(store, async (port) => {
        const res = await get(port, { path: '/api/board' })
        assert.equal(res.status, 200, text)
        assert.ok(JSON.parse(res.body).plans.every((p) => !('windows' in p)), text)
      })
    }
  })
})

// ---- the artwork of the page and the settings it shows ----

test('/office, where the page was first, still opens it; only its own artwork is served', async () => {
  await withServer(emptyStore(), async (port) => {
    const page = await get(port, { path: '/office' })
    assert.equal(page.status, 200)
    assert.equal(page.body, PAGE)
    assert.match(page.headers['content-security-policy'], /default-src 'none'.*connect-src 'self'/)
    for (const name of ['cast', 'day', 'rain', 'rail-day', 'rail-rain']) {
      const art = await get(port, { path: `/office/${name}.png` })
      assert.deepEqual([art.status, art.headers['content-type'], art.raw.subarray(1, 4).toString()], [200, 'image/png', 'PNG'], name)
    }
    for (const path of ['/office/', '/office.html', '/office/x.png', '/office/%2e%2e/index.html', '/office/cast.png/x']) assert.equal((await get(port, { path })).status, 404, path)
    assert.equal((await get(port, { path: '/api/settings', method: 'POST' })).status, 405)
  })
})

test('/api/settings: roles with their models, the cross-check choice and each project\'s rules; no path, no other setting', async () => {
  await withHome(async ({ home }) => {
    const repo = mkdtempSync(join(tmpdir(), 'ardhan-repo-'))
    const broken = mkdtempSync(join(tmpdir(), 'ardhan-broken-'))
    for (const [dir, text] of [[repo, JSON.stringify({ maxRounds: 3, crossCheck: 'off', lessons: false, mr: { reviewer: 'private-name' } })], [broken, '{ nope']]) {
      mkdirSync(join(dir, '.ardhan'))
      writeFileSync(join(dir, '.ardhan', 'project.json'), text)
    }
    writeFileSync(join(home, 'config.json'), JSON.stringify({ catalog: { claude: ['claude-opus-5-5', 'claude-sonnet-5-5'], codex: ['gpt-6.1-sol'] }, roles: { implementer: 'claude/opus@latest', cheap: 'claude/nothing@latest' }, notify: { command: ['private-command'] } }))
    const store = new Store(home)
    store.save(aRun('A-1', { repo }))
    store.save(aRun('A-2', { repo }))
    store.save(aRun('A-3', { repo: broken }))
    await withServer(store, async (port) => {
      const read = async () => { const r = await get(port, { path: '/api/settings' }); assert.equal(r.status, 200); return r.body }
      const body = await read()
      const s = JSON.parse(body)
      const role = Object.fromEntries(s.roles.map((r) => [r.role, r]))
      assert.deepEqual([role.implementer.model, role.implementer.changed, role.planner.changed, role.cheap.model, role.cheap.error], ['claude-opus-5-5', true, false, null, 'no matching model'])
      assert.deepEqual([s.crossCheck.model, s.crossCheck.reason], ['claude-opus-5-5', 'ChatGPT quota unknown, using Claude'])
      assert.deepEqual(s.projects.map(({ name, ...x }) => x).sort((a, b) => ('error' in a) - ('error' in b)), [{ maxRounds: 3, crossCheck: 'off', lessons: false }, { error: 'its settings file cannot be read' }])
      assert.ok(!/private-|project\.json|[\\/]ardhan-/.test(body))
      writeFileSync(join(home, 'quota.json'), JSON.stringify({ codex: { windows: [{ name: 'week', usedPercent: 20 }], at: Date.now() } }))
      assert.equal(JSON.parse(await read()).crossCheck.model, 'gpt-6.1-sol')
      writeFileSync(join(home, 'config.json'), '{ nope')
      const bad = await get(port, { path: '/api/settings' })
      assert.deepEqual([bad.status, bad.body], [500, '{"error":"settings unavailable"}'])
    })
  })
})

test('POST /api/roles: only this page can save, only offered models; the rest of config.json stays and the old file is kept', async () => {
  await withHome(async ({ home }) => {
    const file = join(home, 'config.json')
    const before = JSON.stringify({ selfImprove: true, catalog: { claude: ['claude-opus-5-5', 'claude-sonnet-5-5'], codex: ['gpt-6.1-sol'] }, roles: { planner: 'claude/sonnet@latest', mine: 'claude/opus@latest' }, notify: { command: ['private-command'] } })
    writeFileSync(file, before)
    await withServer(new Store(home), async (port) => {
      const own = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }
      const post = (body, headers = own, path = '/api/roles') => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => { let s = ''; res.on('data', (d) => { s += d }).on('end', () => resolve({ status: res.statusCode, body: s })) })
        req.on('error', reject).end(typeof body === 'string' ? body : JSON.stringify(body))
      })
      const settings = async () => JSON.parse((await get(port, { path: '/api/settings' })).body)
      const { revision, roles } = await settings()
      assert.ok(roles.find((r) => r.role === 'cross_check_fallback').options.every((o) => o.spec.startsWith('claude/')))
      const good = { revision, roles: { implementer: 'claude/opus@latest', planner: 'claude/opus@latest' } }
      for (const origin of [undefined, 'null', 'https://evil.example', `http://localhost:${port}`]) { const { origin: _, ...h } = own; assert.equal((await post(good, origin ? { ...h, origin } : h)).status, 403, String(origin)) }
      assert.equal((await post(good, { ...own, 'content-type': 'text/plain' })).status, 403)
      assert.equal((await post(good, { ...own, host: 'evil.example' })).status, 403)
      assert.equal((await post(good, own, '/api/settings')).status, 405)
      for (const bad of ['{ nope', 'null', { revision }, { revision, roles: {} }, { revision, roles: ['x'] }, { revision, roles: { mine: 'claude/opus@latest' } }, { revision, roles: { __proto__x: 'claude/opus@latest' } }, { revision, roles: { planner: 'claude/evil@pin' } }, { revision, roles: { planner: { a: 1 } } }, { revision, roles: { cross_check_fallback: 'codex/gpt@latest' } }, { revision, roles: { implementer: 'claude/opus@latest', planner: 'x' } }]) assert.ok([400, 409].includes((await post(bad)).status), JSON.stringify(bad))
      assert.equal((await post({ revision, roles: {}, x: 'y'.repeat(5000) }).catch(() => ({ status: 400 }))).status, 400)
      assert.equal(readFileSync(file, 'utf8'), before) // nothing above wrote
      const saved = await post(good)
      assert.equal(saved.status, 200)
      const { roles: now, ...rest } = JSON.parse(readFileSync(file, 'utf8'))
      const { roles: _, ...was } = JSON.parse(before)
      assert.deepEqual([now, rest], [{ mine: 'claude/opus@latest', implementer: 'claude/opus@latest' }, was]) // planner is back on its default
      assert.equal(readFileSync(join(home, 'backup', JSON.parse(saved.body).backup), 'utf8'), before)
      assert.equal((await post(good)).status, 409) // based on the file from before
      assert.equal((await settings()).roles.find((r) => r.role === 'implementer').model, 'claude-opus-5-5')
      writeFileSync(file, '{ private-broken')
      const broken = await post({ ...good, revision: createHash('sha256').update('{ private-broken').digest('hex') })
      assert.deepEqual([broken.status, broken.body], [500, '{"error":"could not be saved"}'])
      assert.equal(readFileSync(file, 'utf8'), '{ private-broken')
    })
  })
})

const SECRET = 'a'.repeat(64)

/** A server that can act, with the worker's secret unless `secret` is given. `decide` posts to /api/decide as the worker does. */
async function withActing(store, fn, { act, secret = SECRET } = {}) {
  const acted = []
  const server = await startUi({ store, port: 0, secret, act: act ?? (async (d) => { acted.push(d); return { ok: true, text: 'done it' } }) })
  const { port } = server.address()
  const own = `http://127.0.0.1:${port}`
  const post = async (body, { path = '/api/decide', origin = own, key = SECRET } = {}) => {
    const r = await fetch(own + path, { method: 'POST', headers: { origin, 'content-type': 'application/json', ...(key !== null && { 'x-ardhan-secret': key }) }, body: typeof body === 'string' ? body : JSON.stringify(body) })
    const text = await r.text()
    try { return [r.status, JSON.parse(text)] } catch { return [r.status, text] }
  }
  const decisions = async () => Object.fromEntries(JSON.parse((await get(port, { path: '/api/board' })).body).runs.map((r) => [r.id, r.wait?.decision]))
  try { await fn({ port, post, acted, decisions }) } finally { server.close(); server.closeAllConnections() }
}

const SPEC_SHA = 'a'.repeat(64)
const spec = { title: 't', text: '# t', sha256: SPEC_SHA }
/** One waiting run for each decision, and one of each kind that has none. */
function waitingRuns(home) {
  const store = new Store(home)
  const put = (id, over) => store.save({ id, goal: 'g', repo: '/r', createdAt: 1, updatedAt: 1, steps: [], history: [], agents: [], notes: [], ...over })
  const preview = { id: 'p1', head: 'h', reviewer: 'sam', title: 't', body: 'b', commits: '', stat: '' }
  const approval = { sha256: SPEC_SHA }
  put('A-spec', { stage: 'approve', spec })
  put('A-ask', { stage: 'approve', questions: ['q?'], questionsShownAt: 2, spec })
  put('A-ship', { stage: 'ready', shipPreparedAt: 1, shipPreview: preview })
  put('A-paused', { stage: 'paused', stageAt: 5, paused: { reason: 'user', at: 5 }, spec, approval })
  put('A-info', { stage: 'blocked', stageAt: 5, blocked: { reason: 'needs_info', detail: 'which one?' }, spec, approval })
  const draft = '# Review of !1\n\n- one'
  mkdirSync(join(home, 'reviews'), { recursive: true })
  writeFileSync(join(home, 'reviews', 'A-review.md'), draft)
  writeFileSync(join(home, 'reviews', 'A-review.json'), '{}')
  put('A-review', { kind: 'review', stage: 'ready', reviewPreparedAt: 2, review: { verdict: 'approve', counts: {}, sha256: createHash('sha256').update(draft).digest('hex') } })
  put('A-lone', { stage: 'ready', shipPreparedAt: 1, shipPreview: { ...preview, reviewer: undefined } })
  put('A-diverged', { stage: 'paused', paused: { reason: 'remote_diverged', at: 5 }, spec, approval })
  put('A-main', { stage: 'review', mainChat: { cases: [], head: 'h' }, spec, approval })
  put('A-merge', { kind: 'resolve', stage: 'ready', ready: { head: 'h', at: 1 } })
  return store
}

test('/api/decide takes a decision only with the worker\'s secret: 403 without it, with a wrong one and on a board started without one', async () => {
  await withHome(async ({ home }) => {
    const store = waitingRuns(home)
    const record = () => readFileSync(store.path('A-spec'), 'utf8')
    const before = record()
    const body = { run: 'A-spec', action: 'approve', sha: SPEC_SHA }
    await withActing(store, async ({ post, acted }) => {
      for (const key of [null, '', 'b'.repeat(64), SECRET.slice(1), `${SECRET}a`]) assert.equal((await post(body, { key }))[0], 403, String(key))
      for (const origin of ['https://evil.example', 'null']) assert.equal((await post(body, { origin }))[0], 403, origin) // the Origin check stays
      for (const path of ['/api/ask', '/api/yes', '/api/passkey']) assert.equal((await post(body, { path }))[0], 405, path)
      assert.deepEqual(acted, [])
      assert.equal(record(), before)
      assert.deepEqual(await post(body), [200, { text: 'done it' }])
      assert.deepEqual(acted, [body])
    })
    // no secret at all, and one that never arrived on stdin
    for (const secret of [null, Promise.resolve(undefined)]) await withActing(store, async ({ post, acted }) => {
      for (const key of [SECRET, '', 'undefined', 'null']) assert.equal((await post(body, { key }))[0], 403, key)
      assert.deepEqual(acted, [])
    }, { secret })
    assert.equal(record(), before)
    await withServer(store, async (port) => assert.equal((await get(port, { method: 'POST', path: '/api/decide' })).status, 405)) // nothing to act with: no route
  })
})

test('the board offers one decision for each waiting run, and none where a click cannot take it', async () => {
  await withHome(async ({ home }) => {
    await withActing(waitingRuns(home), async ({ decisions }) => {
      const of = await decisions()
      assert.deepEqual(Object.fromEntries(Object.entries(of).map(([id, d]) => [id, d && [d.action, Boolean(d.note)]])), {
        'A-spec': ['approve', false], 'A-ask': ['answer', false], 'A-ship': ['ship', false], 'A-paused': ['resume', false], 'A-info': ['resume', true], 'A-review': ['post', false],
        'A-lone': undefined, 'A-diverged': undefined, 'A-main': undefined, 'A-merge': undefined })
    })
  })
})

test('a decision is refused as changed, and runs nothing, once the spec, preview, draft, questions or stop is not the one shown', async () => {
  await withHome(async ({ home }) => {
    const store = waitingRuns(home)
    await withActing(store, async ({ post, acted, decisions }) => {
      const of = await decisions()
      store.update('A-spec', (r) => { r.spec.sha256 = 'c'.repeat(64) })
      store.update('A-ship', (r) => { r.shipPreview.id = 'p2' })
      store.update('A-ask', (r) => { r.questions = ['another?'] })
      store.update('A-paused', (r) => { r.stageAt = 6 })
      store.update('A-info', (r) => { r.blocked.detail = 'and the other one?' })
      writeFileSync(join(home, 'reviews', 'A-review.md'), '# another draft')
      for (const d of [of['A-spec'], of['A-ship'], of['A-ask'], of['A-paused'], of['A-info'], of['A-review']]) {
        const [code, out] = await post({ ...d, text: 'x' })
        assert.deepEqual([code, /^This changed since you read it/.test(out.error)], [409, true], d.action)
      }
      for (const bad of [{ run: 'A-lone', action: 'ship', sha: 'p1' }, { ...of['A-spec'], run: '../x' }, { ...of['A-spec'], action: 'ship' }, {}]) assert.equal((await post(bad))[0], 409, JSON.stringify(bad))
      assert.deepEqual(acted, [])
    })
  })
})

test('the text of a decision: required for answers and needs_info, passed on unchanged, never cut', async () => {
  await withHome(async ({ home }) => {
    await withActing(waitingRuns(home), async ({ post, acted, decisions }) => {
      const of = await decisions()
      for (const id of ['A-ask', 'A-info']) for (const text of [undefined, '', ' \n\t']) assert.equal((await post({ ...of[id], text }))[0], 400, `${id} ${JSON.stringify(text)}`)
      for (const text of [5, ['x'], 'a\0b']) assert.equal((await post({ ...of['A-ask'], text }))[0], 400, JSON.stringify(text))
      const [code, long] = await post({ ...of['A-ask'], text: 'x'.repeat(10_001) })
      assert.deepEqual([code, long.error], [400, 'The text has 10001 characters; the limit is 10000. Nothing was done.'])
      assert.deepEqual(acted, [])
      const words = `--no-auto "a" 'b'\n  ${'é'.repeat(9900)}` // over 4096 bytes: only this route takes them
      assert.equal((await post({ ...of['A-ask'], text: words, extra: 1 }))[0], 200)
      assert.equal((await post({ ...of['A-paused'], text: '  ' }))[0], 200) // blank: no note
      assert.deepEqual(acted, [{ action: 'answer', run: 'A-ask', sha: of['A-ask'].sha, text: words }, { action: 'resume', run: 'A-paused', sha: of['A-paused'].sha }])
      assert.equal((await post({ ...of['A-ask'], text: 'y'.repeat(70_000) }))[0], 400)
      assert.equal((await post('{"x":"' + 'y'.repeat(5000) + '"}', { path: '/api/stop' }))[0], 400)
      assert.equal(acted.length, 2)
    })
  })
})

test('two clicks on one run: one is carried out, the other refused; a failed one says why and can be clicked again', async () => {
  await withHome(async ({ home }) => {
    let release, ran = 0
    const act = () => new Promise((resolve) => { ran++; release = resolve })
    await withActing(waitingRuns(home), async ({ post, decisions }) => {
      const d = (await decisions())['A-spec']
      const first = post(d)
      while (!release) await new Promise((r) => setTimeout(r, 10))
      const [code, second] = await post(d)
      assert.deepEqual([code, second.error, ran], [409, 'Another click on this run is being carried out, so nothing was done.', 1])
      release({ ok: false, text: 'the start failed' })
      assert.deepEqual(await first, [409, { error: 'the start failed' }])
      release = null
      const again = post(d)
      while (!release) await new Promise((r) => setTimeout(r, 10))
      release({ ok: true, text: 'started' })
      assert.deepEqual(await again, [200, { text: 'started' }])
    }, { act })
  })
})

test('a secret line that never arrives refuses after the wait, and a decision that throws is said and can be clicked again', async () => {
  await withHome(async ({ home }) => {
    const store = waitingRuns(home)
    const body = { run: 'A-spec', action: 'approve', sha: SPEC_SHA }
    await withActing(store, async ({ post, acted }) => {
      assert.equal((await post(body))[0], 403) // the server waits 5 s for the line
      assert.deepEqual(acted, [])
    }, { secret: new Promise(() => {}) })
    let ran = 0
    await withActing(store, async ({ post }) => {
      assert.deepEqual(await post(body), [500, { error: 'Something went wrong in Ardhan. Check the run before you try again.' }])
      assert.deepEqual(await post(body), [200, { text: 'started' }])
    }, { act: async () => { if (!ran++) throw new Error('boom'); return { ok: true, text: 'started' } } })
  })
})

test('simultaneous ship clicks on two boards of one store: one is carried out, the other refused', async () => {
  await withHome(async ({ home }) => {
    const store = waitingRuns(home)
    let release, ran = 0
    const act = () => new Promise((resolve) => { ran++; release = resolve })
    await withActing(store, async (one) => {
      await withActing(store, async (two) => {
        const d = (await one.decisions())['A-ship']
        const clicks = [one.post(d), two.post(d)]
        const refused = await Promise.race(clicks) // the other one waits in `act`
        assert.deepEqual(refused, [409, { error: 'Another click on this run is being carried out, so nothing was done.' }])
        release({ ok: true, text: 'shipped' })
        assert.deepEqual((await Promise.all(clicks)).map(([code]) => code).sort(), [200, 409])
        assert.equal(ran, 1)
      }, { act })
    }, { act })
  })
})

test('/api/stop: only this page, only pause or cancel of a run that exists; it needs no secret', async () => {
  await withHome(async ({ home }) => {
    const store = waitingRuns(home)
    const acted = []
    await withActing(store, async ({ post }) => {
      const stop = (body, o) => post(body, { path: '/api/stop', key: null, ...o })
      assert.equal((await stop({ run: 'A-paused', action: 'cancel' }, { origin: 'https://evil.example' }))[0], 403)
      for (const bad of [{ run: 'A-paused', action: 'resume' }, { run: 'A-paused', action: 'ship' }, { run: 'A-no', action: 'cancel' }, { run: ['A-paused'], action: 'cancel' }, { run: '../A-paused', action: 'cancel' }, {}]) assert.equal((await stop(bad))[0], 400, JSON.stringify(bad))
      assert.deepEqual(acted, [])
      assert.deepEqual(await stop({ run: 'A-paused', action: 'cancel', extra: 1 }), [200, { text: 'said' }])
      assert.deepEqual(await stop({ run: 'A-paused', action: 'pause' }), [409, { error: 'said' }])
      assert.deepEqual(acted, [{ action: 'cancel', run: 'A-paused' }, { action: 'pause', run: 'A-paused' }])
    }, { act: async (d) => { acted.push(d); return { ok: d.action === 'cancel', text: 'said' } } })
  })
})
