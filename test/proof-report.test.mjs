// `ardhan proof-report`: manifest → offline report, MR section and per-flow videos. The CLI runs in-process (main) on a temp ARDHAN_HOME.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, symlinkSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import vm from 'node:vm'
import { main } from '../bin/ardhan.mjs'
import { Store, newRun } from '../src/store.js'
import { nodeRunner } from '../src/proc.js'
import { createHash } from 'node:crypto'
import { proofReport, proofDir, checkManifest, redact, matchReport, canonicalManifest, writeSecurity, SCRIPT_SHA256 } from '../src/proof-report.js'
import { securityRows, securityTable } from '../src/security-checks.js'
import { mrBody } from '../src/forge.js'
import { clearHostEnv, NO_HERMES } from './host-env.mjs'

const tmp = (p) => mkdtempSync(join(tmpdir(), p))
// A file symlink needs a privilege some Windows accounts lack (EPERM): the caller skips that part, and says so.
const tryLink = (target, path, type) => { try { symlinkSync(target, path, type); return true } catch (e) { if (e.code === 'EPERM') return false; throw e } }
const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
const NO_FFMPEG = '/nonexistent/ardhan-ffmpeg'

/** Runs `fn` with a fresh ARDHAN_HOME holding one run (an MR and a ready head); env is put back after. */
async function withRun(fn, env = { ARDHAN_FFMPEG: NO_FFMPEG }) {
  const vars = { ARDHAN_HOME: tmp('ardhan-proof-home-'), ...env }
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  clearHostEnv()
  writeFileSync(join(vars.ARDHAN_HOME, 'config.json'), JSON.stringify({ host: 'claude-code', exe: { hermes: NO_HERMES }, style: { rtk: false } }))
  try {
    const store = new Store()
    const r = store.save(newRun(store, { sessionId: 's', repo: '/x', goal: 'g', name: 'PR-1' }))
    store.update(r.id, (x) => { x.mr = { url: 'https://git.example.com/g/p/-/merge_requests/7' }; x.ready = { head: 'abcdef1234567890' } })
    const dir = proofDir(r.id)
    mkdirSync(dir, { recursive: true })
    const cli = async (args) => { const lines = []; const code = await main(args, (s) => lines.push(s)); return { code, text: lines.join('\n') } }
    const manifest = (m) => { const f = join(vars.ARDHAN_HOME, 'm.json'); writeFileSync(f, JSON.stringify(m)); return f }
    return await fn({ id: r.id, dir, cli, manifest, report: (m) => cli(['proof-report', r.id, '--manifest', manifest(m)]) })
  } finally { for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v) }
}

const put = (dir, rel, body = 'png-bytes') => { const f = join(dir, rel); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, body); return f }
const kase = (o = {}) => ({ criterion: 'AC1 login works', surface: 'web UI', input: 'alice / <REDACTED>', expected: 'dashboard shows', actual: 'dashboard shown', status: 'pass', ...o })

test('AC4: writes index.html in the proof folder, prints its absolute path, exits 0; header, flows, cards, filter, dark style', async () => {
  await withRun(async ({ id, dir, report }) => {
    put(dir, 'screens/ok.png')
    put(dir, 'screens/bad.png')
    const r = await report({ flows: [
      { name: 'Login', cases: [kase({ media: [{ path: 'screens/ok.png', caption: 'dashboard' }] }), kase({ criterion: 'AC1b wrong password', status: 'fail', actual: '500', media: [{ path: 'screens/bad.png', caption: 'error' }] })] },
      { name: 'Export', cases: [kase({ criterion: 'AC2 csv', status: 'not-run', reason: 'no seed data' })] },
    ] })
    assert.equal(r.code, 0, r.text)
    const index = join(dir, 'index.html')
    assert.ok(r.text.split('\n').includes(`Report: ${index}`) && isAbsolute(index))
    const html = readFileSync(index, 'utf8')
    assert.match(html, new RegExp(`<dd>${id}</dd>`))
    assert.match(html, /href="https:\/\/git\.example\.com\/g\/p\/-\/merge_requests\/7"/)
    assert.match(html, /abcdef1234567890/)
    assert.match(html, /<dt>Date<\/dt><dd>\d{4}-\d\d-\d\d<\/dd>/)
    assert.match(html, /<strong>1<\/strong> pass \/ <strong>1<\/strong> fail \/ <strong>1<\/strong> not run/)
    assert.equal((html.match(/<details class="flow"/g) ?? []).length, 2)
    assert.equal((html.match(/<article class="case"/g) ?? []).length, 3)
    for (const status of ['pass', 'fail', 'not-run']) assert.match(html, new RegExp(`<span class="badge ${status}">${status}</span>`))
    for (const f of ['all', 'pass', 'fail', 'not-run']) assert.match(html, new RegExp(`<button type="button" data-filter="${f}" aria-pressed="(true|false)">`))
    assert.match(html, /prefers-color-scheme: dark/)
    assert.match(html, /<img src="screens\/ok\.png"/)
    assert.match(html, /no seed data/)
  })
})

test('AC4: only relative src, no <link>, no <script src>', async () => {
  await withRun(async ({ dir, report }) => {
    put(dir, 'a b/ok.png')
    await report({ flows: [{ name: 'F', cases: [kase({ media: [{ path: 'a b/ok.png' }] })] }] })
    const html = readFileSync(join(dir, 'index.html'), 'utf8')
    const srcs = [...html.matchAll(/\ssrc="([^"]*)"/g)].map((m) => m[1])
    assert.deepEqual(srcs, ['a%20b/ok.png'])
    assert.ok(!/^https?:|^\/\//.test(srcs[0]))
    assert.ok(!/<link\b/i.test(html))
    assert.ok(!/<script[^>]*\ssrc=/i.test(html))
  })
})

test('AC4: {"flows":[]} renders 0/0/0 and a "no cases" line', async () => {
  await withRun(async ({ dir, report }) => {
    const r = await report({ flows: [] })
    assert.equal(r.code, 0, r.text)
    const html = readFileSync(join(dir, 'index.html'), 'utf8')
    assert.match(html, /<strong>0<\/strong> pass \/ <strong>0<\/strong> fail \/ <strong>0<\/strong> not run/)
    assert.match(html, /no cases/)
    assert.match(readFileSync(join(dir, 'mr-section.md'), 'utf8'), /no cases/)
  })
})

test('AC4: without --manifest it makes and prints the proof folder', async () => {
  await withRun(async ({ id, dir, cli }) => {
    const r = await cli(['proof-report', id])
    assert.equal(r.code, 0)
    assert.ok(r.text.includes(`Proof folder: ${dir}`))
    assert.ok(!existsSync(join(dir, 'index.html')))
  })
})

test('AC4b: mr-section.md has the table, a details per flow, and only the media of mr:true and failed cases, one path per line', async () => {
  await withRun(async ({ dir, report }) => {
    for (const f of ['pass-plain.png', 'pass-mr.png', 'fail.png']) put(dir, `screens/${f}`)
    put(dir, 'api/denied.json', JSON.stringify({ status: 403, note: '<b>x</b>' }))
    put(dir, 'api/plain.json', JSON.stringify({ status: 200 }))
    const r = await report({ flows: [
      { name: 'Login | web', cases: [
        kase({ criterion: 'plain', media: [{ path: 'screens/pass-plain.png' }, { path: 'api/plain.json' }] }),
        kase({ criterion: 'refused auth', mr: true, media: [{ path: 'screens/pass-mr.png', caption: 'refused' }, { path: 'api/denied.json' }] }),
        kase({ criterion: 'broken', status: 'fail', media: [{ path: 'screens/fail.png' }] }),
      ] },
      { name: 'Export', cases: [kase({ criterion: 'csv', status: 'not-run', reason: 'no data' })] },
    ] })
    const mr = join(dir, 'mr-section.md')
    assert.equal(r.code, 0, r.text)
    assert.ok(r.text.split('\n').includes(`MR section: ${mr}`))
    const md = readFileSync(mr, 'utf8')
    assert.match(md, /\| Flow \| Pass \| Fail \| Not run \|\n\| --- \| --- \| --- \| --- \|\n\| Login \\\| web \| 2 \| 1 \| 0 \|\n\| Export \| 0 \| 0 \| 1 \|/)
    assert.equal((md.match(/^<details>$/gm) ?? []).length, 2) // a flow each
    const lines = md.split('\n')
    assert.ok(lines.includes('screens/pass-mr.png') && lines.includes('screens/fail.png'))
    assert.ok(!md.includes('pass-plain.png') && !md.includes('plain.json'))
    assert.match(md, /<details><summary>api\/denied\.json<\/summary><pre>[^]*&lt;b&gt;x&lt;\/b&gt;[^]*<\/pre><\/details>/)
    assert.ok(!md.includes('<b>x</b>'))
  })
})

test('AC5: strings and JSON bodies come out escaped: <img onerror> and </script> never raw', async () => {
  await withRun(async ({ dir, report }) => {
    put(dir, 'r.json', JSON.stringify({ msg: '<img src=x onerror=alert(1)>', end: '</script><script>alert(2)</script>' }))
    const evil = '<img src=x onerror=alert(1)></script><script>alert(3)</script>'
    const r = await report({ flows: [{ name: evil, cases: [kase({ criterion: evil, surface: evil, input: evil, expected: evil, actual: evil, reason: evil, status: 'fail', media: [{ path: 'r.json', caption: evil }] })] }] })
    assert.equal(r.code, 0, r.text)
    for (const file of ['index.html', 'mr-section.md']) {
      const out = readFileSync(join(dir, file), 'utf8')
      assert.ok(!out.includes('<img src=x'), file)
      assert.ok(!out.includes('<script>alert'), file)
      assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), file)
      assert.equal((out.match(/<\/script>/g) ?? []).length, file === 'index.html' ? 1 : 0, file) // index.html: only its own closing tag
    }
  })
})

test('AC5: a media path outside the proof folder or missing exits non-zero, names the path and writes no index.html', async (t) => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const outside = tmp('ardhan-outside-')
    writeFileSync(join(outside, 'x.png'), 'png')
    writeFileSync(join(dir, '..', 'x.png'), 'png') // `../x.png` exists, one level up
    const linked = tryLink(join(outside, 'x.png'), join(dir, 'link.png'))
    if (!linked) t.diagnostic('file symlink not allowed here (EPERM): link.png case not run')
    for (const bad of ['../x.png', join(outside, 'x.png'), ...(linked ? ['link.png'] : []), 'missing.png']) {
      const f = manifest({ flows: [{ name: 'F', cases: [kase({ media: [{ path: bad }] })] }] })
      await assert.rejects(cli(['proof-report', id, '--manifest', f]), (e) => e.message.includes(bad), bad)
      assert.ok(!existsSync(join(dir, 'index.html')), bad)
      assert.ok(!existsSync(join(dir, 'mr-section.md')), bad)
    }
  })
})

const proofLock = (id) => join(process.env.ARDHAN_HOME, 'locks', `${id}.proof.lock`)
const okFlow = { flows: [{ name: 'F', cases: [kase()] }] }

test('AC6: a proof folder another live process is writing is refused, naming the folder and the pid, and its files stay as they are', async () => {
  await withRun(async ({ id, dir, cli, manifest }) => {
    const files = { 'index.html': 'old index', 'mr-section.md': 'old section', 'manifest.json': '{"keep":"me"}' }
    for (const [name, body] of Object.entries(files)) put(dir, name, body)
    mkdirSync(join(process.env.ARDHAN_HOME, 'locks'), { recursive: true })
    writeFileSync(proofLock(id), String(process.pid)) // this runner is alive: it is the other writer
    await assert.rejects(cli(['proof-report', id, '--manifest', manifest(okFlow)]), (e) => e.message.includes(dir) && e.message.includes(`pid ${process.pid}`))
    for (const [name, body] of Object.entries(files)) assert.equal(readFileSync(join(dir, name), 'utf8'), body, name)
    assert.equal(readFileSync(proofLock(id), 'utf8'), String(process.pid), 'the holder keeps its lock')
  })
})

test('AC6: a proof lock left by a dead pid is taken over, and let go after the report', async () => {
  await withRun(async ({ id, dir, report }) => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid // a child that has exited
    mkdirSync(join(process.env.ARDHAN_HOME, 'locks'), { recursive: true })
    writeFileSync(proofLock(id), String(dead))
    const r = await report(okFlow)
    assert.equal(r.code, 0, r.text)
    assert.ok(existsSync(join(dir, 'index.html')))
    assert.equal(existsSync(proofLock(id)), false)
  })
})

test('AC6: after a successful report and after a refused manifest, the next proof-report runs', async () => {
  await withRun(async ({ id, dir, report }) => {
    assert.equal((await report(okFlow)).code, 0)
    assert.equal((await report(okFlow)).code, 0)
    await assert.rejects(report({ flows: [{ name: 'F', cases: [kase({ media: [{ path: 'missing.png' }] })] }] }), /missing\.png/)
    assert.equal(existsSync(proofLock(id)), false, 'a refused manifest lets the lock go')
    assert.equal((await report(okFlow)).code, 0)
    assert.ok(existsSync(join(dir, 'index.html')))
  })
})

test('AC5: a step image or recording outside the proof folder is refused too', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    writeFileSync(join(dir, '..', 'y.png'), 'png')
    for (const flow of [{ steps: [{ image: '../y.png', caption: 'c' }] }, { recording: '../y.png' }]) {
      await assert.rejects(cli(['proof-report', id, '--manifest', manifest({ flows: [{ name: 'F', ...flow, cases: [] }] })]), /\.\.\/y\.png/)
    }
    assert.ok(!existsSync(join(dir, 'index.html')))
  })
})

test('AC5: a bearer token or a password, token or secret value is refused, naming the case and field; <REDACTED> passes', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    const refused = async (m, field) => {
      await assert.rejects(run(m), (e) => e.message.includes('AC9 login') && e.message.includes(field) && !/hunter2|abc123def456ghi/.test(e.message), field)
      assert.ok(!existsSync(join(dir, 'index.html')))
    }
    await refused(flow({ input: 'curl -H "Authorization: Bearer abc123def456ghi" /api' }), 'input')
    await refused(flow({ actual: '{"password":"hunter2"}' }), 'actual')
    await refused(flow({ expected: 'token=abc123def456ghi' }), 'expected')
    await refused(flow({ reason: 'secret: hunter2' }), 'reason')
    put(dir, 'req.json', JSON.stringify({ user: { name: 'a', password: 'hunter2' } }))
    await refused(flow({ media: [{ path: 'req.json' }] }), 'user')
    put(dir, 'req2.json', JSON.stringify({ headers: { note: 'Bearer abc123def456ghi' } }))
    await refused(flow({ media: [{ path: 'req2.json' }] }), 'req2.json')
    // the same fields set to <REDACTED> go through
    put(dir, 'ok.json', JSON.stringify({ user: { name: 'a', password: '<REDACTED>', token: '<REDACTED>', secret: '<REDACTED>' }, headers: { Authorization: 'Bearer <REDACTED>' } }))
    const ok = await run(flow({ input: 'Authorization: Bearer <REDACTED>', actual: '{"password":"<REDACTED>"} token: <REDACTED>', media: [{ path: 'ok.json' }] }))
    assert.equal(ok.code, 0, ok.text)
    assert.ok(existsSync(join(dir, 'index.html')))
  })
})

test('AC6: ARDHAN_FFMPEG set to a missing binary still writes the report and says "video skipped: ffmpeg not found", exit 0', async () => {
  await withRun(async ({ dir, report }) => {
    put(dir, 'steps/1.png')
    const r = await report({ flows: [{ name: 'Login', steps: [{ image: 'steps/1.png', caption: 'open' }], cases: [kase()] }] })
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /video skipped: ffmpeg not found/)
    const html = readFileSync(join(dir, 'index.html'), 'utf8')
    assert.match(html, /video skipped: ffmpeg not found/)
    assert.ok(!html.includes('<video'))
    assert.ok(!existsSync(join(dir, 'video')))
  })
})

// ffmpeg's own pictures: a real PNG and a real webm (a missing libvpx skips the recording test)
const ff = (...args) => spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' })
const probe = (file) => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout)
const png = (dir, rel, color) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); assert.equal(ff('-f', 'lavfi', '-i', `color=c=${color}:s=320x240`, '-frames:v', '1', join(dir, rel)).status, 0) }

test('AC6: two step screenshots make video/<flow>.mp4 (≥ 2 × the step seconds, captions from a textfile, none in argv) and a .gif; the page shows a <video>', { skip: !HAVE_FFMPEG && 'ffmpeg/ffprobe not on PATH' }, async () => {
  await withRun(async ({ dir, manifest }) => {
    png(dir, 'steps/1.png', 'blue')
    png(dir, 'steps/2.png', 'green')
    const caps = ['Open the login page', 'Submit the form']
    const seen = []
    const run = nodeRunner()
    const spy = (argv, opts) => { seen.push(argv); return run(argv, opts) }
    const m = { flows: [{ name: 'Login flow', steps: caps.map((caption, i) => ({ image: `steps/${i + 1}.png`, caption })), cases: [kase()] }] }
    const r = await proofReport({ manifest: m, dir, header: { id: 'PR-1', date: '2026-01-01' }, run: spy, stepSeconds: 1 })
    assert.deepEqual(r.notes, [])
    assert.ok(probe(join(dir, 'video/login-flow.mp4')) >= 2, 'mp4 is at least 2 x 1 s')
    assert.ok(existsSync(join(dir, 'video/login-flow.gif')))
    assert.ok(seen.some((a) => a.some((w) => /textfile=cap0-0\.txt/.test(w))))
    assert.ok(!seen.flat().some((w) => caps.some((c) => w.includes(c))), 'no caption text in argv')
    const html = readFileSync(r.index, 'utf8')
    assert.match(html, /<video controls preload="metadata" src="video\/login-flow\.mp4"><\/video>/)
    const md = readFileSync(r.mrSection, 'utf8').split('\n')
    assert.ok(md.includes('video/login-flow.gif') && md.includes('video/login-flow.mp4'))
  }, { ARDHAN_FFMPEG: '' })
})

test('AC6: through the CLI with the default step seconds', { skip: !HAVE_FFMPEG && 'ffmpeg/ffprobe not on PATH' }, async () => {
  await withRun(async ({ dir, report }) => {
    png(dir, 'steps/1.png', 'blue')
    png(dir, 'steps/2.png', 'green')
    const r = await report({ flows: [{ name: 'Login', steps: [{ image: 'steps/1.png', caption: 'a' }, { image: 'steps/2.png', caption: 'b' }], cases: [kase()] }] })
    assert.equal(r.code, 0, r.text)
    assert.ok(!r.text.includes('skipped'), r.text)
    assert.ok(probe(join(dir, 'video/login.mp4')) >= 4)
  }, { ARDHAN_FFMPEG: '' }) // empty: the default `ffmpeg`
})

test('AC6: a flow with a recording gets its MP4 from the recording, not from its steps', { skip: !HAVE_FFMPEG && 'ffmpeg/ffprobe not on PATH' }, async (t) => {
  await withRun(async ({ dir }) => {
    png(dir, 'steps/1.png', 'blue')
    png(dir, 'steps/2.png', 'green')
    mkdirSync(join(dir, 'rec'), { recursive: true })
    const rec = ff('-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=10', '-c:v', 'libvpx', join(dir, 'rec/login.webm'))
    if (rec.status !== 0) return t.skip(`ffmpeg cannot make a webm here: ${rec.stderr.trim().split('\n').pop()}`)
    const m = { flows: [{ name: 'Login', recording: 'rec/login.webm', steps: [{ at: 0, image: 'steps/1.png', caption: 'a' }, { at: 1, image: 'steps/2.png', caption: 'b' }], cases: [kase()] }] }
    const r = await proofReport({ manifest: m, dir, header: { id: 'PR-1', date: '2026-01-01' }, run: nodeRunner(), stepSeconds: 1 })
    assert.deepEqual(r.notes, [])
    const d = probe(join(dir, 'video/login.mp4'))
    assert.ok(d > 2.5 && d < 3.5, `mp4 follows the 3 s recording, not the 2 s of steps (got ${d})`)
    assert.ok(existsSync(join(dir, 'video/login.gif')))
  }, { ARDHAN_FFMPEG: '' })
})

test('per-AC video: each case video gets its own MP4 and GIF, shown in its case and in the MR; one over 60 s is cut, with a note', { skip: !HAVE_FFMPEG && 'ffmpeg/ffprobe not on PATH' }, async (t) => {
  await withRun(async ({ dir }) => {
    png(dir, 'ev/ac1.png', 'blue')
    for (const [name, secs] of [['ac1', 3], ['ac2', 65]]) {
      const rec = ff('-f', 'lavfi', '-i', `testsrc=duration=${secs}:size=160x120:rate=5`, '-c:v', 'libvpx', '-deadline', 'realtime', join(dir, `ev/${name}.webm`))
      if (rec.status !== 0) return t.skip(`ffmpeg cannot make a webm here: ${rec.stderr.trim().split('\n').pop()}`)
    }
    const m = { flows: [{ name: 'Menu', cases: [
      kase({ criterion: 'AC1', media: [{ path: 'ev/ac1.png', caption: 'shot' }, { path: 'ev/ac1.webm', caption: 'tap the menu' }] }),
      kase({ criterion: 'AC2', media: [{ path: 'ev/ac2.webm', caption: 'open each group' }] }),
    ] }] }
    const r = await proofReport({ manifest: m, dir, header: { id: 'PR-1', date: '2026-01-01' }, run: nodeRunner() })
    assert.deepEqual(r.notes, ['AC2 video cut at 60 s (it ran 65 s): film less in one clip, under 60 s'])
    const short = probe(join(dir, 'video/ac1-tap-the-menu.mp4'))
    const cut = probe(join(dir, 'video/ac2-open-each-group.mp4'))
    assert.ok(short > 2.5 && short < 3.5, `AC1 keeps its 3 s (got ${short})`)
    assert.ok(cut > 59 && cut <= 60.5, `AC2 is cut at 60 s (got ${cut})`)
    assert.ok(existsSync(join(dir, 'video/ac1-tap-the-menu.gif')) && existsSync(join(dir, 'video/ac2-open-each-group.gif')))
    const html = readFileSync(r.index, 'utf8')
    const ac1 = html.slice(html.indexOf('<h3>AC1'), html.indexOf('</article>', html.indexOf('<h3>AC1')))
    assert.match(ac1, /<figure><video controls preload="metadata" src="video\/ac1-tap-the-menu\.mp4"><\/video><figcaption>tap the menu<\/figcaption><\/figure>/)
    assert.ok(ac1.indexOf('<video') < ac1.indexOf('<img'), 'the clip comes before the screenshot')
    const md = readFileSync(r.mrSection, 'utf8').split('\n')
    for (const f of ['video/ac1-tap-the-menu.gif', 'video/ac1-tap-the-menu.mp4', 'video/ac2-open-each-group.gif', 'video/ac2-open-each-group.mp4']) assert.ok(md.includes(f), f)
    assert.ok(!md.includes('ev/ac1.png'), 'a passing case without mr: true shows its clip only, not its screenshot')
    const named = await proofReport({ manifest: { flows: [{ name: 'Menu', cases: [kase({ criterion: 'AC1', media: [{ path: 'ev/ac1.webm', caption: 'open all eight groups then swipe it now ok' }] })] }] }, dir, header: { id: 'PR-1', date: '2026-01-01' }, run: nodeRunner() })
    assert.ok(readFileSync(named.mrSection, 'utf8').split('\n').includes('video/ac1-open-all-eight-groups-then-swipe-it.mp4'), 'a name cut at 40 characters ends on a word, not a dash')
  }, { ARDHAN_FFMPEG: '' })
})

// ---------------------------------------------------------------- repair round 2

const SECURITY = { head: 'abcdef1234567890', base: 'b'.repeat(40), checks: securityRows([], ['dependency check: not checked (<img src=x> no answer)'], { 'SEC-SECRET': 2 }), reviewer: { head: 'abcdef1234567890', result: 'not-needed' } }
const tableRows = (html) => [...(html.match(/<tbody>([^]*?)<\/tbody>/)?.[1] ?? '').matchAll(/<tr><th scope="row">([^]*?)<\/th><td>([^]*?)<\/td><td>([^]*?)<\/td><\/tr>/g)].map((m) => m.slice(1))

test('the proof page written by hand shows the same security rows as the MR description, and the MR section repeats no table', async () => {
  await withRun(async ({ id, dir, report }) => {
    const store = new Store()
    store.update(id, (x) => { x.security = SECURITY })
    await report({ flows: [{ name: 'F', cases: [kase()] }] })
    const rows = tableRows(readFileSync(join(dir, 'index.html'), 'utf8'))
    assert.equal(rows.length, 6)
    assert.deepEqual(rows[0], ['No secret in the code (SEC-SECRET)', 'passed', 'read the added lines of 2 files since bbbbbbbb, at abcdef12'])
    assert.equal(rows[4][2], '&lt;img src=x&gt; no answer; since bbbbbbbb, at abcdef12')
    const body = mrBody(store.get(id), { final: true })
    for (const [check, result] of rows) assert.ok(body.includes(`| ${check.replace('[', '\\[')} | ${result} |`), check)
    assert.ok(!readFileSync(join(dir, 'mr-section.md'), 'utf8').includes('SEC-SECRET'))
  })
})

test('a run with no security record gets a proof page with no security table', async () => {
  await withRun(async ({ dir, report }) => {
    await report({ flows: [{ name: 'F', cases: [kase()] }] })
    assert.ok(!/Security checks|<table/.test(readFileSync(join(dir, 'index.html'), 'utf8')))
  })
})

// ---------------------------------------------------------------- one file that proves several cases

/** The report of one flow of `cases` over real files, with a stub ffmpeg (`fail`: its encodes fail). */
async function shared(cases, { fail } = {}) {
  const dir = tmp('ardhan-proof-shared-')
  for (const f of ['ev/a.webm', 'ev/s.png', 'ev/f.webm', 'ev/f.png']) put(dir, f)
  const ffmpeg = fakeFfmpeg()
  const run = fail ? async (argv, opts) => (argv.includes('-i') ? { code: 1, stdout: '', stderr: 'bad input' } : ffmpeg.run(argv, opts)) : ffmpeg.run
  const r = await proofReport({ manifest: { flows: [{ name: 'F', cases }] }, dir, header, run, ffmpeg: 'ffmpeg' })
  const html = readFileSync(r.index, 'utf8')
  const card = (n) => html.split('<article').slice(1)[n].split('</article>')[0]
  const md = readFileSync(r.mrSection, 'utf8')
  const block = (id) => md.slice(md.indexOf(`**${id}**`)).split(/\n(?=\*\*|<\/details>\n)/)[0]
  return { r, html, md, card, block, encodes: ffmpeg.seen.filter((a) => a.includes('-i') && /\.webm$/.test(a[a.indexOf('-i') + 1])) }
}
const count = (text, re) => (text.match(re) ?? []).length
const webm = { path: 'ev/a.webm', caption: 'the menu slides' }

test('a video several cases name, however its path is written, is encoded once and shown once; the others name the case that shows it', async () => {
  const t = await shared([kase({ criterion: 'AC1', media: [webm] }), kase({ criterion: 'AC2', media: [{ path: './ev/a.webm', caption: 'it closes' }] }), kase({ criterion: 'AC3', media: [webm, webm] })])
  assert.equal(t.encodes.length, 1)
  assert.equal(count(t.html, /<video /g), 1)
  assert.match(t.card(0), /<video /)
  assert.match(t.card(1), /<p class="note">Shown in AC1: it closes<\/p>/)
  assert.equal(count(t.card(2), /Shown in AC1/g), 1)
  assert.equal(count(t.md, /^video\/[^\n]*\.gif$/gm), 1)
  assert.equal(count(t.md, /^video\/[^\n]*\.mp4$/gm), 1)
  assert.match(t.block('AC2'), /it closes\n\nShown in AC1\./)
  assert.match(t.block('AC3'), /Shown in AC1\./)
})

test('a shared file is shown at the first case of the MR section, not at an earlier one the section leaves out', async () => {
  const still = { path: 'ev/s.png', caption: 'the error' }
  const t = await shared([kase({ criterion: 'AC1', media: [still] }), kase({ criterion: 'AC2', mr: true, media: [still] }), kase({ criterion: 'AC3', mr: true, media: [still] })])
  assert.doesNotMatch(t.md, /\*\*AC1\*\*/)
  assert.match(t.block('AC2'), /\]\(\nev\/s\.png\n\)/)
  assert.match(t.block('AC3'), /Shown in AC2\./)
  assert.equal(count(t.md, /^ev\/s\.png$/gm), 1)
  assert.equal(count(t.html, /<img /g), 1, 'the report shows it at the first case')
})

test('a failed case shows a shared file itself, and a passed one before it points to it by its number', async () => {
  const still = { path: 'ev/s.png', caption: 'the error' }
  const t = await shared([kase({ criterion: 'AC1', mr: true, media: [still] }), kase({ criterion: 'AC1', input: 'send nothing', status: 'fail', media: [still] })])
  assert.doesNotMatch(t.card(0), /<img /)
  assert.match(t.card(0), /Shown in AC1 \(case 2\): the error</)
  assert.match(t.card(1), /<h3>AC1 \(case 2\) /)
  assert.match(t.card(1), /<img src="ev\/s\.png"/)
  assert.equal(count(t.md, /^ev\/s\.png$/gm), 1)
  assert.ok(t.md.indexOf('ev/s.png\n') > t.md.indexOf('**AC1 (case 2)**'), 'under the failed case')
})

test('two failed cases that share files: the first failed one shows each once, the other failed and passed cases name it', async () => {
  const media = [webm, { path: 'ev/s.png', caption: 'the error' }]
  const t = await shared([kase({ criterion: 'AC1', mr: true, media }), kase({ criterion: 'AC2', status: 'fail', media }), kase({ criterion: 'AC3', status: 'fail', media })])
  assert.equal(count(t.html, /<video |<img /g), 2)
  assert.match(t.card(1), /<video [^]*<img /)
  for (const n of [0, 2]) assert.equal(count(t.card(n), /Shown in AC2:/g), 2, `card ${n}`)
  for (const re of [/^video\/[^\n]*\.gif$/gm, /^video\/[^\n]*\.mp4$/gm, /^ev\/s\.png$/gm]) assert.equal(count(t.md, re), 1, String(re))
  assert.match(t.block('AC2'), /^ev\/s\.png$/m)
  assert.equal(count(t.block('AC3'), /Shown in AC2\./g), 2)
})

test('cases of one criterion with the same input are numbered in manifest order, on the owner and on its references', async () => {
  const still = { path: 'ev/s.png', caption: 'the error' }
  const same = (surface) => kase({ criterion: 'AC1', surface, mr: true, media: [still] })
  const t = await shared([same('web 390x844'), same('web 1400x900'), kase({ criterion: 'AC2', mr: true, media: [still] })])
  for (const n of [0, 1]) assert.ok(t.card(n).includes(`<h3>AC1 (case ${n + 1}) `), `card ${n}`)
  assert.match(t.card(2), /<h3>AC2 </, 'a criterion with one case keeps its plain id')
  for (const n of [1, 2]) assert.match(t.card(n), /Shown in AC1 \(case 1\):/)
  assert.deepEqual(t.md.match(/^\*\*.*\*\*/gm), ['**AC1 (case 1)**', '**AC1 (case 2)**', '**AC2**'])
  assert.equal(count(t.md, /^Shown in AC1 \(case 1\)\.$/gm), 2)
})

test('a shared video that cannot be encoded is reported once by each case that names it, and the report is written', async () => {
  const t = await shared([kase({ criterion: 'AC1', media: [webm] }), kase({ criterion: 'AC2', media: [webm, webm] })], { fail: true })
  for (const n of [0, 1]) assert.equal(count(t.card(n), /video skipped: ffmpeg failed: bad input/g), 1)
  for (const id of ['AC1', 'AC2']) assert.equal(count(t.block(id), /video skipped/g), 1, id)
  assert.doesNotMatch(t.html + t.md, /Shown in/)
  assert.deepEqual(t.r.notes, ['video skipped: ffmpeg failed: bad input'])
})

test('the MR section leaves the still of a passed filmed case out; a failed case keeps all its media', async () => {
  const both = (v, s) => [{ path: v, caption: 'clip' }, { path: s, caption: 'still' }]
  const cases = [kase({ criterion: 'AC1', mr: true, media: both('ev/a.webm', 'ev/s.png') }), kase({ criterion: 'AC2', status: 'fail', media: both('ev/f.webm', 'ev/f.png') })]
  const t = await shared(cases)
  assert.doesNotMatch(t.block('AC1'), /ev\/s\.png/)
  assert.match(t.block('AC1'), /^video\/ac1-clip\.gif$/m)
  assert.match(t.block('AC2'), /^video\/ac2-clip\.gif$/m)
  assert.match(t.block('AC2'), /^ev\/f\.png$/m)
  assert.equal(count(t.html, /<img /g), 2, 'the report keeps every still')
  const none = await shared(cases, { fail: true })
  assert.match(none.block('AC1'), /^ev\/s\.png$/m, 'no clip to show: the still is the picture that is left')
})

test('writeSecurity replaces the table of a written page, once, and does nothing when there is no page', async () => {
  const dir = tmp('ardhan-proof-sec-')
  writeSecurity(dir, securityTable(SECURITY, SECURITY.head)) // no page: nothing to do
  assert.ok(!existsSync(join(dir, 'index.html')))
  const { index } = await proofReport({ manifest: { flows: [] }, dir, header: { ...header, security: securityTable({ ...SECURITY, reviewer: undefined }, SECURITY.head) } })
  assert.equal(tableRows(readFileSync(index, 'utf8'))[5][1], 'not checked')
  writeSecurity(dir, [{ check: 'Security reviewer', result: 'passed', proof: "judged $& $' x" }])
  const html = readFileSync(index, 'utf8')
  assert.deepEqual(tableRows(html), [['Security reviewer', 'passed', 'judged $&amp; $&#39; x']])
  assert.equal(html.match(/Security checks<\/h2>/g).length, 1)
  assert.match(html, /do not prove that the change is secure/)
})

/** A stub for ffmpeg: says yes to -version and writes its last argument (the output file) in cwd. */
const fakeFfmpeg = () => { const seen = []; const run = async (argv, { cwd } = {}) => { seen.push(argv); if (!argv.includes('-version')) writeFileSync(join(cwd, argv.at(-1)), `out of ${argv.at(-1)}`); return { code: 0, stdout: '', stderr: '' } }; return { run, seen } }
const header = { id: 'PR-1', date: '2026-01-01' }

test('filter script: clicking Fail updates the live count (a top-level `var status` would hit window.status and silently do nothing)', async () => {
  await withRun(async ({ dir, report }) => {
    await report({ flows: [{ name: 'A', cases: [kase(), kase({ status: 'fail' })] }, { name: 'B', cases: [kase({ status: 'pass' })] }] })
    const script = readFileSync(join(dir, 'index.html'), 'utf8').match(/<script>([^]*?)<\/script>/)[1]
    const el = (o) => ({ hidden: false, dataset: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v }, addEventListener(_t, fn) { this.click = fn }, ...o })
    const buttons = ['all', 'pass', 'fail', 'not-run'].map((f) => el({ dataset: { filter: f } }))
    const cases = [el({ dataset: { status: 'pass' } }), el({ dataset: { status: 'fail' } }), el({ dataset: { status: 'pass' } })]
    const flows = [el({ cs: cases.slice(0, 2) }), el({ cs: cases.slice(2) })]
    flows.forEach((f) => { f.querySelectorAll = () => f.cs })
    const shown = el({ textContent: 'Showing 3 of 3 cases' })
    const sandbox = { document: { querySelectorAll: (q) => (q === '[data-filter]' ? buttons : q === '.case' ? cases : q === '.rec' ? [] : flows), getElementById: () => shown } }
    // like a browser's window: assigning `status` stores a string
    Object.defineProperty(sandbox, 'status', { configurable: true, get() { return this._status }, set(v) { this._status = String(v) } })
    vm.runInNewContext(script, sandbox)
    buttons[2].click()
    assert.equal(shown.textContent, 'Showing 1 of 3 cases')
    assert.equal(buttons[2].attrs['aria-pressed'], 'true')
    assert.equal(buttons[0].attrs['aria-pressed'], 'false')
    assert.deepEqual(flows.map((f) => f.hidden), [false, true])
  })
})

test('AC6: flows named Login-3, Login and Login get three different video paths', async () => {
  await withRun(async ({ dir }) => {
    put(dir, 's.png')
    const flow = (name) => ({ name, steps: [{ image: 's.png', caption: 'c' }], cases: [kase()] })
    const { run } = fakeFfmpeg()
    const r = await proofReport({ manifest: { flows: [flow('Login-3'), flow('Login'), flow('Login')] }, dir, header, run, ffmpeg: 'ffmpeg' })
    const html = readFileSync(r.index, 'utf8')
    const srcs = [...html.matchAll(/<video[^>]* src="([^"]+)"/g)].map((x) => x[1])
    assert.equal(srcs.length, 3)
    assert.equal(new Set(srcs).size, 3, srcs.join(' '))
    const gifs = readFileSync(r.mrSection, 'utf8').split('\n').filter((l) => /^video\/.*\.gif$/.test(l))
    assert.equal(new Set(gifs).size, 3, gifs.join(' '))
    for (const rel of [...srcs, ...gifs]) assert.ok(existsSync(join(dir, rel)), rel)
  })
})

test('AC6: the GIF never scales a narrow (phone) video up and uses a diff palette, so a long flow encodes within the timeout', async () => {
  await withRun(async ({ dir }) => {
    put(dir, 's.png')
    const { run, seen } = fakeFfmpeg()
    await proofReport({ manifest: { flows: [{ name: 'Phone', steps: [{ image: 's.png', caption: 'c' }], cases: [kase()] }] }, dir, header, run, ffmpeg: 'ffmpeg' })
    const gif = seen.find((a) => a.at(-1).endsWith('.gif'))
    const vf = gif[gif.indexOf('-vf') + 1]
    assert.match(vf, /scale='min\(640,iw\)':-2/)
    assert.match(vf, /palettegen=stats_mode=diff/)
    assert.match(vf, /paletteuse=[^,]*diff_mode=rectangle/)
  })
})

test('AC6: a screenshot named video/login.gif is never overwritten by the Login flow video', async () => {
  await withRun(async ({ dir }) => {
    put(dir, 'video/login.gif', 'my screenshot')
    put(dir, 'video/login.mp4', 'my recording')
    const { run } = fakeFfmpeg()
    const m = { flows: [{ name: 'Login', steps: [{ image: 'video/login.gif', caption: 'c' }], cases: [kase()] }, { name: 'Other', recording: 'video/login.mp4', cases: [] }] }
    const r = await proofReport({ manifest: m, dir, header, run, ffmpeg: 'ffmpeg' })
    assert.equal(readFileSync(join(dir, 'video/login.gif'), 'utf8'), 'my screenshot')
    assert.equal(readFileSync(join(dir, 'video/login.mp4'), 'utf8'), 'my recording')
    assert.match(readFileSync(r.index, 'utf8'), /<video [^>]*src="video\/login-1\.mp4"/)
    assert.equal(readFileSync(join(dir, 'video/login-1.gif'), 'utf8').startsWith('out of'), true)
  })
})

test('AC6: a symlinked video folder is refused and nothing is written through it; a link at a video file is replaced, not followed', async (t) => {
  await withRun(async ({ dir }) => {
    const outside = tmp('ardhan-outside-')
    put(dir, 's.png')
    assert.ok(tryLink(outside, join(dir, 'video'), 'junction')) // a junction needs no privilege on Windows and is a link to lstat
    const { run } = fakeFfmpeg()
    const m = { flows: [{ name: 'Login', steps: [{ image: 's.png', caption: 'c' }], cases: [kase()] }] }
    await assert.rejects(proofReport({ manifest: m, dir, header, run, ffmpeg: 'ffmpeg' }), /video.*symlink/)
    assert.ok(!existsSync(join(outside, 'login.mp4')) && !existsSync(join(dir, 'index.html')))
  })
  await withRun(async ({ dir }) => {
    const outside = join(tmp('ardhan-outside-'), 'victim.mp4')
    writeFileSync(outside, 'victim')
    put(dir, 's.png')
    mkdirSync(join(dir, 'video'))
    if (!tryLink(outside, join(dir, 'video/login.mp4'))) return t.diagnostic('file symlink not allowed here (EPERM): linked video file case not run')
    const { run } = fakeFfmpeg()
    await proofReport({ manifest: { flows: [{ name: 'Login', steps: [{ image: 's.png', caption: 'c' }], cases: [kase()] }] }, dir, header, run, ffmpeg: 'ffmpeg' })
    assert.equal(readFileSync(outside, 'utf8'), 'victim')
    assert.ok(!lstatSync(join(dir, 'video/login.mp4')).isSymbolicLink())
  })
})

test('AC6: every ffmpeg input is limited to local files with a forced format; a playlist recording or step is refused', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    put(dir, 's.png')
    put(dir, 'rec.webm', 'x')
    const { run, seen } = fakeFfmpeg()
    await proofReport({ manifest: { flows: [{ name: 'A', recording: 'rec.webm', cases: [] }, { name: 'B', steps: [{ image: 's.png', caption: 'c' }], cases: [] }] }, dir, header, run, ffmpeg: 'ffmpeg' })
    const inputs = seen.filter((a) => a.includes('-i'))
    assert.ok(inputs.length >= 4)
    for (const a of inputs) {
      assert.equal(a[a.indexOf('-protocol_whitelist') + 1], 'file', a.join(' '))
      assert.ok(a.indexOf('-f') > -1 && a.indexOf('-f') < a.indexOf('-i'), `format forced before -i: ${a.join(' ')}`)
    }
    put(dir, 'list.m3u8', '#EXTM3U\nhttp://127.0.0.1:9/x.ts\n')
    await assert.rejects(cli(['proof-report', id, '--manifest', manifest({ flows: [{ name: 'F', recording: 'list.m3u8', cases: [] }] })]), /list\.m3u8/)
    await assert.rejects(cli(['proof-report', id, '--manifest', manifest({ flows: [{ name: 'F', steps: [{ image: 'list.m3u8', caption: 'c' }], cases: [] }] })]), /list\.m3u8/)
  })
})

test('AC6: a playlist or concat list renamed .webm/.png makes ffmpeg fetch nothing from the network', { skip: !HAVE_FFMPEG && 'ffmpeg/ffprobe not on PATH' }, async () => {
  let hits = 0
  const server = createServer((_q, res) => { hits++; res.end() })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${server.address().port}/x.ts`
  try {
    await withRun(async ({ dir }) => {
      put(dir, 'rec.webm', `#EXTM3U\n#EXTINF:1,\n${url}\n`)
      put(dir, 'cat.png', `ffconcat version 1.0\nfile '${url}'\n`)
      const m = { flows: [{ name: 'A', recording: 'rec.webm', cases: [] }, { name: 'B', steps: [{ image: 'cat.png', caption: 'c' }], cases: [] }] }
      const r = await proofReport({ manifest: m, dir, header, run: nodeRunner(), ffmpeg: 'ffmpeg' })
      assert.equal(hits, 0)
      assert.ok(existsSync(r.index))
      assert.equal(r.notes.length >= 1, true)
    }, { ARDHAN_FFMPEG: '' })
  } finally { server.close() }
})

test('AC5: a numeric token field and a short bearer value are refused; <REDACTED> still passes', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    put(dir, 'n.json', JSON.stringify({ session: { token: 123456 } }))
    await assert.rejects(run(flow({ media: [{ path: 'n.json' }] })), (e) => e.message.includes('AC9 login') && e.message.includes('token') && !e.message.includes('123456'))
    put(dir, 'o.json', JSON.stringify({ password: { value: 'x' } }))
    await assert.rejects(run(flow({ media: [{ path: 'o.json' }] })), /password/)
    await assert.rejects(run(flow({ input: 'Authorization: Bearer abc1234' })), (e) => e.message.includes('input') && !e.message.includes('abc1234'))
    put(dir, 'ok.json', JSON.stringify({ token: '<REDACTED>', secret: null, password: '' }))
    assert.equal((await run(flow({ media: [{ path: 'ok.json' }] }))).code, 0)
  })
})

test('AC5: refused-auth wording passes; a real token, password field and Bearer value are still refused', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    for (const text of ['missing token -> 401', 'invalid password shows an error', 'token: missing', 'password=invalid', 'secret: expired', 'token: 401 returned', 'password: "wrong"', 'password: too short', 'password: Field is required', 'token: Session expired', 'reset_token=used', 'token: missing', 'password: invalid', 'token: expired returns 401', 'Must be 8+ chars', 'The password field is required.', 'at least 8 characters', 'Basic auth is required', 'Token expired', 'JWT validation failed', 'The token expired.', 'Login fails with 401 when the token expired.', 'Refresh token rotated.', 'Token expired.', 'Basic authentication.', 'token rotation.', 'Basic abcdefghij', '{"password":["The password field is required."]}']) {
      const r = await run(flow({ input: text, expected: text, actual: text }))
      assert.equal(r.code, 0, `${text}: ${r.text}`)
    }
    for (const text of ['token=abc123def456ghi', 'password: hunter2', 'password: hunter2 ok', '{"password":["hunter2"]}', 'token: missing and password=hunter2', 'secret: 123456', 'password: no-way-123', 'password: no.way.123', 'token: 401-abc123', 'Authorization: Bearer abc123def456ghi']) {
      await assert.rejects(run(flow({ actual: text })), (e) => e.message.includes('AC9 login') && e.message.includes('actual') && !/hunter2|abc123def456ghi|123456/.test(e.message), text)
    }
    // a 422 validation body attached as JSON: sentences and arrays of sentences pass
    put(dir, '422.json', JSON.stringify({ errors: { password: ['The password field is required.', 'Too short'], token: 'Session expired' } }))
    assert.equal((await run(flow({ media: [{ path: '422.json' }] }))).code, 0)
    // a digit inside a sentence (min-length bounds case) passes as a JSON attachment, as it does as manifest text
    put(dir, '422-min.json', JSON.stringify({ password: ['The password must be at least 8 characters.'], token: 'Must be 8+ chars' }))
    assert.equal((await run(flow({ media: [{ path: '422-min.json' }], actual: 'The password must be at least 8 characters.' }))).code, 0)
    put(dir, 'arr.json', JSON.stringify({ password: ['hunter2'] }))
    await assert.rejects(run(flow({ media: [{ path: 'arr.json' }] })), /password/)
    put(dir, 'pw.json', JSON.stringify({ user: { password: 'hunter2' } }))
    await assert.rejects(run(flow({ media: [{ path: 'pw.json' }] })), /password/)
  })
})

test('AC3: a lowercase Basic user:pass and a long letters-only scheme value are refused, without the value in the message', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    const VALUE = /ajpaajpa|QWxpY2U6U2VjcmV0|abcdefghijklmnopqrstuvwx|ABCDEFGHIJKLMNOPQRSTUVWX/i
    // Basic ajpaajpa decodes to `j:Zj:Z`; QWxpY2U6U2VjcmV0 is `Alice:Secret`
    const texts = ['Basic ajpaajpa', 'basic ajpaajpa', 'Authorization: Basic ajpaajpa', 'Basic QWxpY2U6U2VjcmV0', 'Token abcdefghijklmnopqrstuvwx', 'Digest abcdefghijklmnopqrstuvwx', 'JWT abcdefghijklmnopqrstuvwx', 'ApiKey abcdefghijklmnopqrstuvwx', 'Basic abcdefghijklmnopqrstuvwx', 'token ABCDEFGHIJKLMNOPQRSTUVWX']
    for (const field of ['input', 'actual']) {
      for (const text of texts) {
        await assert.rejects(run(flow({ [field]: text })), (e) => e.message.includes('AC9 login') && e.message.includes(field) && !VALUE.test(e.message), `${field}: ${text}`)
      }
    }
    put(dir, 'basic.json', JSON.stringify({ header: 'Basic ajpaajpa' }))
    await assert.rejects(run(flow({ media: [{ path: 'basic.json' }] })), (e) => e.message.includes('header') && !VALUE.test(e.message))
    // a Basic value of 20+ characters is refused whatever it decodes to; a short prose word is not
    assert.equal((await run(flow({ actual: 'Basic authentication is required, Token expired' }))).code, 0)
  })
})

test('AC5: an auth scheme word before a token-like value is refused', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    const VALUE = /abc123def456|dXNlcjpwYXNzd29yZA|eyJhbGci|AbC123xyz789/
    const texts = ['Authorization: Basic dXNlcjpwYXNzd29yZA==', 'Digest abc123def456', 'ApiKey AbC123xyz789', 'Token abc123def456', 'jwt eyJhbGciOiJIUzI1NiJ9.e30.abc']
    for (const field of ['input', 'expected', 'actual', 'reason']) {
      for (const text of texts) {
        await assert.rejects(run(flow({ [field]: text })), (e) => e.message.includes('AC9 login') && e.message.includes(field) && !VALUE.test(e.message), `${field}: ${text}`)
      }
    }
    const bodies = [{ token: 'Token abc123def456' }, { access_token: 'Basic dXNlcjpwYXNzd29yZA==' }, { secret: 'jwt eyJhbGciOiJIUzI1NiJ9.e30.abc' }]
    for (const [i, body] of bodies.entries()) {
      put(dir, `s${i}.json`, JSON.stringify(body))
      const key = Object.keys(body)[0]
      await assert.rejects(run(flow({ media: [{ path: `s${i}.json` }] })), (e) => e.message.includes('AC9 login') && e.message.includes(key) && !VALUE.test(e.message), key)
    }
    // scheme words as prose pass
    for (const text of ['Basic auth is required', 'Token expired', 'JWT validation failed', 'Digest mismatch', 'Bearer <REDACTED>', 'Basic authentication.', 'Refresh token rotated.', 'The token expired.', 'token rotation.']) {
      assert.equal((await run(flow({ actual: text }))).code, 0, text)
    }
  })
})

// The `ardhan status` and `ardhan follow` text of run A-agent-ardhan-64, captured and pasted unedited (the refused attachment is gone: this stands in for it).
const STATUS_OUTPUT = [
  "✅ READY",
  "A-agent-ardhan-64 · Review rework phase 2: tester lane, screenshots for UI/UX, READY verifies proof, phase 1 follow-ups · step 30 of 30 (+3 repair) · 31m01s",
  "… 23 earlier steps done",
  "✔ 24 Repair round 3  Sonnet 5.5 · high  2m37s",
  "✔ 25 unit  1m22s",
  "✔ 26 Review  Opus 5.5 · high  1m02s",
  "✔ 27 Worktree + deps  0s",
  "✔ 28 Repair round 4  Sonnet 5.5 · high  26m51s",
  "✔ 29 unit  2m18s",
  "✔ 30 Review  Opus 5.5 · high  1m43s",
  "T1 merged",
  "T2 merged",
  "T3 merged",
  "T4 merged",
  "tokens: 1991105 new (out 329313), 26826240 cached",
  "Repairs 3 of 5 · next: repair",
  "Notes from the review",
  "- Production testers still share one persistent 'empty' cloud config folder (still open) (src/cli-agents.js)",
  "- Other default credential files under HOME are still readable by tester-launched apps (still open) (src/cli-agents.js)",
  "- Indented line after a non-case bullet or a ### heading is glued onto the previous case's expected text (src/store.js)",
  "- A peer reviewer's abort stores the tester's cases as not-run for good (src/engine.js)",
  "- The `pushed.diverged` ship text has no test (src/engine.js)",
  "MR: https://github.com/acme/agent-ardhan/pull/65",
  "You: approve marking the MR ready",
]
const FOLLOW_OUTPUT = [
  "[23:17] following A-agent-ardhan-64 · Review rework phase 2: tester lane, screenshots for UI/UX, READY verifies proof, phase 1 follow-ups · now: ready",
  "[23:17] ✔ Worktree + deps 0s",
  "[23:17] ✔ T1 Implement 7m34s",
  "[23:17] ✔ T2 Implement 4m32s",
  "[23:17] ✔ T2 unit 1m39s",
  "[23:17] ✔ T2 Review 44s",
  "[23:17] ✔ T1 unit 1m20s",
  "[23:17] ✔ T1 Review 52s",
  "[23:17] ✔ T3 Implement 16m24s",
  "[23:17] ✔ T3 unit 1m40s",
  "[23:17] ✔ T3 Review 2m24s",
  "[23:17] ✔ T4 Implement 2m30s",
  "[23:17] ✔ T4 unit 1m33s",
  "[23:17] ✔ T4 Review 23s",
  "[23:17] ✔ unit 1m34s",
  "[23:17] ✔ Review 4m40s",
  "[23:17] ✔ Cross-check 3m14s",
  "[23:17] ✖ Repair round 2 17m26s — repairer stopped",
  "[23:17] ✔ Worktree + deps 0s",
  "[23:17] ✔ Repair round 2 1m59s",
  "[23:17] ✔ unit 1m22s",
  "[23:17] ✔ Review 3m39s",
  "[23:17] ✔ Real test 18m16s",
  "[23:17] ✔ Real test 1m24s",
  "[23:17] ✔ Repair round 3 2m37s",
  "[23:17] ✔ unit 1m22s",
  "[23:17] ✔ Review 1m02s",
  "[23:17] ✔ Worktree + deps 0s",
  "[23:17] ✔ Repair round 4 26m51s",
  "[23:17] ✔ unit 2m18s",
  "[23:17] ✔ Review 1m43s",
  "[23:17] ✅ READY · 31m01s · 2.0M new tokens (+26.8M cached) · You: review, then approve the push. Real test: do it in the main chat that started this run.",
]

test('AC1-AC3: real status and follow output, token counts and scheme words as prose are accepted, as one string, line by line, in an attachment and in a case field', async () => {
  assert.equal(STATUS_OUTPUT.length, 24)
  assert.equal(FOLLOW_OUTPUT.length, 32)
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    const prose = ['input tokens=4096', 'max_tokens: 8192', 'token expired.', 'Basic authentication', 'the token usage', 'Token usage: 1.8M', 'token 12345678', 'JWT validation_failed_for_user', 'Basic authentication-required', 'ApiKey rotation_scheduled_today', 'Authorization: Basic <REDACTED>', 'tokens: 1,828,632 new', 'tokens: 1.8M, 26.8M cached', 'tokens: 12.',
      // a plain number is not a credential, at the 20-character boundary too; a header with no value does not take the next line as one
      'token 12345678901234567890', 'Token 1,234,567,890,123,456,789.', 'Authorization: Basic\nrequest accepted', 'Authorization: Bearer\nrequest accepted', 'Authorization: Bearer <REDACTED>', '{"Authorization":"Basic <REDACTED>"}']
    const html = () => readFileSync(join(dir, 'index.html'), 'utf8')
    const esc = (t) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
    const texts = [STATUS_OUTPUT.join('\n'), FOLLOW_OUTPUT.join('\n'), ...STATUS_OUTPUT, ...FOLLOW_OUTPUT, ...prose]
    // `status --json`: a key ending in `tokens` holding a number, or an object of numbers
    const body = { agents: [{ id: 'a1', tokens: { input: 3479833, output: 23441, cacheRead: 0 } }], tokens: 12, max_tokens: 8192 }
    for (const [i, text] of texts.entries()) {
      put(dir, 'out.json', JSON.stringify({ output: text }))
      const viaFile = await run(flow({ media: [{ path: 'out.json' }] }))
      assert.equal(viaFile.code, 0, `attachment ${i}: ${text}: ${viaFile.text}`)
      // the two whole outputs reach the page, every line of them: in the attachment as a JSON string, in the field as text
      if (i < 2) for (const line of text.split('\n')) assert.ok(html().includes(esc(JSON.stringify(line).slice(1, -1))), `attachment ${i} page: ${line}`)
      const viaField = await run(flow({ actual: text }))
      assert.equal(viaField.code, 0, `actual ${i}: ${text}: ${viaField.text}`)
      if (i < 2) assert.ok(html().includes(esc(text)), `actual ${i} page`)
    }
    put(dir, 'status.json', JSON.stringify(body))
    const r = await run(flow({ media: [{ path: 'status.json' }] }))
    assert.equal(r.code, 0, r.text)
    assert.ok(existsSync(join(dir, 'index.html')))
    assert.match(readFileSync(join(dir, 'index.html'), 'utf8'), /3479833/)
  })
})

test('AC2/AC4/AC6: a header value, a string or non-count token value and a secret-named field are refused, the message names the rule and never the value', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC9 login', ...c })] }] })
    const VALUE = /abcdefgh|abc123def456|123456|hunter2|abcdefg|34\.5/
    const SCHEME = 'an auth scheme value'
    const SECRET = 'a password, token or secret value'
    const texts = [
      ['Authorization: Basic abcdefghij', SCHEME], ['authorization: token abcdefgh', SCHEME], ['Authorization: Digest abcdefgh', SCHEME],
      ['PROXY-AUTHORIZATION: jwt abcdefgh', SCHEME], ['Proxy-Authorization: ApiKey abcdefghij', SCHEME],
      ['tokens: abc123def456', SECRET], ['secret: 123456', SECRET], ['token=123456', SECRET],
      // a value that only starts like a count; a quoted or marker-prefixed header value; a value led by a credential character
      ['tokens: 123456M=', SECRET], ['tokens: 12,34.5==', SECRET], ['max_tokens=123456abcdefgh', SECRET],
      ['Authorization: Bearer "abcdefgh"', SCHEME], ['Authorization: Basic <REDACTED>abcdefgh', SCHEME], ['authorization: bearer <REDACTED>abcdefgh', SCHEME],
      ['Token +abcdefg', SCHEME], ['Token /abcdefg', SCHEME], ['Token abcdefg=', SCHEME], ['request sent\nAuthorization: Basic abcdefghij\nrequest accepted', SCHEME],
    ]
    for (const [text, kind] of texts) {
      for (const field of ['actual', 'input']) {
        await assert.rejects(run(flow({ [field]: text })), (e) => e.message.includes('AC9 login') && e.message.includes(`field ${field}: it holds ${kind}`) && !VALUE.test(e.message), `${field}: ${text}`)
      }
    }
    // bare scheme words before a credential-shaped value stay refused
    for (const text of ['Basic abcdefghijklmnopqrstuvwx', 'Token abc123def456', 'ApiKey AbCdEfGhIj', 'Digest a1b2c3d4e5']) {
      await assert.rejects(run(flow({ actual: text })), (e) => e.message.includes(`field actual: it holds ${SCHEME}`), text)
    }
    const bodies = [{ tokens: 'abc123def456' }, { token: 123456 }, { secret: '123456' }, { tokens: { input: 12, output: 'abc123def456' } }, { tokens: [1, 2] }]
    for (const [i, body] of bodies.entries()) {
      put(dir, `t${i}.json`, JSON.stringify(body))
      const key = Object.keys(body)[0]
      await assert.rejects(run(flow({ media: [{ path: `t${i}.json` }] })), (e) => e.message.includes(`field ${key}: it holds `) && !VALUE.test(e.message), JSON.stringify(body))
    }
    // the same header as a JSON object: any value but <REDACTED> is refused, short, numeric or snake_case too
    const headers = ['Basic abcdefghij', 'Token 12345678', 'token abcdefgh', 'Digest validation_failed_for_user', 'Bearer "abcdefgh"', 'Basic <REDACTED>abcdefgh', ['Token 12345678'], ['Basic <REDACTED>', 'token abcdefgh'], ' Basic abcdefghij']
    for (const key of ['Authorization', 'authorization', 'Proxy-Authorization']) {
      for (const [i, h] of headers.entries()) {
        put(dir, `h${i}.json`, JSON.stringify({ headers: { [key]: h } }))
        await assert.rejects(run(flow({ media: [{ path: `h${i}.json` }] })), (e) => e.message.includes(`field ${key}: it holds ${SCHEME}`) && !VALUE.test(e.message) && !/validation_failed/.test(e.message), `${key}: ${h}`)
      }
    }
    put(dir, 'k.json', JSON.stringify({ token: 123456 }))
    await assert.rejects(run(flow({ media: [{ path: 'k.json' }] })), (e) => e.message.includes('it holds a field named password, token or secret'))
    assert.ok(!existsSync(join(dir, 'index.html')))
    put(dir, 'hok.json', JSON.stringify({ headers: { Authorization: 'Basic <REDACTED>', 'Proxy-Authorization': ['Token <REDACTED>', 'Bearer <REDACTED>'] } }))
    assert.equal((await run(flow({ media: [{ path: 'hok.json' }] }))).code, 0)
  })
})

// the check alone, no media: the manifest check that the engine runs on tester evidence too
const scanText = (actual) => checkManifest({ flows: [{ name: 'F', cases: [kase({ actual })] }] }, process.cwd())

test('AC2: an auth header is accepted only when its whole value is <REDACTED>; a value behind the marker is refused, as text and as a JSON header', async () => {
  await withRun(async ({ dir, cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const flow = (c) => ({ flows: [{ name: 'Auth', cases: [kase({ criterion: 'AC2 header', ...c })] }] })
    const VALUE = /dXNlcjpwYXNzd29yZA|6629fae4/
    const refusedTexts = ['Authorization: Basic <REDACTED> dXNlcjpwYXNzd29yZA==', 'Authorization: Digest <REDACTED> response="6629fae4"', 'Proxy-Authorization: Bearer <REDACTED> dXNlcjpwYXNzd29yZA==', 'Authorization: Basic <REDACTED>\tdXNlcjpwYXNzd29yZA==']
    for (const text of refusedTexts) {
      for (const field of ['actual', 'input']) {
        await assert.rejects(run(flow({ [field]: text })), (e) => e.message.includes(`field ${field}: it holds an auth scheme value`) && !VALUE.test(e.message), `${field}: ${text}`)
      }
      assert.throws(() => scanText(text), /auth scheme value/, text) // the same verdict from the engine's path
    }
    const refusedJson = ['Basic <REDACTED> dXNlcjpwYXNzd29yZA==', 'Digest <REDACTED> response="6629fae4"', ['Basic <REDACTED>', 'Digest <REDACTED> response="6629fae4"']]
    for (const [i, h] of refusedJson.entries()) {
      put(dir, `w${i}.json`, JSON.stringify({ headers: { Authorization: h } }))
      await assert.rejects(run(flow({ media: [{ path: `w${i}.json` }] })), (e) => e.message.includes('field Authorization: it holds an auth scheme value') && !VALUE.test(e.message), JSON.stringify(h))
    }
    const accepted = ['Authorization: Bearer <REDACTED>', 'Authorization: Basic <REDACTED>\nnext line', 'curl -H \'Authorization: Bearer <REDACTED>\' https://example.test/api', '{"Authorization":"Digest <REDACTED>","x":1}', 'tokens: 1828632 new (out 301172), 24032858 cached']
    for (const text of accepted) assert.equal((await run(flow({ actual: text }))).code, 0, text)
    put(dir, 'wok.json', JSON.stringify({ headers: { Authorization: 'Bearer <REDACTED>' } }))
    assert.equal((await run(flow({ media: [{ path: 'wok.json' }] }))).code, 0)
  })
})

test('redact: api_key and passwd values are redacted, a status word or count under them is left alone', () => {
  for (const [text, secret] of [['install failed: api_key=FAKEabc123 bad', 'FAKEabc123'], ['passwd: FAKEpw99', 'FAKEpw99'], ['API-KEY: FAKEk77', 'FAKEk77'], ['{"apikey":"FAKEk88"}', 'FAKEk88']]) {
    const r = redact(text)
    assert.doesNotMatch(r.value, new RegExp(secret), text)
    assert.ok(r.count >= 1, text)
    assert.throws(() => scanText(text), /secret|token|password/, text)
  }
  for (const text of ['token=FAKEtok1', 'password=FAKEp1', 'secret = FAKEsec77']) assert.doesNotMatch(redact(text).value, /FAKE/, text)
  for (const text of ['password: too short', 'token: 401', 'passwd: missing', 'api_key: invalid']) assert.deepEqual(redact(text), { value: text, count: 0 }, text)
})

test('AC2: redact and scan agree on a header: a value behind the marker is replaced whole and the result is accepted', () => {
  for (const text of ['Authorization: Basic <REDACTED> dXNlcjpwYXNzd29yZA==', 'Authorization: Digest <REDACTED> response="6629fae4"']) {
    const r = redact(text)
    assert.equal(r.count, 1)
    assert.doesNotMatch(r.value, /dXNlcjpwYXNzd29yZA|6629fae4/)
    assert.doesNotThrow(() => scanText(r.value), text)
  }
  const obj = redact({ headers: { Authorization: 'Basic <REDACTED> dXNlcjpwYXNzd29yZA==' } })
  assert.deepEqual(obj.value, { headers: { Authorization: '<REDACTED>' } })
  assert.equal(obj.count, 1)
  assert.deepEqual(redact('Authorization: Bearer <REDACTED>'), { value: 'Authorization: Bearer <REDACTED>', count: 0 })
  assert.deepEqual(redact('tokens: 1828632 new (out 301172), 24032858 cached'), { value: 'tokens: 1828632 new (out 301172), 24032858 cached', count: 0 })
})

test('AC2: more of the header value after the marker is refused, a comma too, as text and as a JSON header; an enclosing quote still closes it', () => {
  const R = '<REDACTED>'
  const scanCase = (extra) => checkManifest({ flows: [{ name: 'F', cases: [kase(extra)] }] }, process.cwd())
  const texts = [`Authorization: Digest ${R}, response="6629fae4"`, `Authorization: Digest ${R}, username="alice", response="6629fae4"`, `Authorization: Basic ${R}; dXNlcjpwYXNzd29yZA==`,
    `Authorization: Bearer ${R}) abcdefgh`, `curl -H 'Authorization: Digest ${R}, response="6629fae4"'`, `Authorization: Digest ${R}" response="6629fae4"`, `{"Authorization":"Digest ${R}, response=\\"6629fae4\\""}`]
  for (const t of texts) {
    assert.throws(() => scanCase({ actual: t }), /auth scheme value/, t)
    const r = redact(t)
    assert.doesNotMatch(r.value, /6629fae4|dXNlcjpwYXNzd29yZA|abcdefgh/, t)
    assert.doesNotThrow(() => scanCase({ actual: r.value }), t)
  }
  for (const h of [`Digest ${R}, response="6629fae4"`, `Bearer ${R}, x`, `Basic ${R} ; y`, [`Basic ${R}`, `Digest ${R}, response="6629fae4"`]]) {
    assert.throws(() => scanCase({ headers: { Authorization: h } }), /auth scheme value/, JSON.stringify(h))
    assert.doesNotMatch(JSON.stringify(redact({ headers: { Authorization: h } }).value), /6629fae4/)
  }
  for (const t of [`Authorization: Digest ${R}`, `curl -H 'Authorization: Digest ${R}' https://example.test`, `{"Authorization":"Digest ${R}","x":1}`, `"Authorization: Bearer ${R}"`, `Authorization: Bearer ${R}\nnext, line`]) assert.doesNotThrow(() => scanCase({ actual: t }), t)
})

test('AC2: redact removes the whole recognized header value before the generic scheme match: a Digest response goes with its username', () => {
  const R = '<REDACTED>'
  const scanCase = (extra) => checkManifest({ flows: [{ name: 'F', cases: [kase(extra)] }] }, process.cwd())
  const digest = 'username="alice", realm="api", response="6629fae4"'
  for (const t of [`Authorization: Digest ${digest}`, `curl -H 'Authorization: Digest ${digest}' https://example.test/api`, `{"Authorization":"Digest username=\\"alice\\", response=\\"6629fae4\\""}`, `line one\nProxy-Authorization: Digest ${digest}\nline three`]) {
    const r = redact(t)
    assert.ok(r.count >= 1, t)
    assert.doesNotMatch(r.value, /alice|6629fae4/, t)
    assert.doesNotThrow(() => scanCase({ actual: r.value }), t)
  }
  assert.equal(redact(`curl -H 'Authorization: Digest ${digest}' https://example.test/api`).value, `curl -H 'Authorization: Digest ${R}' https://example.test/api`)
  assert.equal(redact(`line one\nAuthorization: Digest ${digest}\nline three`).value, `line one\nAuthorization: Digest ${R}\nline three`)
  const json = redact({ headers: { Authorization: `Digest ${digest}`, 'Proxy-Authorization': [`Digest ${digest}`] } })
  assert.doesNotMatch(JSON.stringify(json.value), /alice|6629fae4/)
  assert.doesNotThrow(() => scanCase({ headers: json.value.headers }))
})

test('AC2: a token count written as 1e3 stays a count in scan and redact, as the tester parser keeps it', () => {
  const raw = (n) => JSON.rawJSON(n)
  const body = { tokens: { input: raw('1e3'), output: 25 }, usage: { max_tokens: raw('2.5E+3') } }
  assert.doesNotThrow(() => checkManifest({ flows: [{ name: 'F', cases: [kase({ tokens: JSON.parse('{"input":1e3}') })] }] }, process.cwd()))
  assert.deepEqual(redact(body), { value: body, count: 0 })
  assert.equal(JSON.stringify(redact(body).value), '{"tokens":{"input":1e3,"output":25},"usage":{"max_tokens":2.5E+3}}')
  assert.equal(redact({ tokens: raw('1e3') }).count, 0)
  // a raw literal under a non-count key is still a secret
  assert.deepEqual(redact({ password: raw('1e3') }).value, { password: '<REDACTED>' })
})

test('AC5: a secret in a flow name or a criterion is never printed in the refusal; the flow or case is named by its number', async () => {
  await withRun(async ({ cli, manifest, id }) => {
    const run = (m) => cli(['proof-report', id, '--manifest', manifest(m)])
    const hush = (e) => !/hunter2/.test(e.message) && /\b(refusing)\b/.test(e.message)
    await assert.rejects(run({ flows: [{ name: 'login password=hunter2', cases: [] }] }), (e) => hush(e) && e.message.includes('flow 1'))
    await assert.rejects(run({ flows: [{ name: 'ok', cases: [kase(), kase({ criterion: 'Authorization: Bearer hunter2' })] }] }), (e) => hush(e) && e.message.includes('case 2'))
    await assert.rejects(run({ flows: [{ name: 'ok', cases: [kase({ criterion: 'fine', media: [{ path: 'x.png', caption: 'token=hunter2' }] })] }] }), hush)
  })
})

test('AC4b: mr-section.md holds renderable markup with each path on its own line; the table has every flow, empty ones too', async () => {
  await withRun(async ({ dir }) => {
    put(dir, 's.png')
    put(dir, 'screens/a b.png')
    put(dir, 'screens/bad.png')
    const { run } = fakeFfmpeg()
    const m = { flows: [
      { name: 'Login', steps: [{ image: 's.png', caption: 'c' }], cases: [kase({ status: 'fail', media: [{ path: 'screens/bad.png', caption: 'oops' }] }), kase({ mr: true, media: [{ path: 'screens/a b.png' }] })] },
      { name: 'Empty flow', cases: [] },
    ] }
    const r = await proofReport({ manifest: m, dir, header, run, ffmpeg: 'ffmpeg' })
    const md = readFileSync(r.mrSection, 'utf8')
    assert.match(md, /\| Empty flow \| 0 \| 0 \| 0 \|/)
    const lines = md.split('\n')
    // a reference is `![alt](` / destination / `)` or `[label](` / destination / `)`, destination alone on its line
    const refs = []
    lines.forEach((l, i) => { if (/^!?\[.*\]\($/.test(l)) { assert.equal(lines[i + 2], ')', l); refs.push({ open: l, path: lines[i + 1] }) } })
    assert.deepEqual(refs.map((x) => x.path), ['video/login.gif', 'video/login.mp4', 'screens/bad.png', '<screens/a b.png>'])
    assert.deepEqual(refs.map((x) => x.open.startsWith('!')), [true, false, true, true]) // GIF and screenshots are images, the MP4 a link
    // replacement contract: swapping each destination line for an upload URL leaves valid markup and no local path
    const done = md.split('\n').map((l) => (refs.some((x) => x.path === l) ? `/uploads/abc/${l.replace(/\W+/g, '_')}` : l)).join('\n')
    assert.equal((done.match(/\]\(\n\/uploads\/abc\/\w+\n\)/g) ?? []).length, 4)
    assert.ok(!/screens\/bad\.png|video\/login/.test(done))
  })
})

test('proof-report keeps the report counts for the ready head and leaves the tester\'s per-case state alone', async () => {
  await withRun(async ({ id, dir, report }) => {
    const store = new Store()
    const tester = { head: 'abcdef1234567890', cases: { 'AC1#1': { status: 'not-run', head: 'abcdef1234567890', surface: 'CLI' } } }
    store.update(id, (x) => { x.tester = tester })
    put(dir, 'screens/ok.png')
    const r = await report({ flows: [{ name: 'Login', cases: [kase({ media: [{ path: 'screens/ok.png', caption: 'dashboard' }] }), kase({ criterion: 'AC2 csv', status: 'not-run', reason: 'later' })] }] })
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(store.get(id).proofCounts, { head: 'abcdef1234567890', pass: 1, fail: 0, 'not-run': 1 })
    assert.deepEqual(store.get(id).tester, tester)
  })
  await withRun(async ({ id, dir, report }) => {
    const r = await report({ flows: [{ name: 'Login', cases: [kase({ status: 'not-run', reason: 'later' })] }] })
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(new Store().get(id).proofCounts, { head: 'abcdef1234567890', pass: 0, fail: 0, 'not-run': 1 }, 'a manual report (no tester) keeps its tally too')
  })
})

// ---------------------------------------------------------------- redact: the same patterns as the refusal, turned into a replacement

const SECRET_TEXTS = ['token=abc123def456ghi', 'password: hunter2', 'password: hunter2 ok', '{"password":["hunter2"]}', '{"password":"hunter2"}', 'secret: hunter2', 'token: missing and password=hunter2', 'secret: 123456', 'password: no-way-123', 'password: no.way.123', 'token: 401-abc123',
  'curl -H "Authorization: Bearer abc123def456ghi" /api', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', 'Basic ajpaajpa', 'basic ajpaajpa', 'Basic QWxpY2U6U2VjcmV0', 'Token abcdefghijklmnopqrstuvwx', 'Digest abcdefghijklmnopqrstuvwx', 'JWT abcdefghijklmnopqrstuvwx', 'ApiKey abcdefghijklmnopqrstuvwx', 'token ABCDEFGHIJKLMNOPQRSTUVWX',
  'Digest abc123def456', 'ApiKey AbC123xyz789', 'Token abc123def456', 'jwt eyJhbGciOi.NiJ9.e30abc']
const SECRET_BODIES = [{ user: { name: 'a', password: 'hunter2' } }, { headers: { note: 'Bearer abc123def456ghi' } }, { session: { token: 123456 } }, { password: { value: 'x' } }, { password: ['hunter2'] }, { token: 'Token abc123def456' }, { access_token: 'Basic dXNlcjpwYXNzd29yZA==' }, { secret: 'jwt eyJhbGciOi.NiJ9.e30abc' }, { list: [{ secret: 'hunter2' }] }, { token: ['Token abc123def456'] }]
const PROSE_TEXTS = ['token: missing', 'password=invalid', 'secret: expired', 'token: 401 returned', 'password: too short', 'The password field is required.', 'Basic authentication', 'Basic authentication is required, Token expired', 'Token expired', 'JWT validation failed', 'The token expired.', 'Bearer <REDACTED>', 'token: <REDACTED>', 'Refresh token rotated.', 'token rotation.', 'Basic abcdefghij']

test('redact: every secret text and JSON body the refusal catches passes checkManifest afterwards, with a count of at least 1 and no raw value left', () => {
  const dir = tmp('ardhan-redact-')
  const check = (c, where) => assert.doesNotThrow(() => checkManifest({ flows: [{ name: 'F', cases: [c] }] }, dir), where)
  for (const text of SECRET_TEXTS) {
    assert.throws(() => checkManifest({ flows: [{ name: 'F', cases: [kase({ actual: text })] }] }, dir), /refusing/, `${text} is a secret`)
    const { value, count } = redact(kase({ actual: text }))
    assert.ok(count >= 1, text)
    check(value, text)
    assert.ok(!/hunter2|abc123def456|123456|ajpaajpa|QWxpY2U6|abcdefghijklmnopqrstuvwx|ABCDEFGHIJKLMNOPQRSTUVWX|dXNlcjpw|AbC123xyz789|eyJhbGciOi/.test(value.actual), `${text} -> ${value.actual}`)
  }
  for (const [i, body] of SECRET_BODIES.entries()) {
    put(dir, `b${i}.json`, JSON.stringify(body))
    assert.throws(() => checkManifest({ flows: [{ name: 'F', cases: [kase({ media: [{ path: `b${i}.json` }] })] }] }, dir), /refusing/, `body ${i} is a secret`)
    const { value, count } = redact(body)
    assert.ok(count >= 1, JSON.stringify(body))
    put(dir, `r${i}.json`, JSON.stringify(value))
    check(kase({ media: [{ path: `r${i}.json` }] }), JSON.stringify(body))
    assert.ok(!/hunter2|abc123def456|123456|dXNlcjpw|eyJhbGciOi|"x"/.test(JSON.stringify(value)), JSON.stringify(value))
  }
})

test('redact: only the value part of a string goes; the key, the scheme word and the surrounding text stay', () => {
  assert.equal(redact('password: hunter2').value, 'password: <REDACTED>')
  assert.equal(redact('{"password":"hunter2","user":"alice"}').value, '{"password":"<REDACTED>","user":"alice"}')
  assert.equal(redact('curl -H "Authorization: Bearer abc123def456ghi" /api').value, 'curl -H "Authorization: Bearer <REDACTED>" /api')
  assert.equal(redact('Token abc123def456 then Basic authentication').value, 'Token <REDACTED> then Basic authentication')
  assert.deepEqual(redact({ name: 'a', token: 123456, nested: { secret: ['x'] }, ok: 1 }), { value: { name: 'a', token: '<REDACTED>', nested: { secret: '<REDACTED>' }, ok: 1 }, count: 2 })
})

test('redact: prose and a value that is already <REDACTED> stay unchanged with a count of 0', () => {
  for (const text of PROSE_TEXTS) assert.deepEqual(redact(text), { value: text, count: 0 }, text)
  const body = { errors: { password: ['The password field is required.'], token: 'Session expired' }, a: '<REDACTED>', password: '<REDACTED>', secret: null, token: '' }
  assert.deepEqual(redact(body), { value: body, count: 0 })
})

test('redact: overlapping secrets in one string are replaced together, and the original credential is gone', () => {
  // the Bearer value is `token`, the secret-text key is `token`: replacing one first must not hide the other
  for (const [text, credential] of [['Bearer token: example123', 'example123'], ['Authorization: Bearer password=hunter2abc', 'hunter2abc'], ['{"h":"Bearer secret: s3cretvalue9"}', 's3cretvalue9']]) {
    const { value, count } = redact(text)
    assert.ok(count >= 1, text)
    assert.ok(!value.includes(credential), `${credential} survived: ${value}`)
    assert.doesNotThrow(() => checkManifest({ flows: [{ name: 'F', cases: [kase({ actual: value })] }] }, tmp('ardhan-redact-')), value)
  }
  assert.equal(redact('Bearer token: example123').value, 'Bearer <REDACTED>: <REDACTED>')
})

test('redact: a JSON number literal that no secret touches passes through as it was written', () => {
  const body = JSON.parse('{"id":9007199254740993,"password":"hunter2abc"}', (k, v, { source }) => (typeof v === 'number' && JSON.stringify(v) !== source ? JSON.rawJSON(source) : v))
  assert.equal(JSON.stringify(redact(body).value), '{"id":9007199254740993,"password":"<REDACTED>"}')
})

test('SCRIPT_SHA256 is the hash of the one inline script of the rendered report (the board allows exactly that script)', async () => {
  await withRun(async ({ dir }) => {
    await proofReport({ manifest: { flows: [{ name: 'Login', cases: [kase()] }] }, dir, header: { id: 'PR-1', date: '2026-01-01' }, run: nodeRunner() })
    const scripts = [...readFileSync(join(dir, 'index.html'), 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
    assert.equal(scripts.length, 1)
    assert.equal(createHash('sha256').update(scripts[0]).digest('base64'), SCRIPT_SHA256)
  })
})

// ---------------------------------------------------------------- flow video: nested media paths, timed steps, interactive page

const proofTmp = () => tmp('ardhan-proof-dir-')

test('AC7: a nested media path passes checkManifest on every host (the check reads the /-joined path, not the native one)', () => {
  const dir = proofTmp()
  put(dir, 'shots/a.png')
  put(dir, 'shots/deep/b.png')
  const m = checkManifest({ flows: [{ name: 'F', steps: [{ image: 'shots/deep/b.png', caption: 'c' }], cases: [kase({ media: [{ path: 'shots/a.png' }] })] }] }, dir)
  assert.equal(m.flows[0].cases[0].media[0].rel, 'shots/a.png')
  assert.equal(m.flows[0].steps[0].rel, 'shots/deep/b.png')
})

test('AC7: a real backslash in a file name is still refused with the rename error', { skip: process.platform === 'win32' && 'Windows does not allow a backslash in a file name' }, () => {
  const dir = proofTmp()
  put(dir, 'a\\b.png')
  assert.throws(() => checkManifest({ flows: [{ name: 'F', cases: [kase({ media: [{ path: 'a\\b.png' }] })] }] }, dir), /rename a\\b\.png.*backslash/)
})

test('AC5: on a recorded flow a step needs a valid at; a bad one is dropped with a note, the good ones stay', () => {
  const dir = proofTmp()
  put(dir, 'rec/a.webm', 'x')
  put(dir, 's.png')
  const flow = (steps) => ({ flows: [{ name: 'Settings', recording: 'rec/a.webm', steps, cases: [] }] })
  const m = checkManifest(flow([
    { at: 0, caption: 'Open\n  settings ' },
    { at: -1, caption: 'negative' },
    { at: NaN, caption: 'not finite' },
    { at: Infinity, caption: 'infinite' },
    { at: '2', caption: 'a string' },
    { caption: 'no at' },
    null,
    { at: 0, caption: 'not later than the step before' },
    { at: 1.5, caption: 'Save' },
    { at: 1, caption: 'out of order' },
    { at: 3, caption: 'with a picture', image: 's.png' },
  ]), dir)
  assert.deepEqual(m.flows[0].steps.map((s) => [s.at, s.caption, s.rel]), [[0, 'Open settings', undefined], [1.5, 'Save', undefined], [3, 'with a picture', 's.png']])
  assert.deepEqual(m.notes.map((n) => Number(/step (\d+) dropped/.exec(n)?.[1])), [2, 3, 4, 5, 6, 7, 8, 10])
  assert.ok(m.notes.every((n) => n.startsWith('flow "Settings" step ')))
  // an image that is given is still checked; a steps-only flow still needs its image
  assert.throws(() => checkManifest(flow([{ at: 0, caption: 'c', image: '../y.png' }]), dir), /\.\.\/y\.png/)
  assert.throws(() => checkManifest({ flows: [{ name: 'F', steps: [{ caption: 'no image' }], cases: [] }] }, dir), /media path is empty/)
  assert.deepEqual(checkManifest({ flows: [{ name: 'F', steps: [{ image: 's.png', caption: 'c' }], cases: [] }] }, dir).notes, [])
})

/** A recorded flow whose MP4 a stub ffmpeg "makes": the page and the MR section then carry the step list. */
const recorded = async (dir, steps) => {
  put(dir, 'rec/a.webm', 'x')
  const { run } = fakeFfmpeg()
  return proofReport({ manifest: { flows: [{ name: 'Settings', recording: 'rec/a.webm', steps, cases: [kase()] }] }, dir, header, run, ffmpeg: 'ffmpeg' })
}
const STEPS = [{ at: 0, caption: 'Open settings' }, { at: 1.5, caption: 'Save <b>' }, { at: 75, caption: 'Done' }]

test('AC5: the flow video has a step list of buttons with data-at and an m:ss label; the MR section has a line per step; dropped steps come back as notes', async () => {
  await withRun(async ({ dir }) => {
    const r = await recorded(dir, [...STEPS, { at: -1, caption: 'bad' }])
    assert.equal(r.notes.length, 1)
    assert.match(r.notes[0], /step 4 dropped/)
    const html = readFileSync(r.index, 'utf8')
    assert.match(html, /<div class="rec"><video controls preload="metadata" src="video\/settings\.mp4"><\/video><ol class="steps" aria-label="Steps">/)
    assert.match(html, /<button type="button" data-at="0" data-caption="Open settings">0:00 Open settings<\/button>/)
    assert.match(html, /<button type="button" data-at="1\.5" data-caption="Save &lt;b&gt;">0:01 Save &lt;b&gt;<\/button>/)
    assert.match(html, /data-at="75"[^>]*>1:15 Done</)
    assert.equal((html.match(/data-at=/g) ?? []).length, 3)
    const md = readFileSync(r.mrSection, 'utf8').split('\n')
    assert.ok(md.includes('0:00 Open settings') && md.includes('0:01 Save &lt;b&gt;') && md.includes('1:15 Done'))
    assert.ok(md.some((l) => l.includes('video/settings.mp4')) && md.some((l) => l.includes('video/settings.gif')), 'the GIF and MP4 lines stay')
    // one inline script, no external one, hashed as SCRIPT_SHA256; it builds the captions itself (a .vtt fetch is blocked from file://)
    const scripts = [...html.matchAll(/<script>([^]*?)<\/script>/g)].map((x) => x[1])
    assert.equal(scripts.length, 1)
    assert.equal(createHash('sha256').update(scripts[0]).digest('base64'), SCRIPT_SHA256)
    assert.match(scripts[0], /addTextTrack/)
    assert.match(scripts[0], /VTTCue/)
    assert.ok(!/<script[^>]*\ssrc=|<track\b|https?:\/\//i.test(html))
  })
})

test('AC5: no MP4 (ffmpeg missing) means no step list and no step lines; a flow with screenshot steps has none either', async () => {
  await withRun(async ({ dir }) => {
    put(dir, 'rec/a.webm', 'x')
    put(dir, 's.png')
    const r = await proofReport({ manifest: { flows: [{ name: 'Rec', recording: 'rec/a.webm', steps: STEPS, cases: [] }, { name: 'Shots', steps: [{ image: 's.png', caption: 'one' }], cases: [] }] }, dir, header, run: nodeRunner() })
    assert.equal(r.notes.length, 1) // video skipped, said once
    assert.ok(!/class="steps"|data-at=/.test(readFileSync(r.index, 'utf8')))
    assert.ok(!/0:00 Open settings|0:00 one/.test(readFileSync(r.mrSection, 'utf8')))
  })
})

test('AC5: the page script builds the captions, seeks on click and marks the playing step aria-current', async () => {
  await withRun(async ({ dir }) => {
    const r = await recorded(dir, STEPS)
    const script = readFileSync(r.index, 'utf8').match(/<script>([^]*?)<\/script>/)[1]
    const el = (o) => ({ dataset: {}, attrs: {}, listeners: {}, setAttribute(k, v) { this.attrs[k] = v }, removeAttribute(k) { delete this.attrs[k] }, addEventListener(t, fn) { this.listeners[t] = fn }, ...o })
    const track = { cues: [], mode: 'hidden', addCue(c) { this.cues.push(c) } }
    const video = el({ currentTime: 0, tracks: [], addTextTrack(kind, label, lang) { this.tracks.push([kind, label, lang]); return track } })
    const buttons = STEPS.map((s) => el({ dataset: { at: String(s.at), caption: s.caption } }))
    const rec = { querySelector: () => video, querySelectorAll: () => buttons }
    const sandbox = { VTTCue: class { constructor(startTime, endTime, text) { Object.assign(this, { startTime, endTime, text }) } }, document: { querySelectorAll: (q) => (q === '.rec' ? [rec] : []), getElementById: () => el() } }
    vm.runInNewContext(script, sandbox)
    assert.deepEqual(video.tracks, [['captions', 'Steps', 'en']])
    assert.equal(track.mode, 'showing')
    assert.deepEqual(track.cues.map((c) => [c.startTime, c.endTime > 75 ? 'end' : c.endTime, c.text]), [[0, 1.5, 'Open settings'], [1.5, 75, 'Save &lt;b>'], [75, 'end', 'Done']])
    const current = () => buttons.map((b) => b.attrs['aria-current'] ?? null)
    assert.deepEqual(current(), ['step', null, null]) // at 0 s the first step plays
    buttons[1].listeners.click()
    assert.equal(video.currentTime, 1.5)
    assert.deepEqual(current(), [null, 'step', null])
    video.currentTime = 80
    video.listeners.timeupdate()
    assert.deepEqual(current(), [null, null, 'step'])
    video.currentTime = 0.5
    video.listeners.seeked()
    assert.deepEqual(current(), ['step', null, null])
  })
})

test('matchReport: every asked case once; missing, repeated and unasked rows are problems', () => {
  const cases = [{ id: 'AC1', key: 'AC1#1', flow: 'A' }, { id: 'AC1', key: 'AC1#2', flow: 'A' }, { id: 'AC2', key: 'AC2#1', flow: 'B' }]
  const row = (criterion, status = 'pass') => ({ criterion, status })
  const of = (...rows) => matchReport({ flows: [{ name: 'x', cases: rows }] }, cases)
  // numbered rows pair by key whatever their order; bare rows (the engine's own manifest) take the AC's keys in order
  const numbered = of(row('AC2#1'), row('AC1#2', 'not-run'), row('AC1#1'))
  assert.deepEqual(numbered.problems, [])
  assert.deepEqual([...numbered.rows].map(([k, c]) => [k, c.status]), [['AC2#1', 'pass'], ['AC1#2', 'not-run'], ['AC1#1', 'pass']])
  const bare = of(row('AC1', 'pass'), row('AC1', 'not-run'), row('AC2'))
  assert.deepEqual(bare.problems, [])
  assert.equal(bare.rows.get('AC1#2').status, 'not-run')
  assert.deepEqual(of().problems, ['no result for AC1#1', 'no result for AC1#2', 'no result for AC2#1'])
  assert.deepEqual(of(row('AC1#1'), row('AC2#1')).problems, ['no result for AC1#2'])
  assert.deepEqual(of(row('AC1#1'), row('AC1#1'), row('AC1#2'), row('AC2#1')).problems, ['reported twice: AC1#1'])
  assert.deepEqual(of(row('AC1'), row('AC1'), row('AC1'), row('AC2')).problems, ['reported twice: AC1'])
  assert.deepEqual(of(row('AC1#1'), row('AC1#2'), row('AC2#1'), row('AC1#3'), row('AC9')).problems, ['not asked: AC1#3', 'not asked: "AC9"'])
  assert.deepEqual(of(row('AC1#1'), row('AC1#2'), row('AC2#1'), { status: 'pass' }, null).problems, ['not asked: ""'])
  // the canonical manifest is the tester's own shape: the spec's order and flows, each criterion the AC id
  assert.deepEqual(canonicalManifest(numbered.rows, cases), { flows: [
    { name: 'A', cases: [{ criterion: 'AC1', status: 'pass' }, { criterion: 'AC1', status: 'not-run' }] },
    { name: 'B', cases: [{ criterion: 'AC2', status: 'pass' }] },
  ] })
})
