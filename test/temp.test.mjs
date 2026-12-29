// Ardhan's temporary files (src/temp.js): the `tempDir` setting and the deletion of old entries.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, writeFileSync, mkdirSync, existsSync, readdirSync, symlinkSync, realpathSync, utimesSync, lutimesSync, chmodSync, readFileSync, renameSync, rmSync } from 'node:fs'
import fsp, { rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { useTempDir, systemTmp, pruneTemp, driveTemp } from '../src/temp.js'
import { Store } from '../src/store.js'
import { main } from '../bin/ardhan.mjs'
import { makeHost } from '../src/host.js'
import { scrubEnv } from '../src/proc.js'
import { testerEnv, streamRun, noForgeEnv } from '../src/cli-agents.js'

const VARS = ['TMPDIR', 'TEMP', 'TMP', 'ARDHAN_SYSTEM_TMP', 'ARDHAN_HOME']
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'ardhan-temptest-')))
const PRINT = ['-e', "process.stdout.write(require('node:os').tmpdir())"]
const CLI = fileURLToPath(new URL('../bin/ardhan.mjs', import.meta.url))

/** Run `work` with a throwaway ARDHAN_HOME and system temp folder; the process gets its own variables back after it. */
async function sandbox(work) {
  const before = Object.fromEntries(VARS.map((k) => [k, process.env[k]]))
  const root = scratch()
  const system = join(root, 'system')
  const home = join(root, 'home')
  for (const d of [system, home]) mkdirSync(d)
  try {
    // ARDHAN_SYSTEM_TMP keeps useTempDir off this machine's drive folder; only tests that pass their own one delete it
    Object.assign(process.env, { TMPDIR: system, TEMP: system, TMP: system, ARDHAN_HOME: home, ARDHAN_SYSTEM_TMP: system })
    return await work({ root, system, home })
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

const HOUR = 60 * 60_000
const WT = `wt-${'0a'.repeat(12)}-123-89abcdef`
/** Set the own modification time of `path`, `hours` before now (of a link: the link's, not its target's). */
const aged = (path, hours = 48, set = utimesSync) => { const at = new Date(Date.now() - hours * HOUR); set(path, at, at); return path }
/** A folder with one file in it, aged after the file is there. */
const folder = (path, hours = 48) => { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'f'), 'x'); return hours ? aged(path, hours) : path }
const file = (path, hours = 48) => { writeFileSync(path, 'x'); return aged(path, hours) }
const names = (dir) => readdirSync(dir).sort()

test('every test file that imports the CLI or host.js also imports own-temp.mjs', () => {
  const imports = (path) => new RegExp(`(?:\\bfrom|^import|\\bimport\\()\\s*['"]${path}['"]`, 'm')
  const here = dirname(fileURLToPath(import.meta.url))
  const users = readdirSync(here).filter((f) => f.endsWith('.test.mjs'))
    .map((f) => [f, readFileSync(join(here, f), 'utf8')])
    .filter(([, text]) => imports('\\.\\./(?:bin/ardhan\\.mjs|src/host\\.js)').test(text))
  assert.ok(users.length > 14, `only ${users.length} found`)
  assert.deepEqual(users.filter(([, text]) => !imports('\\./own-temp\\.mjs').test(text)).map(([f]) => f), [])
})

test('driveTemp: <drive>\\tmp of the repository, on Windows with the system temp folder on another drive', () => {
  const temp = 'C:\\Users\\u\\AppData\\Local\\Temp'
  const cases = [
    ['win32', 'D:\\tools\\ardhan', temp, 'D:\\tmp'],
    ['win32', 'E:\\tools\\ardhan', temp, 'E:\\tmp'],
    ['win32', 'D:\\tmpx\\ardhan', temp, 'D:\\tmp'],
    ['win32', 'C:\\tools\\ardhan', temp, undefined],
    ['win32', 'c:\\tools\\ardhan', temp, undefined],
    ['win32', '\\\\server\\share\\ardhan', temp, undefined],
    ['linux', 'D:\\tools\\ardhan', temp, undefined],
    ['darwin', 'D:\\tools\\ardhan', temp, undefined],
    ['win32', 'D:\\', temp, undefined],
    ['win32', 'D:\\tmp', temp, undefined],
    ['win32', 'D:\\TMP\\ardhan', temp, undefined],
  ]
  for (const [platform, repo, system, expected] of cases) assert.equal(driveTemp(platform, repo, system), expected, `${platform} ${repo}`)
})

test('makeHost: tempDir moves the temp folder of Ardhan and of what it starts to <tempDir>/ardhan-tmp', () => sandbox(async ({ root, system }) => {
  const tempDir = join(root, 'chosen')
  const { run, tempDir: used } = makeHost({ host: 'terminal', config: { tempDir, style: { rtk: false } } })
  const own = join(tempDir, 'ardhan-tmp')
  assert.equal(used, own)
  assert.equal(tmpdir(), own)
  assert.deepEqual(readdirSync(own), []) // the write probe is gone
  assert.deepEqual([process.env.TMPDIR, process.env.TEMP, process.env.TMP], [own, own, own])
  assert.equal(systemTmp(), system)
  assert.equal((await run([process.execPath, ...PRINT], { scrub: true })).stdout, own) // checks and installs
  for (const env of [scrubEnv(process.env), testerEnv(process.env, join(root, 'data'))]) assert.deepEqual([env.TMPDIR, env.TEMP, env.TMP], [own, own, own])
  const tester = await streamRun([process.execPath, ...PRINT], { cwd: root, inherit: false, env: testerEnv(process.env, join(root, 'data')) })
  assert.equal(tester.stdout, own, tester.stderr)
}))

const url = (f) => new URL(`../src/${f}`, import.meta.url).href
/** A child process with the inherited variables runs `code`, which prints a JSON list → that list, then its stderr. */
function spawned(code) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return [...JSON.parse(r.stdout), r.stderr]
}
/** A child that builds its host → [its temp folder, its system temp folder, stderr]. */
const child = (tempDir) => spawned(`import { tmpdir } from 'node:os'; import { makeHost } from '${url('host.js')}'; import { systemTmp } from '${url('temp.js')}'
  makeHost({ host: 'terminal', config: ${JSON.stringify({ tempDir, style: { rtk: false } })} })
  process.stdout.write(JSON.stringify([tmpdir(), systemTmp()]))`)
/** A child without `tempDir` → [the temp folder it got, what useTempDir returned, its system temp folder, ...`extra`, stderr]. */
const driveChild = (drive, ...extra) => spawned(`import { tmpdir } from 'node:os'; import { useTempDir, systemTmp } from '${url('temp.js')}'
  const got = tmpdir()
  const used = useTempDir(undefined, undefined, ${JSON.stringify(drive)})
  process.stdout.write(JSON.stringify([got, used, systemTmp(), ${extra}]))`)

test('a child Ardhan with the inherited variables keeps the same ardhan-tmp and the system temp folder', () => sandbox(({ root, system }) => {
  const tempDir = join(root, 'chosen')
  useTempDir(tempDir)
  assert.deepEqual(child(tempDir), [join(tempDir, 'ardhan-tmp'), system, ''])
}))

test('a child Ardhan that refuses the inherited ardhan-tmp goes back to the system temp folder', () => sandbox(({ root, system }) => {
  const tempDir = join(root, 'chosen')
  const own = useTempDir(tempDir)
  rmSync(own, { recursive: true })
  symlinkSync(folder(join(root, 'target')), own, 'junction') // after the parent's setup
  const [temp, remembered, said] = child(tempDir)
  assert.deepEqual([temp, remembered], [system, system])
  assert.match(said, /is a link/)
  assert.equal(useTempDir(tempDir, () => {}), null)
  assert.deepEqual([process.env.TMPDIR, process.env.TEMP, process.env.TMP], [system, system, system])
}))

test('systemTmp: a process given another temp folder on purpose does not use the remembered one', () => sandbox(({ root }) => {
  useTempDir(join(root, 'chosen'))
  const other = join(root, 'other')
  Object.assign(process.env, { TMPDIR: other, TEMP: other, TMP: other })
  assert.equal(systemTmp(), other)
}))

test('useTempDir: without the setting nothing changes and nothing is said', () => sandbox(({ system }) => {
  const said = []
  assert.equal(useTempDir(undefined, (t) => said.push(t)), null)
  assert.deepEqual([tmpdir(), process.env.ARDHAN_SYSTEM_TMP, said], [system, system, []])
}))

test('useTempDir: a tempDir that cannot be used gives one warning with the reason and keeps the system temp folder', () => sandbox(({ root, system }) => {
  writeFileSync(join(root, 'file'), '')
  const linked = join(root, 'linked')
  const target = join(root, 'target')
  mkdirSync(linked)
  mkdirSync(target)
  symlinkSync(target, join(linked, 'ardhan-tmp'), 'junction')
  const cases = [
    ['relative/folder', /not an absolute path/],
    [7, /not an absolute path/],
    [null, /not an absolute path/],
    ['', /not an absolute path/],
    [join(root, 'file', 'below'), /ENOTDIR|ENOENT|EEXIST/],
    [linked, /is a link/],
  ]
  for (const [tempDir, why] of cases) {
    const said = []
    assert.equal(useTempDir(tempDir, (t) => said.push(t)), null, String(tempDir))
    assert.equal(said.length, 1)
    assert.match(said[0], /tempDir .* in config\.json is not used/)
    assert.match(said[0], why)
    assert.deepEqual([tmpdir(), process.env.TEMP, process.env.TMP], [system, system, system])
  }
  assert.ok(existsSync(target) && readdirSync(target).length === 0) // nothing went through the link
}))

test('useTempDir: with the isolation of own-temp.mjs a usable drive folder is not used or created', () => {
  const drive = join(scratch(), 'drive', 'tmp')
  assert.equal(useTempDir(undefined, undefined, drive), null)
  assert.ok(!existsSync(drive))
})

/**
 * For the default without `tempDir`: the isolation is off and `drive` is a scratch stand-in for `<drive>\tmp`. Every call must
 * pass it (or null): a call without the third argument would take this machine's real folder.
 */
const onDrive = (work) => sandbox((dirs) => {
  delete process.env.ARDHAN_SYSTEM_TMP
  return work({ ...dirs, drive: join(dirs.root, 'drive', 'tmp') })
})
const temps = () => [tmpdir(), process.env.TMPDIR, process.env.TEMP, process.env.TMP]

test('useTempDir: without tempDir, ardhan-tmp in the drive folder is the temp folder, also of a child', () => onDrive(({ system, drive }) => {
  const said = []
  const own = join(drive, 'ardhan-tmp')
  assert.equal(useTempDir(undefined, (t) => said.push(t), drive), own)
  assert.deepEqual(temps(), [own, own, own, own])
  assert.deepEqual([readdirSync(own), said], [[], []])
  assert.deepEqual(driveChild(drive), [own, own, system, ''])
  // the drive letter's case can differ between two starts
  if (process.platform === 'win32') assert.deepEqual(driveChild(drive.toUpperCase()), [own, own, system, ''])
}))

test('useTempDir: a child that cannot use the inherited drive folder goes back to the system temp folder', () => onDrive(({ root, system, drive }) => {
  const own = useTempDir(undefined, undefined, drive)
  rmSync(own, { recursive: true })
  symlinkSync(folder(join(root, 'target')), own, 'junction') // after the parent's setup
  const [got, used, remembered, temp, said] = driveChild(drive, 'tmpdir()')
  assert.deepEqual([got, used, remembered, temp], [own, null, system, system])
  assert.match(said, /is a link/)
}))

test('useTempDir: a child without tempDir keeps the inherited ardhan-tmp, not the drive folder, and returns null', () => onDrive(({ root, system, drive }) => {
  const own = useTempDir(join(root, 'chosen'), undefined, drive)
  assert.deepEqual(driveChild(drive, 'tmpdir()'), [own, null, system, own, ''])
  rmSync(own, { recursive: true })
  symlinkSync(folder(join(root, 'target')), own, 'junction') // after the parent's setup
  const [, used, , said] = driveChild(drive)
  assert.equal(used, null)
  assert.ok(said.includes(own) && /is a link/.test(said), said) // the folder that was tried
  assert.doesNotMatch(said, /tempDir|config\.json/)
  assert.ok(!existsSync(drive))
}))

test('ardhan clean: a child with its own home does not prune the chosen ardhan-tmp of its parent', () => sandbox(({ root }) => {
  const own = useTempDir(join(root, 'chosen'))
  folder(join(own, 'x-old'))
  // on Windows, a system temp folder on another drive than the code's: the child then has a drive folder of its own
  const away = process.platform === 'win32' && { ARDHAN_SYSTEM_TMP: `${/^c/i.test(CLI) ? 'Z' : 'C'}:\\no-such-temp` }
  const r = spawnSync(process.execPath, [CLI, 'clean', '--host', 'terminal'], { encoding: 'utf8', env: { ...process.env, ...away } })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(names(own), ['x-old'])
}))

test('useTempDir: tempDir wins over the drive folder, and a refused one never falls back to it', () => onDrive(({ root, system, drive }) => {
  const tempDir = join(root, 'chosen')
  assert.equal(useTempDir(tempDir, undefined, drive), join(tempDir, 'ardhan-tmp'))
  const said = []
  assert.equal(useTempDir('relative', (t) => said.push(t), drive), null)
  assert.equal(said.length, 1)
  assert.match(said[0], /tempDir "relative" in config\.json is not used/)
  assert.deepEqual(temps(), [system, system, system, system])
  assert.ok(!existsSync(drive))
}))

test('useTempDir: a drive folder that cannot be used gives one line with the path and the reason', () => onDrive(async ({ root, system }) => {
  const target = folder(join(root, 'target'))
  const linked = join(root, 'linked')
  mkdirSync(linked)
  symlinkSync(target, join(linked, 'ardhan-tmp'), 'junction')
  writeFileSync(join(root, 'file'), '')
  const refused = (drive, why) => {
    const said = []
    assert.equal(useTempDir(undefined, (t) => said.push(t), drive), null)
    assert.equal(said.length, 1)
    assert.ok(said[0].includes(join(drive, 'ardhan-tmp')), said[0])
    assert.match(said[0], why)
    assert.doesNotMatch(said[0], /tempDir|config\.json|\n/)
    assert.deepEqual(temps(), [system, system, system, system])
  }
  refused(linked, /is a link/)
  refused(join(root, 'file', 'below'), /ENOTDIR|ENOENT|EEXIST/) // cannot be created
  await patched(fs, 'mkdtempSync', (real) => (prefix, ...rest) => { // cannot be written
    if (basename(prefix) === 'probe-') throw new Error('EACCES: permission denied')
    return real(prefix, ...rest)
  }, async () => refused(join(root, 'locked'), /EACCES/))
  assert.deepEqual(names(target), ['f'])
  const said = []
  assert.equal(useTempDir(undefined, (t) => said.push(t), null), null) // no drive folder on this machine
  assert.deepEqual([tmpdir(), said], [system, []])
}))

test('pruneTemp: the drive folder is treated like a configured one', () => onDrive(async ({ root, drive }) => {
  const own = useTempDir(undefined, undefined, drive)
  const target = folder(join(root, 'target'))
  folder(join(drive, 'mine-old')) // beside ardhan-tmp
  folder(join(own, 'x-old'))
  folder(join(own, 'x-during'), -1) // made after the live run started
  symlinkSync(target, join(own, 'link-old'), 'junction')
  aged(join(own, 'link-old'), 48, lutimesSync)
  const store = new Store(join(own, 'state')) // Ardhan's home in there
  store.save({ id: 'A-live', createdAt: Date.now(), executor: { pid: process.pid, at: Date.now() - 1000 } })
  aged(store.root)
  assert.equal(await pruneTemp(store, own, { now: Date.now() + 100 * HOUR }), 2)
  assert.deepEqual(names(own), ['state', 'x-during'])
  assert.deepEqual(names(drive), ['ardhan-tmp', 'mine-old'])
  assert.deepEqual(names(target), ['f'])
}))

test('pruneTemp: old entries go from the three places, and nothing else', () => sandbox(async ({ root, system, home }) => {
  const own = join(root, 'chosen', 'ardhan-tmp')
  const baseline = join(home, 'baseline')
  folder(join(system, 'ardhan-old'))
  file(join(system, 'ardhan-file'))
  folder(join(system, 'ardhan-new'), 0)
  folder(join(system, 'other-old'))
  folder(join(system, 'ardhan-tmp')) // the temp folder of another config
  folder(join(own, 'x-old'))
  file(join(own, 'y-old'))
  folder(join(own, 'x-new'), 23)
  folder(join(root, 'chosen', 'mine-old')) // the user's own files beside ardhan-tmp
  folder(join(baseline, WT))
  file(join(baseline, `wt-${'1'.repeat(24)}-1-00000000`)) // the name of a checkout, but a file
  for (const n of ['wt-short-1-00000000', `${WT}-kept`, 'other']) folder(join(baseline, n))
  file(join(baseline, 'abc.json'))
  assert.equal(await pruneTemp(new Store(home), own), 5)
  assert.deepEqual(names(system), ['ardhan-new', 'ardhan-tmp', 'other-old'])
  assert.deepEqual(names(own), ['x-new'])
  assert.deepEqual(names(join(root, 'chosen')), ['ardhan-tmp', 'mine-old'])
  assert.deepEqual(names(baseline), ['abc.json', 'other', `wt-${'1'.repeat(24)}-1-00000000`, `${WT}-kept`, 'wt-short-1-00000000'].sort())
}))

test('pruneTemp: what is newer than the start of the oldest live run stays, however old', () => sandbox(async ({ system, home }) => {
  const store = new Store(home)
  const started = Date.now()
  const run = (id, executor) => store.save({ id, createdAt: started, executor })
  run('A-live', { pid: process.pid, at: started })
  run('A-later', { pid: process.pid, at: started + 10 * HOUR })
  run('A-ended', { pid: process.pid, at: started - HOUR / 2, endedAt: started })
  run('A-gone', { pid: spawnSync(process.execPath, ['-e', '']).pid, at: started - HOUR / 2 })
  folder(join(system, 'ardhan-before'), 1)
  folder(join(system, 'ardhan-during'), -1) // an hour after the run started
  const now = started + 100 * HOUR // days later, both entries are long idle
  assert.equal(await pruneTemp(store, null, { now }), 1)
  assert.deepEqual(names(system), ['ardhan-during'])
  for (const id of ['A-live', 'A-later']) store.update(id, (x) => { x.executor.endedAt = now })
  assert.equal(await pruneTemp(store, null, { now }), 1) // no live run: the 24 hours alone decide
  assert.deepEqual(names(system), [])
}))

test('pruneTemp: a link or junction goes as a link, its target keeps its content, at the top and nested', () => sandbox(async ({ root, system, home }) => {
  const target = folder(join(root, 'target'))
  const link = (path) => { symlinkSync(target, path, 'junction'); return path }
  mkdirSync(join(system, 'ardhan-link', 'deeper'), { recursive: true })
  link(join(system, 'ardhan-link', 'to'))
  link(join(system, 'ardhan-link', 'deeper', 'to'))
  aged(join(system, 'ardhan-link'))
  aged(link(join(system, 'ardhan-direct')), 48, lutimesSync)
  assert.equal(await pruneTemp(new Store(home), null), 2)
  assert.deepEqual(names(system), [])
  assert.equal(readFileSync(join(target, 'f'), 'utf8'), 'x')
}))

/** Run `work` while `module[name]` is `wrap(real)`, also for the modules that imported it by name. */
async function patched(module, name, wrap, work) {
  const real = module[name]
  module[name] = wrap(real)
  syncBuiltinESMExports()
  try { return await work() } finally { module[name] = real; syncBuiltinESMExports() }
}

// another process puts a junction where a folder was, at the two moments of the walk
for (const [when, swapAt, afterList, removed] of [
  ['after its parent was listed', 'ardhan-race', true, 1],
  ['between the look at it and its listing', 'sub', false, 0],
]) {
  test(`pruneTemp: a folder replaced by a junction ${when} is not followed`, () => sandbox(async ({ root, system, home }) => {
    const target = folder(join(root, 'target'))
    const entry = join(system, 'ardhan-race')
    folder(join(entry, 'sub'), 0)
    aged(entry)
    const walked = []
    const swap = (path) => {
      walked.push(path)
      renameSync(path, join(root, 'aside'))
      symlinkSync(target, path, 'junction')
    }
    const count = await patched(fsp, 'readdir', (real) => async (path, ...rest) => {
      const here = !walked.length && basename(String(path)) === swapAt
      if (here && !afterList) swap(String(path))
      const list = await real(path, ...rest)
      if (here && afterList) swap(join(String(path), 'sub'))
      return list
    }, () => pruneTemp(new Store(home), null))
    assert.equal(walked.length, 1)
    assert.notEqual(dirname(walked[0]), entry) // walked where the old path does not lead
    assert.equal(readFileSync(join(target, 'f'), 'utf8'), 'x')
    assert.equal(count, removed)
    assert.deepEqual(names(system), removed ? [] : ['ardhan-race'])
  }))
}

for (const [what, below] of [['is', []], ['lies below', ['state', 'deeper']]]) {
  test(`pruneTemp: an ARDHAN_HOME that ${what} <tempDir>/ardhan-tmp keeps its data`, () => sandbox(async ({ root }) => {
    const own = join(root, 'chosen', 'ardhan-tmp')
    const home = join(own, ...below)
    const store = new Store(home)
    store.save({ id: 'A-kept', createdAt: Date.now() })
    folder(join(home, 'proof'))
    file(join(home, 'config.json'))
    aged(store.runsDir)
    if (below.length) { aged(join(own, below[0])); folder(join(own, 'x-old')) }
    assert.equal(await pruneTemp(store, own), below.length ? 1 : 0)
    assert.equal(store.get('A-kept')?.id, 'A-kept')
    assert.ok(existsSync(join(home, 'proof', 'f')) && existsSync(join(home, 'config.json')))
  }))
}

test('pruneTemp: a live run record that cannot be read stops the whole prune', () => sandbox(async ({ system, home }) => {
  const store = new Store(home)
  const started = Date.now()
  store.save({ id: 'A-live', createdAt: started, executor: { pid: process.pid, at: started } })
  store.newRunId('reserved') // holds `null`: no reason to stop
  folder(join(system, 'ardhan-during'), -1)
  const now = started + 100 * HOUR
  await patched(fsp, 'readFile', (real) => async (path, ...rest) => {
    if (String(path) === store.path('A-live')) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' })
    return real(path, ...rest)
  }, () => assert.rejects(pruneTemp(store, null, { now }), /A-live\.json cannot be read \(EPERM/))
  assert.deepEqual(names(system), ['ardhan-during'])
  assert.equal(await pruneTemp(store, null, { now }), 0) // readable again: the live run's start protects it
}))

test('ardhan clean: with a broken run record it deletes nothing, says why and still succeeds', () => sandbox(({ system, home }) => {
  new Store(home)
  writeFileSync(join(home, 'runs', 'A-broken.json'), '{')
  folder(join(system, 'ardhan-old'))
  const r = spawnSync(process.execPath, [CLI, 'clean', '--host', 'terminal'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /old temporary files were not deleted: .*A-broken\.json cannot be read/)
  assert.deepEqual(names(system), ['ardhan-old'])
}))

test('ardhan _exec: the run does not wait for the read of the run records', () => sandbox(async ({ system }) => {
  new Store().save({ id: 'A-other', createdAt: 1 })
  const old = folder(join(system, 'ardhan-old'))
  const gate = Promise.withResolvers()
  let asked = 0
  await patched(fsp, 'readFile', (real) => async (path, ...rest) => {
    if (String(path).endsWith('A-other.json')) { asked++; await gate.promise }
    return real(path, ...rest)
  }, async () => {
    // the run's first step (it looks its record up and refuses) is done while the census is held back
    await assert.rejects(main(['_exec', 'A-none', '--host', 'terminal']), /no run A-none/)
    assert.ok(existsSync(old))
    gate.resolve()
    for (let i = 0; i < 500 && existsSync(old); i++) await new Promise((r) => setTimeout(r, 10))
  })
  assert.equal(asked, 1)
  assert.ok(!existsSync(old))
}))

test('ardhan skills export and import make their staging folder in the tempDir of the home they work on', () => sandbox(async ({ root, system }) => {
  const user = join(root, 'user')
  const tempDir = join(root, 'chosen')
  const bundle = join(root, 'skills.tgz')
  mkdirSync(join(user, '.claude', 'skills', 'mine'), { recursive: true })
  writeFileSync(join(user, '.claude', 'skills', 'mine', 'SKILL.md'), '# mine')
  mkdirSync(join(user, '.ardhan'))
  writeFileSync(join(user, '.ardhan', 'config.json'), JSON.stringify({ tempDir }))
  for (const verb of ['export', 'import']) {
    Object.assign(process.env, { TMPDIR: system, TEMP: system, TMP: system })
    const staged = []
    await patched(fs, 'mkdtempSync', (real) => (prefix, ...rest) => {
      if (basename(prefix) === 'ardhan-skills-') staged.push(dirname(prefix))
      return real(prefix, ...rest)
    }, async () => assert.equal(await main(['skills', verb, bundle, '--home', user], () => {}), 0))
    assert.deepEqual(staged, [join(tempDir, 'ardhan-tmp')], verb)
  }
}))

// an ACL that denies deleting the junction: `fs.rm` answers by emptying the folder it points to
test('pruneTemp: a junction that cannot be deleted stays, and so does what it points to', { skip: process.platform !== 'win32' && 'Windows ACLs' }, () => sandbox(async ({ root, system, home }) => {
  const target = folder(join(root, 'target'))
  const box = join(system, 'ardhan-link')
  const link = join(box, 'to')
  mkdirSync(box)
  symlinkSync(target, link, 'junction')
  aged(box)
  const icacls = (...args) => execFileSync('icacls', args, { stdio: 'pipe' })
  icacls(link, '/deny', '*S-1-1-0:(DE)', '/L')
  icacls(box, '/deny', '*S-1-1-0:(DC)')
  try {
    assert.equal(await pruneTemp(new Store(home), null), 0)
    assert.deepEqual([names(box), names(target)], [['to'], ['f']])
  } finally {
    icacls(box, '/remove:d', '*S-1-1-0')
    icacls(link, '/remove:d', '*S-1-1-0', '/L')
  }
}))

test('pruneTemp: read-only files do not keep an entry', () => sandbox(async ({ system, home }) => {
  const dir = folder(join(system, 'ardhan-ro'))
  chmodSync(join(dir, 'f'), 0o444) // git's object files are
  assert.equal(await pruneTemp(new Store(home), null), 1)
  assert.deepEqual(names(system), [])
}))

test('pruneTemp: missing folders are nothing to do, and two prunes at once are no error', () => sandbox(async ({ root, system, home }) => {
  const store = new Store(home)
  assert.equal(await pruneTemp(store, join(root, 'no-such', 'ardhan-tmp')), 0)
  for (let i = 0; i < 20; i++) folder(join(system, `ardhan-${i}`))
  const [a, b] = await Promise.all([pruneTemp(store, null), pruneTemp(store, null)])
  assert.ok(a + b >= 20, `${a} + ${b}`)
  assert.deepEqual(names(system), [])
}))

test('pruneTemp: an entry that cannot be deleted is skipped, the others go', { skip: process.getuid?.() === 0 && 'root deletes anything' }, () => sandbox(async ({ system, home }) => {
  const stuck = folder(join(system, 'ardhan-stuck'))
  folder(join(system, 'ardhan-old'))
  // Windows refuses to delete a running process's folder; elsewhere a folder without write permission refuses
  const holder = process.platform === 'win32' ? spawn(process.execPath, ['-e', "console.log('up'); setInterval(() => {}, 1000)"], { cwd: stuck }) : null
  if (holder) await new Promise((r) => holder.stdout.once('data', r))
  else chmodSync(stuck, 0o500)
  try {
    assert.equal(await pruneTemp(new Store(home), null), 1)
    assert.deepEqual(names(system), ['ardhan-stuck'])
  } finally {
    if (holder) { holder.kill(); await new Promise((r) => holder.once('exit', r)) } else chmodSync(stuck, 0o700)
  }
}))

test('ardhan clean: deletes old entries with tempDir set and says how many; says nothing when there are none', () => sandbox(async ({ root, system, home }) => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ host: 'terminal', tempDir: join(root, 'chosen'), style: { rtk: false } }))
  folder(join(system, 'ardhan-old'))
  folder(join(system, 'other-old'))
  folder(join(system, 'ardhan-new'), 0)
  folder(join(root, 'chosen', 'ardhan-tmp', 'x-old'))
  folder(join(home, 'baseline', WT))
  file(join(home, 'baseline', 'abc.json'))
  const clean = async () => { const lines = []; assert.equal(await main(['clean'], (t) => lines.push(t)), 0); return lines }
  assert.deepEqual(await clean(), ['No finished worktrees to clean.', 'Removed 3 temporary entries idle for over 24 hours.'])
  assert.deepEqual(names(system), ['ardhan-new', 'other-old'])
  assert.deepEqual(names(join(home, 'baseline')), ['abc.json'])
  assert.deepEqual(await clean(), ['No finished worktrees to clean.'])
}))

// [case, the folder in the system temp folder that must stay, the tempDir that is or lies in it (may first make links)]
const HOLDS_TEMP_DIR = [
  ['is tempDir', 'ardhan-files', ({ holder }) => holder],
  ['holds tempDir', 'ardhan-files', ({ holder }) => join(holder, 'deeper')],
  ['is tempDir, written through a link', 'ardhan-files', ({ holder, root }) => { symlinkSync(holder, join(root, 'alias'), 'junction'); return join(root, 'alias') }],
  ['is tempDir, refused because ardhan-tmp is a link', 'ardhan-files', ({ holder, root }) => { symlinkSync(folder(join(root, 'target')), join(holder, 'ardhan-tmp'), 'junction'); return holder }],
  ...(process.platform === 'win32' ? [['is tempDir, written in another case', 'ardhan-files', ({ holder }) => holder.toUpperCase()]] : []),
]
for (const [what, name, chosen] of HOLDS_TEMP_DIR) {
  test(`ardhan clean: an old ardhan-* folder in the system temp folder that ${what} keeps the user's files`, () => sandbox(async ({ root, system, home }) => {
    const holder = join(system, name)
    mkdirSync(holder)
    const tempDir = chosen({ holder, root })
    mkdirSync(tempDir, { recursive: true })
    writeFileSync(join(tempDir, 'mine.txt'), 'x')
    writeFileSync(join(home, 'config.json'), JSON.stringify({ host: 'terminal', tempDir, style: { rtk: false } }))
    useTempDir(tempDir, () => {}) // ardhan-tmp is there from an earlier day; the refused case changes nothing
    Object.assign(process.env, { TMPDIR: system, TEMP: system, TMP: system })
    aged(holder)
    assert.equal(await main(['clean'], () => {}), 0)
    assert.equal(readFileSync(join(tempDir, 'mine.txt'), 'utf8'), 'x')
  }))
}

for (const [what, below] of [['is', []], ['holds', ['home']]]) {
  test(`ardhan clean: an old ardhan-* folder in the system temp folder that ${what} ARDHAN_HOME keeps the run records`, () => sandbox(async ({ system }) => {
    const holder = join(system, 'ardhan-state')
    process.env.ARDHAN_HOME = join(holder, ...below)
    new Store().save({ id: 'A-kept', createdAt: Date.now() })
    aged(holder)
    assert.equal(await main(['clean'], () => {}), 0)
    assert.equal(new Store().get('A-kept')?.id, 'A-kept')
  }))
}

test('pruneTemp: the shared empty forge folder of the agents stays while a live run uses it', () => sandbox(async ({ system, home }) => {
  const store = new Store(home)
  const shared = noForgeEnv().GH_CONFIG_DIR
  aged(shared) // made days ago by an earlier run
  store.save({ id: 'A-live', createdAt: Date.now(), executor: { pid: process.pid, at: Date.now() - 1000 } }) // not long ago: a start before the boot counts as dead
  assert.equal(noForgeEnv().GH_CONFIG_DIR, shared) // the live run's next agent
  assert.equal(await pruneTemp(store, null, { now: Date.now() + 100 * HOUR }), 0)
  assert.deepEqual(names(system), ['ardhan-no-forge'])
}))

test('ardhan _exec: deletes old entries beside the run, also when the run fails', () => sandbox(({ system }) => {
  folder(join(system, 'ardhan-old'))
  const r = spawnSync(process.execPath, [CLI, '_exec', 'A-none', '--host', 'terminal'], { encoding: 'utf8' })
  assert.match(r.stderr, /no run A-none/)
  assert.deepEqual(names(system), [])
}))
