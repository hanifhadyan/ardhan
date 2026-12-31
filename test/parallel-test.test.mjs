// Two testers at once: a web flow and an Android flow that share nothing run side by side, each in a checkout of its own, and their
// answers merge into one proof. Anything unsure stays with one tester. A fake `runAgent` plays every role (the pattern of tester.test.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, sha256 } from '../src/engine.js'
import { Store, newRun, parseCriteria, realTestCases } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { proofDir } from '../src/proof-report.js'
import { testGroups, laneCheckouts, platformOf } from '../src/parallel-test.js'
import { appMapFile } from '../src/checks.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const spec = (realTest) => `# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n## Real test\n${realTest}`
const WEB = '### Web\n- AC1 · web browser · input: open the page · expected: the page shows 2\n'
const ANDROID = '### Android\n- AC1 · Android app · input: open the screen · expected: the screen shows 2\n'
const SPEC = spec(`${WEB}${ANDROID}`)
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text) } }
const report = (role) => ({ ready: true, summary: `${role} said`, criteria: role === 'reviewer' ? [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }] : [], findings: [] })

/** A promise that opens when `n` callers arrived; a caller that waits alone for 10 s throws, so a serial engine fails instead of hanging. */
function meet(n) {
  let open
  let here = 0
  const all = new Promise((r) => { open = r })
  return () => {
    if (++here === n) open()
    return Promise.race([all, new Promise((r, no) => setTimeout(() => no(new Error('the testers did not overlap')), 10_000).unref())])
  }
}

/** What the tester's prompt hands it. */
const given = (prompt) => ({
  keys: [...prompt.matchAll(/^- (AC\d+#\d+) · flow:/gm)].map((m) => m[1]),
  tree: /made the change in this worktree: (.+)/.exec(prompt)[1].trim(),
  port: Number(/on port (\d+)/.exec(prompt)[1]),
  dataDir: /Data folder: (\S+) \(outside/.exec(prompt)[1],
  db: /Database: (\S+)\./.exec(prompt)[1],
  evidence: /Evidence folder: (\S+)/.exec(prompt)[1],
})

/**
 * A run on a fresh repo. `tester(info, n, args)` (`info.lane`: web, android or mixed; `n`: the try of that lane) returns an agent
 * answer to give back as is, or { status?, media?, doc? } for the manifest it writes; by default every case passes with a screenshot.
 * `unfinished`: case keys it leaves out of the manifest; `cut`: the answer given instead of a result after the manifest is written.
 */
async function setup({ text = SPEC, tester = () => ({}), check = 'process.exit(0)', repair, files = {} } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-parallel-'))
  await git(run, repo, ['init', '-q', '-b', 'main'])
  await git(run, repo, ['config', 'user.email', 't@t'])
  await git(run, repo, ['config', 'user.name', 't'])
  put(repo, { 'check.mjs': check, 'app.js': 'export const a = 1\n', '.gitignore': 'out/\n', '.ardhan/project.json': JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, lessons: false, crossCheck: 'off' }), ...files })
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const testers = []
  const tries = {}
  let id
  const runAgent = async (a) => {
    if (a.role === 'implementer') { put(a.cwd, { 'app.js': 'export const a = 2\n' }); return { ok: true, text: 'done', model: a.route.model } }
    if (a.role === 'repairer') { await repair?.(a); return { ok: true, text: 'done', model: a.route.model } }
    if (a.role !== 'tester') return { ok: true, text: '', structured: report(a.role), model: a.route.model }
    const info = given(a.prompt)
    const cases = info.keys.map((k) => realTestCases(text).find((c) => c.key === k))
    const sides = new Set(cases.map((c) => c.flow))
    const android = cases.filter((c) => /android/i.test(c.surface)).length
    info.lane = sides.size === 1 ? [...sides][0].toLowerCase() : android === 0 ? 'web' : android === cases.length ? 'android' : 'mixed'
    info.cwd = a.cwd
    info.addDirs = a.addDirs
    info.signal = a.signal
    testers.push(info)
    const n = tries[info.lane] = (tries[info.lane] ?? 0) + 1
    const said = (await tester(info, n, a)) ?? {}
    if (said.ok === false) return said
    mkdirSync(info.evidence, { recursive: true })
    const flows = {}
    for (const c of cases.filter((c) => !said.unfinished?.includes(c.key))) {
      const file = `shot-${c.key.replace('#', '-')}.png`
      writeFileSync(join(info.evidence, file), PNG)
      ;(flows[c.flow] ??= []).push({ criterion: c.key, surface: c.surface, input: c.input, expected: c.expected, actual: c.expected, status: said.status ?? 'pass', media: said.media ?? [{ path: `tester/${basename(info.evidence)}/${file}`, caption: c.key }] })
    }
    const doc = said.doc?.(info, flows) ?? { flows: Object.entries(flows).map(([name, list]) => ({ name, cases: list })) }
    writeFileSync(join(info.evidence, 'manifest.json'), JSON.stringify(doc))
    if (said.cut) return said.cut
    return { ok: true, text: '', structured: { summary: 'ran', manifest: join(info.evidence, 'manifest.json') }, model: a.route.model }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }), spec: { title: 'Set a', text, sha256: sha256(text) }, criteria: parseCriteria(text) })
  id = r.id
  const of = (lane) => testers.filter((t) => t.lane === lane)
  const proof = () => proofDir(id)
  const merged = () => JSON.parse(readFileSync(join(proof(), 'manifest.json'), 'utf8'))
  const statuses = () => merged().flows.map((f) => [f.name, ...f.cases.map((c) => c.status)])
  const worktrees = async () => (await git(run, repo, ['worktree', 'list', '--porcelain'])).stdout.split('\n').filter((l) => /^worktree .*ardhan-tester-tree-/.test(l))
  return { repo, store, engine, id, testers, of, proof, merged, statuses, worktrees }
}

const ready = (out) => assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
const waits = (out) => {
  assert.equal(out.stage, 'review', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.outcome, 'WAITING')
  assert.equal(out.ready, undefined)
}
const logged = (out, re) => out.notes.some((n) => re.test(n.text))
const testerAgents = (t) => t.store.get(t.id).agents.filter((a) => a.role === 'tester')

test('a web flow and an Android flow run at once, each in its own checkout with its own resources, and merge into one proof', async () => {
  const both = meet(2)
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  writeFileSync(join(outside, 'keep.txt'), 'x')
  let at
  const t = await setup({
    tester: async (i) => {
      put(i.tree, { 'out/build.txt': i.lane }) // an ignored build output
      symlinkSync(outside, join(i.tree, 'out/link'), 'junction') // removing the checkout must not reach through it
      at = (await git(run, i.tree, ['rev-parse', 'HEAD'])).stdout.trim()
      writeFileSync(join(i.evidence, 'app-map.md'), `map of ${i.lane}`)
      await both()
      assert.equal(readFileSync(join(i.tree, 'out/build.txt'), 'utf8'), i.lane, 'the peer wrote over my build output')
      return {
        doc: (info, flows) => {
          writeFileSync(join(info.evidence, 'flow.webm'), 'x')
          const recording = `tester/${basename(info.evidence)}/flow.webm`
          // the Android tester also claims the web flow's recording: a tester speaks for its own flows only
          const claimed = info.lane === 'android' ? [{ name: 'Web', recording, cases: [] }] : []
          return { flows: [...Object.entries(flows).map(([name, cases]) => ({ name, recording, cases })), ...claimed] }
        },
      }
    },
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  const [web, android] = [t.of('web')[0], t.of('android')[0]]
  assert.equal(t.testers.length, 2)
  for (const k of ['tree', 'port', 'dataDir', 'db', 'evidence']) assert.notEqual(web[k], android[k], k)
  for (const i of [web, android]) {
    // its own evidence and data only: the peer's files and the merged proof are not granted
    assert.deepEqual(i.addDirs, [i.evidence, i.dataDir])
    assert.equal(i.cwd, i.tree)
    assert.notEqual(realpathSync(out.worktree.path), i.tree)
    assert.equal(existsSync(i.tree), false, 'the checkout is removed afterwards')
    assert.equal(existsSync(i.dataDir), false)
  }
  assert.equal(at, out.verified.head, 'the copy is the revision under test')
  assert.ok(existsSync(join(outside, 'keep.txt')))
  assert.deepEqual(await t.worktrees(), [])
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'pass']])
  for (const f of t.merged().flows) assert.match(f.recording, /flow\.webm$/)
  assert.equal(t.merged().flows[0].recording, t.merged().flows[0].cases[0].media[0].path.replace(/shot-AC1-1\.png$/, 'flow.webm'), 'the web flow keeps the recording its own tester wrote')
  assert.ok(logged(out, /tester flow "Web": no flow of the spec has this name/))
  assert.deepEqual(out.tester.cases, { 'AC1#1': { status: 'pass', head: out.verified.head, surface: 'web browser' }, 'AC1#2': { status: 'pass', head: out.verified.head, surface: 'Android app' } })
  assert.equal(out.testerPartial, undefined)
  const agents = testerAgents(t)
  assert.equal(new Set(agents.map((a) => a.id)).size, 2)
  assert.deepEqual(agents.map((a) => a.status), ['done', 'done'])
  assert.deepEqual(out.steps.filter((s) => s.key === 'tester').map((s) => [s.state, s.open]), [['done', 0]])
  const map = readFileSync(appMapFile(t.repo), 'utf8')
  assert.match(map, /map of web[\s\S]*map of android/)
})

test('web, HTTP and database flows go to one tester and the Android flow to the other, at once', async () => {
  const both = meet(2)
  const http = '### Orders API\n- AC1 · HTTP · input: GET /a · expected: 200 and 2\n'
  const db = '### Stored value\n- AC1 · database · input: select a · expected: the row holds 2\n'
  const t = await setup({ text: spec(`${WEB}${http}${db}${ANDROID}`), tester: () => both() })
  ready(await t.engine.execute(t.id, {}))
  assert.deepEqual(t.testers.map((i) => i.keys.join()).sort(), ['AC1#1,AC1#2,AC1#3', 'AC1#4'])
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Orders API', 'pass'], ['Stored value', 'pass'], ['Android', 'pass']])
})

test('two app maps that both carry the earlier map are joined without repeats, so both sides\' notes are kept', async () => {
  const earlier = `# App\n## Start\n${'npm start -- '.repeat(400)}`
  const t = await setup({
    tester: (i) => {
      mkdirSync(i.evidence, { recursive: true })
      writeFileSync(join(i.evidence, 'app-map.md'), `${earlier}\n## Sign in\nuse the test user\n## ${i.lane}\nnotes of ${i.lane}`)
    },
  })
  ready(await t.engine.execute(t.id, {}))
  const map = readFileSync(appMapFile(t.repo), 'utf8')
  for (const once of ['# App', '## Start', 'npm start', '## Sign in\nuse the test user', '## web\nnotes of web', '## android\nnotes of android']) {
    assert.equal(map.split(once === 'npm start' ? 'npm start -- '.repeat(400).trim() : once).length, 2, once)
  }
})

test('joined app maps keep each note under its own parent, and a fenced block stays whole', async () => {
  const fenced = (...lines) => ['```sh', ...lines, '```'].join('\n')
  const install = fenced('# install', 'npm ci')
  const maps = {
    web: `# App\n## Web\n### Notes\nweb note\n## Run\n${install}`,
    android: `read first\n## Device\nPixel\n# App\n## Android\n### Notes\nandroid note\n## Run\n${install}\n${fenced('# emulator', 'adb devices')}`,
  }
  const t = await setup({
    tester: (i) => {
      mkdirSync(i.evidence, { recursive: true })
      writeFileSync(join(i.evidence, 'app-map.md'), maps[i.lane])
    },
  })
  ready(await t.engine.execute(t.id, {}))
  assert.equal(readFileSync(appMapFile(t.repo), 'utf8'), [
    'read first',
    '## Device\nPixel',
    '# App',
    '## Web',
    '### Notes\nweb note',
    `## Run\n${install}\n${fenced('# emulator', 'adb devices')}`,
    '## Android',
    '### Notes\nandroid note',
  ].join('\n\n'))
})

test('only the failed side is asked again, on fresh resources, and the other side keeps its proof', async () => {
  let stale
  const t = await setup({
    tester: (i, n) => {
      if (i.lane !== 'android') return {}
      if (n === 1) { put(i.tree, { 'out/stale.txt': 'half a build' }); return { ok: false, error: 'stalled' } } // ignored: no stash takes it
      stale = existsSync(join(i.tree, 'out/stale.txt'))
      return {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.equal(t.of('web').length, 1)
  assert.equal(t.of('android').length, 2)
  const [first, second] = t.of('android')
  for (const k of ['tree', 'port', 'dataDir', 'db', 'evidence']) assert.notEqual(first[k], second[k], k)
  assert.equal(stale, false, 'the retry consumed the failed try\'s build output')
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'pass']])
  assert.ok(logged(out, /the android tester did not answer \(stalled\); asking it once more/))
  assert.deepEqual(testerAgents(t).map((a) => a.status).sort(), ['done', 'done', 'failed'])
  assert.deepEqual(await t.worktrees(), [])
})

for (const [name, spoil, reason] of [
  ['names media in the other side\'s evidence folder', (i, peers) => ({ media: [{ path: `tester/${basename(peers.web.evidence)}/shot-AC1-1.png` }] }), /outside its own evidence folder/],
  ['commits in its checkout (a stale revision)', async (i) => {
    put(i.tree, { 'app.js': `export const a = ${i.port}\n` })
    await git(run, i.tree, ['commit', '-q', '-am', 'tester edit'])
    return {}
  }, /changed the worktree/],
  ['has a backend that throws', () => { throw new Error('backend exploded') }, /backend exploded/],
  ['reports no screenshot and no case', () => ({ doc: () => ({ flows: [] }) }), /matches none of the cases asked/],
  ['reports its one case as a pass and then as a fail', () => ({ doc: (info, flows) => ({ flows: Object.entries(flows).map(([name, cases]) => ({ name, cases: [...cases, { ...cases[0], status: 'fail' }] })) }) }), /reports AC1#2 more than once/],
]) {
  test(`a side that ${name} is refused: its cases are not-run, the other side passes, no READY`, async () => {
    const both = meet(2)
    const peers = {}
    const seen = []
    const t = await setup({
      tester: async (i, n) => {
        peers[i.lane] = i
        if (n === 1) await both()
        if (i.lane === 'web') return {}
        seen.push(lf(readFileSync(join(i.tree, 'app.js'), 'utf8')))
        return spoil(i, peers)
      },
    })
    const out = await t.engine.execute(t.id, {})
    waits(out)
    assert.equal(t.of('web').length, 1)
    assert.equal(t.of('android').length, 2)
    assert.deepEqual(seen, ['export const a = 2\n', 'export const a = 2\n'], 'the retry starts from the tested revision')
    assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'not-run']])
    assert.match(t.merged().flows[1].cases[0].reason, reason)
    assert.deepEqual(out.mainChat.cases, ['AC1#2'])
    assert.deepEqual(out.steps.filter((s) => s.key === 'tester').map((s) => s.state), ['failed'])
    assert.ok(testerAgents(t).every((a) => a.endedAt))
    assert.deepEqual(await t.worktrees(), [])
    assert.equal(lf(readFileSync(join(out.worktree.path, 'app.js'), 'utf8')), 'export const a = 2\n')
  })
}
const lf = (s) => s.replace(/\r\n/g, '\n')

test('an Android app pass with no screenshot is not proof: not-run, no READY', async () => {
  const t = await setup({ tester: (i) => (i.lane === 'android' ? { media: [] } : {}) })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'not-run']])
  assert.match(t.merged().flows[1].cases[0].reason, /without a screenshot/)
})

const headOf = async (dir) => (await git(run, dir, ['rev-parse', 'HEAD'])).stdout.trim()
const commitApp = async (dir, text) => { put(dir, { 'app.js': text }); await git(run, dir, ['commit', '-q', '-am', 'a human edit']) }

test('a commit that lands after the reviewers while the testers still work: no proof for the old head, the new one is verified', async () => {
  let old
  const t = await setup({
    tester: async (i, n) => {
      if (i.lane !== 'web' || n > 1) return {}
      const reviewed = () => t.store.get(t.id).agents.some((a) => a.role === 'reviewer' && a.status === 'done')
      for (let k = 0; k < 500 && !reviewed(); k++) await new Promise((r) => setTimeout(r, 10))
      const wt = t.store.get(t.id).worktree.path
      old = await headOf(wt)
      await commitApp(wt, 'export const a = 5\n')
      return {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  const now = await headOf(out.worktree.path)
  assert.notEqual(now, old)
  assert.deepEqual([out.ready.head, out.verified.head, out.tester.head], [now, now, now])
  assert.deepEqual([t.of('web').length, t.of('android').length], [2, 2])
  assert.ok(logged(out, /the branch moved after/))
})

test('a commit that lands between the last check and READY: blocked, never READY for it', async () => {
  const t = await setup()
  const real = t.engine.learnBlock.bind(t.engine)
  t.engine.learnBlock = async (id, signal) => { await commitApp(t.store.get(id).worktree.path, 'export const a = 6\n'); return real(id, signal) }
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked', JSON.stringify(out.notes))
  assert.equal(out.blocked.reason, 'head_moved')
  assert.equal(out.ready ?? null, null)
})

test('a tester whose data folder cannot be made leaves no evidence folder behind, also when the run stops there', async () => {
  const t = await setup({ text: spec(WEB) })
  const real = t.engine.agent.bind(t.engine)
  const saved = Object.fromEntries(['TMPDIR', 'TEMP', 'TMP'].map((k) => [k, process.env[k]]))
  t.engine.agent = (runId, role, ...rest) => {
    if (role === 'reviewer') { // starts after the tester and before it has a port: its temp folder is now a file
      for (const k of Object.keys(saved)) process.env[k] = join(t.repo, 'app.js')
      t.engine.cancel(t.id)
    }
    return real(runId, role, ...rest)
  }
  let out
  try { out = await t.engine.execute(t.id, {}) } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.testers.length, 0)
  assert.deepEqual(readdirSync(join(t.proof(), 'tester')), [])
})

test('an earlier app-map line one tester dropped as wrong is not brought back by the other\'s copy', async () => {
  const t = await setup({
    tester: (i) => {
      mkdirSync(i.evidence, { recursive: true })
      writeFileSync(join(i.evidence, 'app-map.md'), i.lane === 'web' ? '## Start\nnpm start' : '## Start\nnpm start\nuse port 1')
    },
  })
  mkdirSync(join(appMapFile(t.repo), '..'), { recursive: true })
  writeFileSync(appMapFile(t.repo), '## Start\nnpm start\nuse port 1')
  ready(await t.engine.execute(t.id, {}))
  assert.equal(readFileSync(appMapFile(t.repo), 'utf8'), '## Start\nnpm start')
})

test('a failed case of one side is a repair item, and both sides run again after the repair', async () => {
  const t = await setup({
    tester: (i, n) => (i.lane === 'android' && n === 1 ? { status: 'fail' } : {}),
    repair: (a) => put(a.cwd, { 'app.js': 'export const a = 3\n' }),
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(out.history[0].items, ['test:AC1:2'])
  assert.deepEqual([t.of('web').length, t.of('android').length], [2, 2])
  assert.deepEqual(out.steps.filter((s) => s.key === 'tester').map((s) => s.fails), [['AC1'], []])
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'pass']])
})

test('a usage limit on one side pauses the run; on resume only that side runs and the other side\'s answer is kept', async () => {
  let webDone
  const t = await setup({
    tester: async (i, n) => {
      // each try records its flow; the resumed Android try also claims the kept web flow's recording
      const doc = (info, flows) => {
        writeFileSync(join(info.evidence, 'flow.webm'), 'x')
        const recording = `tester/${basename(info.evidence)}/flow.webm`
        const claimed = info.lane === 'android' ? [{ name: 'Web', recording, cases: [] }] : []
        return { flows: [...Object.entries(flows).map(([name, cases]) => ({ name, recording, cases })), ...claimed] }
      }
      if (i.lane === 'web') return { doc }
      if (n > 1) return { doc }
      for (let k = 0; k < 500 && !t.store.get(t.id).testerPartial; k++) await new Promise((r) => setTimeout(r, 10))
      return { ok: false, error: 'usage limit reached', provider: 'claude' }
    },
  })
  const paused = await t.engine.execute(t.id, {})
  assert.equal(paused.stage, 'paused', JSON.stringify(paused.blocked ?? paused.notes))
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false, 'a half result is no proof')
  assert.deepEqual(await t.worktrees(), [])
  webDone = t.of('web')[0].evidence
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual([t.of('web').length, t.of('android').length], [1, 2])
  assert.ok(logged(out, /test AC1#1: answered before the run stopped, kept/))
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'pass']])
  assert.equal(t.merged().flows[0].cases[0].media[0].path, `tester/${basename(webDone)}/shot-AC1-1.png`)
  assert.equal(t.merged().flows[0].recording, `tester/${basename(webDone)}/flow.webm`, 'the kept side keeps its own recording')
  assert.equal(out.testerPartial, undefined)
})

for (const [name, change] of [
  ['the head moved', async (t, paused) => {
    put(paused.worktree.path, { 'app.js': 'export const a = 4\n' })
    await git(run, paused.worktree.path, ['commit', '-q', '-am', 'a human edit'])
  }],
  ['a decision note was added', (t) => t.store.update(t.id, (x) => { (x.corrections ??= []).push({ kind: 'note', text: 'The user says: show 2 in bold' }) })],
]) {
  test(`one side's answer from before a pause is not reused once ${name}: both sides run again`, async () => {
    const t = await setup({
      tester: async (i, n) => {
        if (i.lane === 'web' || n > 1) return {}
        for (let k = 0; k < 500 && !t.store.get(t.id).testerPartial; k++) await new Promise((r) => setTimeout(r, 10))
        return { ok: false, error: 'usage limit reached', provider: 'claude' }
      },
    })
    const paused = await t.engine.execute(t.id, {})
    assert.equal(paused.stage, 'paused', JSON.stringify(paused.blocked ?? paused.notes))
    assert.ok(paused.testerPartial.cases['AC1#1'], 'the web answer was saved')
    await change(t, paused)
    const out = await t.engine.execute(t.id, {})
    ready(out)
    assert.deepEqual([t.of('web').length, t.of('android').length], [2, 2])
    assert.equal(logged(out, /answered before the run stopped, kept/), false)
  })
}

test('a side whose checkout cannot be put back is not asked again: not-run, the other side passes, no READY', async () => {
  const t = await setup({
    tester: async (i) => {
      if (i.lane === 'web') return {}
      put(i.tree, { 'app.js': 'export const a = 9\n' })
      const lock = (await git(run, i.tree, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'])).stdout.trim()
      writeFileSync(lock, '') // a git process the tester left: the restore cannot stash
      return {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.equal(t.of('android').length, 1, 'no retry on a tree that is not the tested revision')
  assert.deepEqual(t.statuses(), [['Web', 'pass'], ['Android', 'not-run']])
  assert.match(t.merged().flows[1].cases[0].reason, /could not be put back/)
  assert.ok(testerAgents(t).every((a) => a.endedAt))
  assert.deepEqual(await t.worktrees(), [])
})

test('a stop cancels both testers, waits for them, removes their checkouts and leaves no proof', async () => {
  const both = meet(2)
  let stopped = 0
  const t = await setup({
    tester: async (i) => {
      await both()
      const gone = new Promise((r) => i.signal.addEventListener('abort', r, { once: true }))
      if (i.lane === 'web') t.engine.cancel(t.id)
      if (!i.signal.aborted) await gone
      stopped++
      return { ok: false, error: 'cancelled', stopReason: 'cancelled' }
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(stopped, 2)
  assert.equal(t.testers.length, 2, 'a stopped side is not asked again')
  assert.deepEqual(testerAgents(t).map((a) => a.status), ['cancelled', 'cancelled'])
  assert.equal(existsSync(join(t.proof(), 'manifest.json')), false)
  for (const i of t.testers) assert.equal(existsSync(i.tree) || existsSync(i.dataDir) || existsSync(i.evidence), false)
  assert.deepEqual(await t.worktrees(), [])
})

/** One tester, in the run's own worktree. */
const serial = (t, out) => {
  assert.equal(t.testers.length, 1, JSON.stringify(t.testers.map((i) => i.lane)))
  assert.equal(realpathSync(t.testers[0].cwd), realpathSync(out.worktree.path))
}

test('uncommitted files a copy would not hold: one tester, in the run worktree', async () => {
  const t = await setup({ check: 'import { writeFileSync } from \'node:fs\'\nwriteFileSync(\'made-by-check.txt\', \'x\')\n' })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  serial(t, out)
  assert.ok(logged(out, /one tester at a time, no separate checkouts \(the worktree has uncommitted files/))
})

test('a checkout that cannot be made: one tester, and the one already made is removed', async () => {
  const t = await setup()
  const real = t.engine.d.run
  let added = 0
  t.engine.d.run = async (argv, o) => (argv.includes('add') && argv.includes('--detach') && argv.some((a) => a.includes('ardhan-tester-tree-')) && ++added === 2
    ? { code: 128, stdout: '', stderr: 'fatal: no space left\n' }
    : real(argv, o))
  const out = await t.engine.execute(t.id, {})
  ready(out)
  serial(t, out)
  assert.ok(logged(out, /git worktree add failed: fatal: no space left/))
  assert.deepEqual(await t.worktrees(), [])
})

test('a flow the two platforms share is run by one tester in order', async () => {
  const t = await setup({ text: spec(`### Both\n- AC1 · web browser · input: open the page · expected: shows 2\n- AC1 · Android app · input: open the screen · expected: shows 2\n`) })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  serial(t, out)
})

/** A repo with a lockfile; `npm ci` is faked: it makes node_modules, and in a tester checkout answers `lane()`. */
async function withDeps(lane) {
  const t = await setup({
    files: {
      '.gitignore': 'out/\nnode_modules/\n',
      'package.json': JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { y: '1.0.0' } }),
      'package-lock.json': '{}\n',
    },
  })
  const real = t.engine.d.run
  const installs = []
  t.engine.d.run = async (argv, o) => {
    if (!argv.includes('npm') || !argv.includes('ci')) return real(argv, o)
    mkdirSync(join(o.cwd, 'node_modules'), { recursive: true })
    if (!o.cwd.includes('ardhan-tester-tree-')) return { code: 0, stdout: '', stderr: '' }
    installs.push({ cwd: o.cwd, argv })
    return lane(o.cwd, o)
  }
  return { ...t, installs }
}

test('each checkout gets its own dependency install, with scripts off and the skipped-script hint logged', async () => {
  const t = await withDeps(() => ({ code: 0, stdout: '@prisma/client did not initialize yet\n', stderr: '' }))
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(t.installs.map((i) => i.cwd).sort(), t.testers.map((i) => i.tree).sort())
  assert.ok(t.installs.every((i) => i.argv.includes('--ignore-scripts')))
  assert.ok(logged(out, /install scripts are off/))
})

test('a dependency install that fails in a checkout: one tester, the checkouts removed, the failure and the hint logged', async () => {
  const t = await withDeps(() => ({ code: 1, stdout: '', stderr: 'gyp ERR! build error\nnpm error boom\n' }))
  const out = await t.engine.execute(t.id, {})
  ready(out)
  serial(t, out)
  assert.ok(logged(out, /no separate checkouts \(dependency install failed: npm error boom\)/))
  assert.ok(logged(out, /install scripts are off/))
  assert.deepEqual(await t.worktrees(), [])
})

for (const [name, change] of [
  ['edits a tracked file', (dir) => put(dir, { 'app.js': 'export const a = 7\n' })],
  ['leaves an untracked file', (dir) => put(dir, { 'made-by-install.js': 'x' })],
  ['moves HEAD', (dir) => commitApp(dir, 'export const a = 8\n')],
]) {
  test(`a checkout whose preparation ${name} is not tested: one tester, in the run worktree`, async () => {
    const t = await withDeps(async (dir) => { await change(dir); return { code: 0, stdout: '', stderr: '' } })
    const out = await t.engine.execute(t.id, {})
    ready(out)
    serial(t, out)
    assert.ok(logged(out, /preparing the web checkout changed it from the revision under test/))
    assert.deepEqual(await t.worktrees(), [])
  })
}

const OK = { code: 0, stdout: '', stderr: '' }

test('the dependency installs of the two checkouts run at the same time', async () => {
  const both = meet(2)
  const t = await withDeps(async () => { await both(); return OK })
  ready(await t.engine.execute(t.id, {}))
  assert.equal(t.testers.length, 2)
})

test('one install fails while the other still runs: the other ends first, then both checkouts go and one tester runs', async () => {
  const both = meet(2)
  let intact
  const t = await withDeps(async (dir) => {
    await both()
    if (basename(dir) === 'web') return { code: 1, stdout: '', stderr: 'npm error boom\n' }
    await new Promise((r) => setTimeout(r, 500))
    intact = existsSync(join(dir, 'app.js'))
    return OK
  })
  const out = await t.engine.execute(t.id, {})
  ready(out)
  serial(t, out)
  assert.equal(intact, true, 'a checkout was removed under a running install')
  assert.ok(logged(out, /no separate checkouts \(dependency install failed: npm error boom\)/))
  for (const i of t.installs) assert.equal(existsSync(i.cwd), false)
  assert.deepEqual(await t.worktrees(), [])
})

test('a stop during the installs leaves no checkout and starts no tester in one', async () => {
  const both = meet(2)
  const t = await withDeps(async (dir, { signal }) => {
    await both()
    const gone = new Promise((r) => signal.addEventListener('abort', r, { once: true }))
    if (basename(dir) === 'web') t.engine.cancel(t.id)
    if (!signal.aborted) await gone
    return { code: 130, stdout: '', stderr: 'aborted\n' }
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'cancelled', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.installs.length, 2)
  assert.equal(t.testers.length, 0)
  for (const i of t.installs) assert.equal(existsSync(i.cwd), false)
  assert.deepEqual(await t.worktrees(), [])
})

test('laneCheckouts: a stale revision or submodules make no checkout', async () => {
  const t = await setup()
  const opts = { run, source: t.repo, lanes: ['web', 'android'], note: () => {}, install: async () => {}, worktree: () => assert.fail('a checkout was made') }
  await assert.rejects(laneCheckouts({ ...opts, sha: 'a'.repeat(40) }), /not at the revision under test/)
  put(t.repo, { '.gitmodules': '' })
  await git(run, t.repo, ['add', '-A'])
  await git(run, t.repo, ['commit', '-q', '-m', 'sub'])
  await assert.rejects(laneCheckouts({ ...opts, sha: await headOf(t.repo) }), /submodules are not copied/)
})

const CASES = (realTest) => realTestCases(spec(realTest))
const split = (realTest) => testGroups(CASES(realTest), CASES(realTest))?.map((g) => [g.lane, g.cases.map((c) => c.key)]) ?? null

test('testGroups: web and Android flows are two groups, however many flows each has', () => {
  assert.deepEqual(split(`${WEB}${ANDROID}### Web settings\n- AC2 · browser 390x844 · input: open settings · expected: shows b\n`), [['web', ['AC1#1', 'AC2#1']], ['android', ['AC1#2']]])
})

test('testGroups: an emulator, a viewport and an also-proves suffix keep the two sides independent', () => {
  assert.deepEqual(split(`${WEB}### Android\n- AC2 · Android emulator 1080x2400 · input: open · expected: shows b (also proves AC3)\n`), [['web', ['AC1#1']], ['android', ['AC2#1']]])
})

const HTTP = '### Orders API\n- AC1 · HTTP · input: GET /orders · expected: 200\n'

test('testGroups: HTTP, API docs and database flows join the web side', () => {
  assert.deepEqual(split(`${HTTP}### Docs\n- AC2 · Swagger UI in the browser · input: run it · expected: 200\n### Docs 2\n- AC3 · API docs · input: open · expected: listed\n### Rows\n- AC4 · database (Postgres) · input: select · expected: one row\n${ANDROID}`),
    [['web', ['AC1#1', 'AC2#1', 'AC3#1', 'AC4#1']], ['android', ['AC1#2']]])
})

test('testGroups: an HTTP case that names the web app or a media type is still on the web side', () => {
  assert.deepEqual(split(`### Orders API\n- AC1 · HTTP · input: GET /orders · expected: the order placed in the web application is listed as application/json\n${ANDROID}`), [['web', ['AC1#1']], ['android', ['AC1#2']]])
})

test('testGroups: an HTTP case that names the web app is still on the web side', () => {
  assert.deepEqual(split(`### Orders API\n- AC1 · HTTP · input: GET /orders · expected: the order placed in the web app is listed\n${ANDROID}`), [['web', ['AC1#1']], ['android', ['AC1#2']]])
})

test('testGroups: ordinary viewport and theme words do not stop a split', () => {
  assert.deepEqual(split(`### Web\n- AC1 · web browser, dark theme, mobile viewport 390px wide · input: open at phone width · expected: shows 2\n### Android\n- AC2 · Android app, light mode, portrait · input: open with the dark colour scheme · expected: shows b\n`),
    [['web', ['AC1#1']], ['android', ['AC2#1']]])
})

for (const [surface, lane] of [
  ['Web UI, 1280px and 390px', 'web'],
  ['Web UI, 390px and desktop', 'web'],
  ['Web UI, 1280 and 390px', 'web'],
  ['Web UI, 1280px and 390px, light and dark', 'web'],
  ['Web UI, 1280px and 390px, reduced motion', 'web'],
  ['Android emulator, system animations removed', 'android'],
]) {
  test(`testGroups: "${surface}" is plainly ${lane} and does not stop a split`, () => {
    assert.equal(platformOf(surface), lane)
    const [web, android] = lane === 'web' ? [surface, 'Android app'] : ['web browser', surface]
    assert.deepEqual(split(`### Web\n- AC1 · ${web} · input: a · expected: b\n### Android\n- AC1 · ${android} · input: c · expected: d\n`), [['web', ['AC1#1']], ['android', ['AC1#2']]])
  })
}

test('platformOf: a surface with no window of its own is no platform, so its pass needs no screenshot', () => {
  for (const s of ['HTTP', 'API', 'database']) assert.equal(platformOf(s), null, s)
})

for (const [name, realTest] of [
  ['only HTTP cases', `${HTTP}### Users API\n- AC2 · HTTP · input: GET /users · expected: 200\n`],
  ['only Android cases', `${ANDROID}### Android settings\n- AC2 · Android app · input: open · expected: shows b\n`],
  ['only web and HTTP cases', `${WEB}${HTTP}`],
  ['a flow that mixes HTTP and Android', `${WEB}### Sync\n- AC2 · HTTP · input: GET /a · expected: 200\n- AC2 · Android app · input: open · expected: shows\n`],
  ['a surface that names an app and an API', `${HTTP}### Android\n- AC2 · Android app and API · input: x · expected: y\n`],
  ['an HTTP case that names Android', `### Orders API\n- AC1 · HTTP · input: GET /orders · expected: the order made on Android is listed\n${ANDROID}`],
  ['an Android case that names Swagger', `${HTTP}### Android\n- AC2 · Android app · input: open the order made in Swagger · expected: it shows\n`],
  ['an Android case that needs what the API made', `${HTTP}### Android\n- AC2 · Android app · input: open the order made through the API · expected: it shows\n`],
  ['a database case that needs what the app made', `### Rows\n- AC1 · database · input: select the order · expected: the order placed in the app is stored\n${ANDROID}`],
  ['an HTTP case that needs what the app made', `### Orders API\n- AC1 · HTTP · input: GET /orders · expected: the order the app placed is listed\n${ANDROID}`],
  ['an Android case that needs what was created by the API', `### Orders API\n- AC1 · HTTP · input: POST /orders · expected: 201\n### Android\n- AC2 · Android app · input: open the list · expected: the order created by the API is shown\n`],
  ['an Android case that needs what the API created', `${HTTP}### Android\n- AC2 · Android app · input: open the list · expected: the order the API created is shown\n`],
  // a word between the article and "API" once split these: any API or database word now ties an Android case
  ...['the order created by the REST API', 'the order created by the Orders API', 'the order created by the backend API', 'the row in the database']
    .map((what) => [`an Android case that expects ${what} to show`, `${HTTP}### Android\n- AC2 · Android app · input: open the list · expected: ${what} is shown\n`]),
  ['a database case that needs what the application made', `### Rows\n- AC1 · database · input: select the order · expected: the order placed in the application is stored\n${ANDROID}`],
  ['a shared database', `### Rows\n- AC1 · shared database · input: select · expected: one row\n${ANDROID}`],
  ['a database case that needs carried state', `### Rows\n- AC1 · database · input: select the same order · expected: one row\n${ANDROID}`],
  // the Android side would use what the HTTP case made in the other tester's database
  ...['use the token returned by POST /login', 'open the list filled by `POST /orders`', 'send what `GET` /orders/{id} returned', 'retry after delete /orders/1']
    .map((what) => [`an Android case that says to ${what}`, `### Login\n- AC1 · HTTP · input: POST /login · expected: a token\n### Android\n- AC2 · Android app · input: ${what} · expected: it shows\n`]),
  ['a phone width on a real phone', `### Web\n- AC1 · browser, real phone width · input: x · expected: y\n${ANDROID}`],
  ['a mobile app of no named platform', `${HTTP}### App\n- AC2 · mobile app · input: x · expected: y\n`],
]) {
  test(`testGroups: ${name} stays with one tester`, () => assert.equal(split(realTest), null))
}

for (const [name, realTest] of [
  ['one group only', `${WEB}### More web\n- AC2 · browser · input: x · expected: y\n`],
  ['a CLI flow beside them', `${WEB}${ANDROID}### CLI\n- AC2 · CLI (node app.js) · input: run · expected: 2\n`],
  ['a surface that names no one platform', `${WEB}### Phone\n- AC1 · mobile UI · input: x · expected: y\n`],
  ['a surface that names both', `${WEB}### Phone\n- AC1 · Android browser · input: x · expected: y\n`],
  ['a surface "Web and Android UI"', `${WEB}${ANDROID}### Both\n- AC1 · Web and Android UI · input: x · expected: y\n`],
  ['a surface "web and mobile UI"', `${WEB}${ANDROID}### Both\n- AC1 · web and mobile UI · input: x · expected: y\n`],
  ['a web case on a device', `### Web\n- AC1 · web browser on a device · input: x · expected: y\n${ANDROID}`],
  ['a case that names the other side', `${WEB}### Android\n- AC1 · Android app · input: open the item made in the web app · expected: it shows\n`],
  ['a case that needs carried state', `${WEB}### Android\n- AC1 · Android app · input: sign in with the same account · expected: it shows\n`],
  ['the same flow name on both', `${WEB}### Web\n- AC1 · Android app · input: x · expected: y\n`],
  ['a web case that needs what the mobile app made', `### Web\n- AC1 · web browser · input: open the list · expected: the entry added in the mobile app is listed\n${ANDROID}`],
  ['a case that refers back to one above', `### Web\n- AC1 · web browser · input: open the list · expected: the entry added above is listed\n${ANDROID}`],
  ['an Android case that needs what the site made', `${WEB}### Android\n- AC1 · Android app · input: open the list · expected: the entry added on the site is listed\n`],
  ['a web case on a real phone', `### Web\n- AC1 · mobile web browser on a real phone · input: x · expected: y\n${ANDROID}`],
  ['a web case on a physical Pixel phone', `### Web\n- AC1 · browser on a physical Pixel phone · input: x · expected: y\n${ANDROID}`],
  ['both sides on one named device', `### Web\n- AC1 · web browser on Pixel 8 · input: x · expected: y\n### Android\n- AC1 · Android app on Pixel 8 · input: x · expected: y\n`],
  ['an Android case on a named device', `${WEB}### Android\n- AC1 · Android app on Pixel 8 · input: x · expected: y\n`],
  ['a mobile web case', `### Web\n- AC1 · mobile web browser · input: x · expected: y\n${ANDROID}`],
  ['shared state named in a surface', `### Web\n- AC1 · web browser (shared staging account) · input: x · expected: y\n${ANDROID}`],
  ['a case that depends on another criterion', `### Web\n- AC1 · web browser · input: create order 42 · expected: saved\n### Android\n- AC2 · Android app · input: open order 42 created in AC1 · expected: it shows\n`],
  ['a case that depends on a numbered case', `${WEB}### Android\n- AC2 · Android app · input: open the list · expected: the result of case 1 is listed\n`],
  ['a case that names the other flow', `### Checkout\n- AC1 · web browser · input: order · expected: saved\n### Android\n- AC2 · Android app · input: open the order from the Checkout flow · expected: it shows\n`],
]) {
  test(`testGroups: ${name} stays with one tester`, () => assert.equal(split(realTest), null))
}

test('testGroups: a flow shared by both platforms is not split when only one of its cases runs again', () => {
  const all = CASES(`### Shared\n- AC1 · browser · input: a · expected: b\n- AC1 · Android app · input: c · expected: d\n${ANDROID}`)
  assert.equal(testGroups(all, [all[0], all[2]]), null)
})

// ---------------------------------------------------------------- a tester that was cut off keeps its finished cases

const TWO = spec(`${WEB}- AC1 · web browser · input: reload the page · expected: the page still shows 2\n${ANDROID}- AC1 · Android app · input: reopen the screen · expected: the screen still shows 2\n`)
/** The second case of a side, by the order of TWO: web holds AC1#1 and AC1#2, Android AC1#3 and AC1#4. */
const SECOND = { web: ['AC1#2'], android: ['AC1#4'] }
const askedOf = (t, lane) => t.of(lane).map((i) => i.keys)

test('cut off: each side keeps its own finished cases, and one side\'s loss does not touch the other\'s', async () => {
  const stall = { ok: false, error: 'stalled' }
  const t = await setup({
    text: TWO,
    tester: (i, n) => {
      if (n === 1) return { unfinished: SECOND[i.lane], cut: stall }
      return i.lane === 'web' ? {} : stall
    },
  })
  const out = await t.engine.execute(t.id, {})
  waits(out)
  assert.deepEqual(askedOf(t, 'web'), [['AC1#1', 'AC1#2'], ['AC1#2']])
  assert.deepEqual(askedOf(t, 'android'), [['AC1#3', 'AC1#4'], ['AC1#4']])
  assert.deepEqual(t.statuses(), [['Web', 'pass', 'pass'], ['Android', 'pass', 'not-run']])
})

test('cut off: a usage limit on one side keeps its finished case; on resume it is asked only for the other', async () => {
  const t = await setup({ text: TWO, tester: (i, n) => (i.lane === 'web' && n === 1 ? { unfinished: SECOND.web, cut: { ok: false, error: 'usage limit reached', provider: 'claude' } } : {}) })
  const paused = await t.engine.execute(t.id, {})
  assert.equal(paused.stage, 'paused', JSON.stringify(paused.blocked ?? paused.notes))
  const out = await t.engine.execute(t.id, {})
  ready(out)
  assert.deepEqual(askedOf(t, 'web'), [['AC1#1', 'AC1#2'], ['AC1#2']])
  assert.equal(t.of('android').length, 1)
  assert.deepEqual(t.statuses(), [['Web', 'pass', 'pass'], ['Android', 'pass', 'pass']])
})
