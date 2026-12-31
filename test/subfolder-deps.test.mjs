// A repository whose packages sit in subfolders, with no package.json at its root: each package folder a check names gets
// dependencies in run, task, review and base checkouts, and every link goes before a checkout is removed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, writeFileSync, mkdirSync, readdirSync, readFileSync, lstatSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine, sha256, freshAttempts } from '../src/engine.js'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { depFolders, linkFolderDeps, unlinkDepLinks, treeStatus } from '../src/repo.js'
import { baseFailuresAt, regressionGate } from '../src/loop.js'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const clear = { structured: { ready: true, summary: 'looks right', findings: [] } }
const finding = { structured: { ready: false, summary: 'not done', findings: [{ severity: 'MAJOR', title: 'needs another package', file: 'app.js', line: 1, detail: 'x' }] } }

// `node check.mjs <folder>`: fails without that folder's dependencies, and in `web` when the change is bad (a = 2 with BREAK set)
const CHECK = `import {existsSync, readFileSync} from 'node:fs'
const folder = process.argv[2]
if (!existsSync(folder + '/node_modules/.ok')) { console.log('--- FAIL: TestDeps_' + folder); process.exit(1) }
if (folder === 'web' && readFileSync('app.js', 'utf8').includes('broken')) { console.log('--- FAIL: TestChange'); process.exit(1) }`

const PKG = (name, version = '1.0.0') => `{"name":"${name}","version":"${version}","dependencies":{"left-pad":"1.3.0"}}\n`
const LOCK = '{"lockfileVersion":3}\n'
const BARE = { '.gitignore': 'dist\n' } // no ignore rule covers the dependencies

const put = (root, file, text = '') => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text) }
const packageFiles = (folder) => ({ [`${folder}/package.json`]: PKG(folder), [`${folder}/package-lock.json`]: LOCK })
/** The main checkout's install of `folder`, as npm leaves it. */
const installed = (repo, folder, marker = '.package-lock.json') => {
  if (marker) put(repo, `${folder}/node_modules/${marker}`)
  put(repo, `${folder}/node_modules/.ok`)
  put(repo, `${folder}/node_modules/left-pad/index.js`, 'x')
}
/** Every file below the main checkout's node_modules folders: a removal through a link would shrink it. */
const mainFiles = (repo) => ['web', 'api'].flatMap((f) => (existsSync(join(repo, f, 'node_modules')) ? readdirSync(join(repo, f, 'node_modules'), { recursive: true }).map((n) => `${f}/${n}`) : [])).sort()
const isLink = (path) => lstatSync(path).isSymbolicLink()

async function makeRepo({ checks = { web: 'node check.mjs web', api: 'node check.mjs api' }, config = {}, files = {}, folders = ['web', 'api'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-sub-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false']]) await git(run, dir, ['config', k, v])
  const all = { 'check.mjs': CHECK, '.gitignore': 'node_modules\n', 'app.js': 'export const a = 1\n',
    '.ardhan/project.json': JSON.stringify({ checks, maxRounds: 4, lessons: false, ...config }), ...Object.assign({}, ...folders.map(packageFiles)), ...files }
  for (const [f, text] of Object.entries(all)) put(dir, f, text)
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function fakeSubagents(script) {
  const calls = []
  return {
    calls,
    of: (role) => calls.filter((c) => c.role === role),
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      calls.push({ role, cwd: spec.request.cwd })
      const answer = await script(role, spec.request, calls.filter((c) => c.role === role).length)
      return { childId: `c${calls.length}`, result: Promise.resolve({ stopReason: answer.stopReason ?? 'completed', diagnostic: answer.error, output: [{ type: 'text', text: answer.text ?? 'done' }], structured: answer.structured }), dispose: async () => {} }
    },
  }
}

/** The real runner, except an install (recorded; it makes node_modules). `fail`: the folder (or a test of the cwd) whose install fails. */
function recordingRunner({ fail, onInstall } = {}) {
  const installs = []
  const removed = [] // per `git worktree remove`: the node_modules links the tree still had then
  const links = (root) => (existsSync(root) ? readdirSync(root, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules') return e.isSymbolicLink() ? [join(root, e.name)] : []
    return e.isDirectory() && e.name !== '.git' ? links(join(root, e.name)) : []
  }) : [])
  const rec = async (argv, opts = {}) => {
    const [cmd, ...rest] = argv[0] === 'cmd' && argv[3] === '/c' ? argv.slice(4) : argv // win32: `cmd /d /s /c npm ci …`
    if (cmd === 'npm' && rest[0] === 'ci') {
      installs.push(opts.cwd)
      onInstall?.(opts.cwd)
      if (fail && (typeof fail === 'function' ? fail(opts.cwd) : opts.cwd.endsWith(fail))) return { code: 1, stdout: '', stderr: 'npm error code EBADENGINE', ms: 0, timedOut: false }
      put(opts.cwd, 'node_modules/.ok')
      return { code: 0, stdout: '', stderr: '', ms: 0, timedOut: false }
    }
    if (argv.includes('worktree') && argv.includes('remove')) removed.push(links(argv.at(-1)))
    return run(argv, opts)
  }
  return { rec, installs, removed, installsIn: (dir) => installs.filter((d) => d === dir).length }
}

function setup(repo, { script = async () => clear, runner = run } = {}) {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = fakeSubagents(script)
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  return { store, engine, subagents, id: r.id }
}

const implement = (text = 'export const a = 2\n') => async (role, req) => {
  if (role === 'implementer') { writeFileSync(join(req.cwd, 'app.js'), text); return {} }
  return clear
}
const notes = (out) => out.notes.map((n) => n.text)

async function linkedWorktree(repo, name = 'wt', args = ['--detach']) {
  const path = join(mkdtempSync(join(tmpdir(), 'ardhan-sub-wt-')), name)
  assert.equal((await git(run, repo, ['worktree', 'add', '-q', ...args, path])).code, 0)
  return path
}

test('AC1: package folders the checks name are linked before the first check; others are left alone and logged once', async () => {
  const repo = await makeRepo({ folders: ['web', 'api', 'tools'] })
  installed(repo, 'web'); installed(repo, 'api'); installed(repo, 'tools')
  const { rec, installs } = recordingRunner()
  const t = setup(repo, { script: implement(), runner: rec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  assert.ok(isLink(join(wt, 'web', 'node_modules')))
  assert.ok(isLink(join(wt, 'api', 'node_modules')))
  assert.ok(!existsSync(join(wt, 'tools', 'node_modules')))
  assert.equal(installs.length, 0)
  assert.equal(t.subagents.of('repairer').length, 0)
  assert.equal(notes(out).filter((n) => n === 'tools: package folder left alone, no check names it').length, 1)
})

test('E1: no node_modules in the main checkout: each named folder is installed', async () => {
  const repo = await makeRepo()
  const { rec, installsIn } = recordingRunner()
  const t = setup(repo, { script: implement(), runner: rec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(installsIn(join(out.worktree.path, 'web')), 1)
  assert.equal(installsIn(join(out.worktree.path, 'api')), 1)
})

test('AC2: a root package.json: subfolder packages are not touched, whatever the checks name', async () => {
  const repo = await makeRepo({ files: { 'package.json': '{"name":"root","version":"1.0.0"}\n' } })
  installed(repo, 'web')
  const t = setup(repo)
  assert.deepEqual(await depFolders(run, repo, [{ command: 'node check.mjs web' }]), { folders: [''], skipped: [] })
  const path = await linkedWorktree(repo)
  await t.engine.prepareDeps(t.id, { path })
  assert.ok(!existsSync(join(path, 'web', 'node_modules')))
  assert.deepEqual(notes(t.store.get(t.id)), [])
})

test('depFolders: whole word or path only; no lockfile (E4), nesting (E5) and related commands', async () => {
  const repo = await makeRepo({
    folders: ['web', 'web/e2e', 'apps/api'],
    files: { 'docs/package.json': PKG('docs'), 'webpack/package.json': PKG('webpack'), 'webpack/package-lock.json': LOCK },
  })
  const of = async (...checks) => depFolders(run, repo, checks)
  assert.deepEqual((await of({ command: 'npm --prefix web test' })).folders, ['web'])
  assert.deepEqual((await of({ command: 'cd ./web && npm test' })).folders, ['web'])
  assert.deepEqual((await of({ command: 'tsc -p apps\\api\\tsconfig.json' })).folders, ['apps/api'])
  assert.deepEqual((await of({ command: 'npm test', related: 'vitest --root=web {files}' })).folders, ['web'])
  assert.deepEqual((await of({ command: 'webpack --mode my-web apps/web' })).folders, ['webpack'])
  assert.deepEqual((await of({ command: 'npm --prefix web/e2e test' })).folders, ['web', 'web/e2e'])
  const docs = await of({ command: 'cd docs && npm test' })
  assert.deepEqual(docs.folders, [])
  assert.ok(docs.skipped.some((s) => s.folder === 'docs' && s.why === 'it has no lockfile of its own'))
})

test('E3: a package folder that is a link is skipped and logged, and nothing is installed through it', async () => {
  const repo = await makeRepo({ folders: ['web'] })
  const path = await linkedWorktree(repo)
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  put(outside, 'package.json', PKG('web')); put(outside, 'package-lock.json', LOCK)
  rmSync(join(path, 'web'), { recursive: true })
  symlinkSync(outside, join(path, 'web'), 'junction')
  const { rec, installs } = recordingRunner()
  const t = setup(repo, { runner: rec })
  await t.engine.prepareDeps(t.id, { path })
  assert.equal(installs.length, 0)
  assert.ok(!existsSync(join(outside, 'node_modules')))
  assert.deepEqual(notes(t.store.get(t.id)), ['web: package folder left alone, it is a link, or is reached through one'])
})

test('AC3: the marker lockfile and package.json decide the link; no marker or a difference means no link', async () => {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const files = { 'web/yarn.lock': 'a\n', 'web/pnpm-lock.yaml': 'a\n' }
  const cases = [
    ['an npm marker, only yarn.lock changed (E2)', '.package-lock.json', { 'yarn.lock': 'b\n' }, true],
    ['an npm marker, package-lock.json changed', '.package-lock.json', { 'package-lock.json': '{}\n' }, false],
    ['a yarn marker, only package-lock.json changed', '.yarn-integrity', { 'package-lock.json': '{}\n' }, true],
    ['a yarn marker, yarn.lock changed (E2)', '.yarn-integrity', { 'yarn.lock': 'b\n' }, false],
    ['a pnpm marker, all equal', '.modules.yaml', {}, true],
    ['a pnpm marker, pnpm-lock.yaml changed', '.modules.yaml', { 'pnpm-lock.yaml': 'b\n' }, false],
    ['package.json changed', '.package-lock.json', { 'package.json': PKG('web', '2.0.0') }, false],
    ['no marker', null, {}, false],
  ]
  for (const [name, marker, changed, linked] of cases) {
    const repo = await makeRepo({ folders: ['web'], files })
    installed(repo, 'web', marker)
    const path = await linkedWorktree(repo)
    for (const [f, text] of Object.entries(changed)) put(path, `web/${f}`, text)
    assert.equal(await linkFolderDeps(run, repo, path, 'web'), linked, name)
    assert.equal(existsSync(join(path, 'web', 'node_modules')), linked, name)
  }
})

test('AC3: a folder that is a JS workspace, or a repo that needs real installs, is not linked', async () => {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const workspace = await makeRepo({ folders: ['web'], files: { 'web/package.json': '{"name":"web","workspaces":["a"]}\n' } })
  installed(workspace, 'web')
  assert.equal(await linkFolderDeps(run, workspace, await linkedWorktree(workspace), 'web'), false)
  const repo = await makeRepo({ folders: ['web'] })
  installed(repo, 'web')
  put(process.env.ARDHAN_HOME, 'repo-prefs.json', JSON.stringify({ [repo]: { realDeps: true } }))
  assert.equal(await linkFolderDeps(run, repo, await linkedWorktree(repo), 'web'), false)
})

test('AC3: a review worktree installs each folder, never links', async () => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const { rec, installsIn } = recordingRunner()
  const t = setup(repo, { runner: rec })
  const path = await linkedWorktree(repo)
  await t.engine.prepareDeps(t.id, { path }, { link: false })
  for (const f of ['web', 'api']) {
    assert.equal(installsIn(join(path, f)), 1)
    assert.ok(!isLink(join(path, f, 'node_modules')))
  }
})

test('AC4, E7: cancelled and finished runs, then clean: no link is left when git removes the tree, the main packages stay', async () => {
  for (const stopped of [false, true]) {
    const repo = await makeRepo()
    installed(repo, 'web'); installed(repo, 'api')
    const before = mainFiles(repo)
    const { rec, removed } = recordingRunner()
    const t = setup(repo, { script: stopped ? async () => ({ stopReason: 'error', error: "You've hit your usage limit (429)" }) : implement(), runner: rec })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, stopped ? 'paused' : 'ready', JSON.stringify(out.blocked))
    assert.ok(isLink(join(out.worktree.path, 'web', 'node_modules')))
    if (stopped) await t.engine.stop(t.id, 'cancelled', 'stopped by you')
    // a link in a folder no check names any more (the checks or the packages changed) goes too
    mkdirSync(join(out.worktree.path, 'gone', 'deeper'), { recursive: true })
    symlinkSync(join(repo, 'web', 'node_modules'), join(out.worktree.path, 'gone', 'deeper', 'node_modules'), 'junction')
    assert.equal(await t.engine.removeWorktree(t.id), true)
    assert.ok(!existsSync(out.worktree.path))
    assert.deepEqual(removed, [[]])
    assert.deepEqual(mainFiles(repo), before)
  }
})

test('AC4: task and review checkouts are removed with their folder links gone first', async () => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const { rec, removed } = recordingRunner()
  const t = setup(repo, { runner: rec })
  const task = await linkedWorktree(repo, 'task')
  const review = await linkedWorktree(repo, 'review')
  for (const path of [task, review]) await t.engine.prepareDeps(t.id, { path })
  assert.ok(isLink(join(task, 'web', 'node_modules')) && isLink(join(review, 'api', 'node_modules')))
  t.store.update(t.id, (x) => { x.tasks = [{ id: 'T1', worktree: { path: task } }]; x.reviewWorktrees = [{ repo, path: review }] })
  assert.equal(await t.engine.dropTaskWorktrees(t.id), true)
  await t.engine.reviewCleanup(t.id)
  assert.ok(!existsSync(task) && !existsSync(review))
  assert.deepEqual(removed, [[], []])
  assert.deepEqual(mainFiles(repo), before)
})

test('AC4: a task worktree freed for its branch loses its folder links first', async () => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const { rec, removed } = recordingRunner()
  const t = setup(repo, { runner: rec })
  const path = await linkedWorktree(repo, 'held', ['-b', 'feat/held'])
  await t.engine.prepareDeps(t.id, { path })
  t.store.update(t.id, (x) => { x.tasks = [{ id: 'T1', worktree: { path, branch: 'feat/held' } }] })
  const other = t.store.save(newRun(t.store, { sessionId: 's', repo, goal: 'b' }))
  const tip = (await git(run, repo, ['rev-parse', 'feat/held'])).stdout.trim()
  ;(await t.engine.freeBranchHolder(other, 'feat/held', tip))()
  assert.ok(!existsSync(path))
  assert.deepEqual(removed, [[]])
  assert.deepEqual(mainFiles(repo), before)
})

test('AC4: unlinkDepLinks removes links only; real node_modules and what links point to stay', () => {
  const root = mkdtempSync(join(tmpdir(), 'ardhan-unlink-'))
  const target = mkdtempSync(join(tmpdir(), 'ardhan-target-'))
  put(target, 'node_modules/keep'); put(target, 'sub/keep')
  put(root, 'real/node_modules/keep')
  mkdirSync(join(root, 'web'))
  symlinkSync(join(target, 'node_modules'), join(root, 'web', 'node_modules'), 'junction')
  symlinkSync(target, join(root, 'elsewhere'), 'junction') // never walked into
  symlinkSync(join(root, 'real'), join(root, 'web', 'other'), 'junction')
  mkdirSync(join(root, 'own'))
  symlinkSync(join(root, 'real', 'node_modules'), join(root, 'own', 'node_modules'), 'junction') // leads nowhere near the main checkout
  assert.equal(unlinkDepLinks(root, { repo: target }), true)
  assert.ok(isLink(join(root, 'own', 'node_modules')))
  assert.ok(!existsSync(join(root, 'web', 'node_modules')))
  assert.ok(existsSync(join(root, 'real', 'node_modules', 'keep')))
  assert.ok(existsSync(join(target, 'node_modules', 'keep')))
})

test('AC5: the base checkout has the folders too, so a failure of the change is reported as new', async () => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const { rec, removed } = recordingRunner()
  const t = setup(repo, {
    runner: rec,
    script: async (role, req) => {
      if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'broken\n')
      if (role === 'repairer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 3\n')
      return role === 'reviewer' || role === 'security-reviewer' ? clear : {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.deepEqual(out.baseFailures, {})
  assert.equal(t.subagents.of('repairer').length, 1)
  assert.ok(removed.length >= 1 && removed.every((l) => !l.length), 'the base checkout was removed with no link left')
  assert.deepEqual(mainFiles(repo), before)
})

test('AC5: with no main install the base folders are installed; a failed one is logged with its folder', async () => {
  const repo = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const commit = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  const checks = [{ name: 'web', command: 'node check.mjs web', stage: 'fast' }]
  const cacheDir = () => mkdtempSync(join(tmpdir(), 'ardhan-cache-'))
  const ok = recordingRunner()
  assert.deepEqual(await baseFailuresAt(ok.rec, repo, commit, checks, { cacheDir: cacheDir() }), {})
  assert.deepEqual(ok.installs.map((d) => d.split(/[\\/]/).at(-1)).sort(), ['api', 'web']) // the folders the configured checks name
  const said = []
  assert.deepEqual(await baseFailuresAt(recordingRunner({ fail: 'api' }).rec, repo, commit, checks, { cacheDir: cacheDir(), onNote: (n) => said.push(n) }), {})
  assert.match(said.join('\n'), /api: `.*npm ci.*` failed \(exit 1\)/)
})

test('AC6: a module error on linked folders: real installs once, the checks again', async () => {
  // fails while web/node_modules is a link
  const linked = `import {lstatSync} from 'node:fs'
if (lstatSync('web/node_modules').isSymbolicLink()) { console.log("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'"); process.exit(1) }`
  const repo = await makeRepo({ checks: { web: 'node linked.mjs web', api: 'node check.mjs api' }, files: { 'linked.mjs': linked } })
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const { rec, installs } = recordingRunner()
  const t = setup(repo, { script: implement(), runner: rec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(installs.length, 2)
  assert.equal(t.subagents.of('repairer').length, 0)
  for (const f of ['web', 'api']) assert.ok(!isLink(join(out.worktree.path, f, 'node_modules')))
  assert.ok(notes(out).some((n) => /cannot use a linked node_modules.*: api, web/.test(n)))
  assert.deepEqual(mainFiles(repo), before)
})

test('AC7: a changed package.json in a linked folder installs that folder before the next check', async () => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const { rec, installs } = recordingRunner()
  const t = setup(repo, {
    runner: rec,
    script: async (role, req, n) => {
      if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 2\n')
      if (role === 'repairer') writeFileSync(join(req.cwd, 'web', 'package.json'), PKG('web', '1.0.1'))
      if (role === 'reviewer') return n === 1 ? finding : clear
      return role === 'security-reviewer' ? clear : {}
    },
  })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  const wt = out.worktree.path
  assert.deepEqual(installs, [join(wt, 'web')])
  assert.ok(!isLink(join(wt, 'web', 'node_modules')))
  assert.ok(isLink(join(wt, 'api', 'node_modules')))
  assert.deepEqual(mainFiles(repo), before)
})

for (const [suffix, files] of [['', {}], [', with no ignore rule for them', BARE]]) test(`two testers at once: each of their checkouts installs the package folders, no link${suffix}`, async () => {
  const text = '# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n## Real test\n### Web\n- AC1 · web browser · input: open the page · expected: 2\n### Android\n- AC1 · Android app · input: open the screen · expected: 2\n'
  const repo = await makeRepo({ folders: ['web'], files, checks: { web: 'node check.mjs web' }, config: { crossCheck: 'off' } })
  installed(repo, 'web')
  const before = mainFiles(repo)
  const { rec, installs } = recordingRunner()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const trees = []
  const runAgent = async (a) => {
    if (a.role === 'implementer') writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n')
    if (a.role === 'tester') { trees.push({ cwd: a.cwd, link: isLink(join(a.cwd, 'web', 'node_modules')) }); return { ok: false, error: 'not tested here' } }
    const review = { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] }
    return { ok: true, text: 'done', structured: a.role === 'implementer' ? undefined : review, model: a.route.model }
  }
  const engine = new Engine({ run: rec, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'Set a', text, sha256: sha256(text) }, criteria: parseCriteria(text) })
  await engine.execute(r.id, {})
  const copies = [...new Set(trees.map((t) => t.cwd))].filter((d) => /ardhan-tester-tree-/.test(d))
  assert.ok(copies.length >= 2, JSON.stringify(store.get(r.id).notes.map((n) => n.text)))
  assert.ok(trees.every((t) => !t.link))
  for (const d of copies) assert.ok(installs.includes(join(d, 'web')), d)
  assert.deepEqual(mainFiles(repo), before)
})

test('AC7, E6: a failed install is logged with the folder and not repeated for the same files; the check failure stays', async () => {
  const repo = await makeRepo()
  const { rec, installsIn } = recordingRunner({ fail: 'api' })
  const t = setup(repo, { script: implement(), runner: rec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(installsIn(join(out.worktree.path, 'api')), 1)
  assert.ok(notes(out).some((n) => /dependency install failed in api .*EBADENGINE/.test(n)))
  assert.ok(out.pendingItems.some((i) => /TestDeps_api/.test(i.text)))
})

// --- repair: links the engine must not commit, keep, install through or lose track of ---

/** The run worktree's folders, prepared the way a run does it (syncDeps), with the recorder of installs. */
async function prepared({ repoOpts = {}, runnerOpts, main = ['web', 'api'] } = {}) {
  const repo = await makeRepo(repoOpts)
  for (const f of main) installed(repo, f)
  const rec = recordingRunner(runnerOpts)
  const t = setup(repo, { runner: rec.rec })
  const path = await linkedWorktree(repo)
  await t.engine.syncDeps(t.id, { path }, new Set())
  return { repo, t, path, ...rec, sync: () => t.engine.syncDeps(t.id, { path }, new Set()), web: join(path, 'web'), said: () => notes(t.store.get(t.id)).join('\n') }
}
/** `fs[name]` throws `code` for the paths `when` picks, until `restore`. */
function failing(t, name, when, code = 'EPERM') {
  const real = fs[name]
  const m = t.mock.method(fs, name, (p, ...rest) => { if (when(String(p))) throw Object.assign(new Error(code), { code }); return real(p, ...rest) })
  syncBuiltinESMExports()
  const restore = () => { m.mock.restore(); syncBuiltinESMExports() }
  t.after(restore)
  return restore
}
const committed = async (wt) => (await git(run, wt, ['ls-tree', '-r', '--name-only', 'HEAD'])).stdout.split('\n').filter((f) => /node_modules/.test(f))
/** Symlinks in git need Developer Mode on Windows: skip there when it is off. */
function canLinkDirs() {
  const d = mkdtempSync(join(tmpdir(), 'ardhan-probe-'))
  try { symlinkSync(d, join(d, 'l'), 'dir'); return true } catch { return false }
}

test('a link that .gitignore does not ignore (node_modules/) is not kept or committed', async () => {
  const repo = await makeRepo({ files: { '.gitignore': 'node_modules/\n' } })
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const t = setup(repo, { script: implement(), runner: recordingRunner().rec })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  // git on Windows takes a junction for a folder, so the rule covers it there
  if (process.platform !== 'win32') for (const f of ['web', 'api']) assert.ok(!isLink(join(out.worktree.path, f, 'node_modules')))
  assert.deepEqual(await committed(out.worktree.path), [])
  assert.deepEqual(mainFiles(repo), before)
})

test('with no ignore rule at all a run commits neither linked nor installed dependencies', async () => {
  for (const main of [['web', 'api'], []]) {
    const repo = await makeRepo({ files: { '.gitignore': 'dist\n' } })
    for (const f of main) installed(repo, f)
    const t = setup(repo, { script: implement(), runner: recordingRunner().rec })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
    assert.ok(existsSync(join(out.worktree.path, 'web', 'node_modules', '.ok')))
    assert.deepEqual(await committed(out.worktree.path), [])
  }
})

test('a package with a local folder dependency is installed, never linked to the main checkout code', async () => {
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  for (const [field, spec] of [['dependencies', 'file:../shared'], ['dependencies', 'link:../shared'], ['dependencies', 'portal:../shared'], ['dependencies', '../shared'], ['overrides', 'file:../shared']]) {
    const repo = await makeRepo({ folders: ['web'], files: { 'web/package.json': `{"name":"web","${field}":{"shared":"${spec}"}}\n`, 'shared/package.json': PKG('shared') } })
    installed(repo, 'web')
    assert.equal(await linkFolderDeps(run, repo, await linkedWorktree(repo), 'web'), false, spec)
  }
  // overrides nest, so a local folder may sit at any depth; nested version strings are no local folder
  const local = { foo: { shared: 'file:../shared' } }
  for (const [name, fields, linked] of [
    ['overrides', { overrides: local }, false],
    ['resolutions', { resolutions: local }, false],
    ['pnpm.overrides', { pnpm: { overrides: local } }, false],
    ['versions only', { overrides: { foo: { bar: '1.0.0' } } }, true],
  ]) {
    const repo = await makeRepo({ folders: ['web'], files: { 'web/package.json': JSON.stringify({ name: 'web', ...fields }), 'shared/package.json': PKG('shared') } })
    installed(repo, 'web')
    assert.equal(await linkFolderDeps(run, repo, await linkedWorktree(repo), 'web'), linked, name)
  }
})

test('a link that cannot be removed: nothing is installed or removed through it', async (t) => {
  const p = await prepared()
  const before = mainFiles(p.repo)
  const stuck = (path) => path === join(p.web, 'node_modules')
  failing(t, 'unlinkSync', stuck); failing(t, 'rmdirSync', stuck)
  // the installScripts toggle: the stored stamp is from the other setting, so node_modules is removed first
  p.t.store.update(p.t.id, (x) => { x.deps[p.web] = 'older' })
  await p.sync()
  assert.equal(p.installsIn(p.web), 0)
  assert.deepEqual(mainFiles(p.repo), before)
  // a changed lockfile: the link is stale and has to be replaced
  put(p.web, 'package-lock.json', '{"lockfileVersion":2}\n')
  await p.sync()
  assert.equal(p.installsIn(p.web), 0)
  assert.deepEqual(mainFiles(p.repo), before)
  assert.match(p.said(), /web: the node_modules link could not be removed/)
})

test('a package that loses its lockfile loses its link and stamp before the next check', async () => {
  const p = await prepared()
  const before = mainFiles(p.repo)
  assert.ok(isLink(join(p.web, 'node_modules')))
  rmSync(join(p.web, 'package-lock.json'))
  await p.sync()
  assert.ok(!existsSync(join(p.web, 'node_modules')))
  assert.equal(p.t.store.get(p.t.id).deps[p.web], undefined)
  assert.ok(isLink(join(p.path, 'api', 'node_modules')))
  assert.deepEqual(mainFiles(p.repo), before)
})

test('a link is revalidated: the main checkout moved to another lockfile, so the folder is installed', async () => {
  const p = await prepared()
  assert.ok(isLink(join(p.web, 'node_modules')))
  put(p.repo, 'web/package-lock.json', '{"lockfileVersion":2}\n')
  const before = mainFiles(p.repo)
  await p.sync()
  assert.deepEqual(p.installs, [p.web])
  assert.ok(!isLink(join(p.web, 'node_modules')))
  assert.deepEqual(mainFiles(p.repo), before)
})

test('AC4: an unreadable folder or a link that stays keeps the worktree and names the path', async (t) => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const before = mainFiles(repo)
  const tr = setup(repo, { script: implement(), runner: recordingRunner().rec })
  const out = await tr.engine.execute(tr.id, {})
  const wt = out.worktree.path
  mkdirSync(join(wt, 'locked'))
  const unreadable = failing(t, 'readdirSync', (p) => p === join(wt, 'locked'), 'EACCES')
  assert.equal(await tr.engine.removeWorktree(tr.id), false)
  unreadable()
  assert.ok(existsSync(wt))
  assert.ok(notes(tr.store.get(tr.id)).some((n) => n.includes(`${join(wt, 'locked')} (EACCES)`)))
  symlinkSync(join(repo, 'web', 'node_modules'), join(wt, 'web', 'node_modules'), 'junction') // the refused removal had unlinked it
  const stuck = (p) => p === join(wt, 'web', 'node_modules')
  const [a, b] = [failing(t, 'unlinkSync', stuck), failing(t, 'rmdirSync', stuck)]
  assert.equal(await tr.engine.removeWorktree(tr.id), false)
  a(); b()
  assert.ok(existsSync(wt))
  assert.ok(notes(tr.store.get(tr.id)).some((n) => n.includes(join(wt, 'web', 'node_modules'))))
  assert.deepEqual(mainFiles(repo), before)
  assert.equal(await tr.engine.removeWorktree(tr.id), true)
})

test('AC2: a root repository keeps its tracked nested node_modules link, so a safe removal still works', { skip: !canLinkDirs() && 'no directory symlinks' }, async () => {
  const repo = await makeRepo({ folders: [], files: { 'package.json': '{"name":"root"}\n', 'vendor/x.js': '', '.gitignore': 'dist\n' } })
  await git(run, repo, ['config', 'core.symlinks', 'true'])
  mkdirSync(join(repo, 'tools'))
  symlinkSync('../vendor', join(repo, 'tools', 'node_modules'), 'dir')
  await git(run, repo, ['add', '-A']); await git(run, repo, ['commit', '-q', '-m', 'link'])
  const t = setup(repo)
  const path = await linkedWorktree(repo, 'held', ['-b', 'feat/held'])
  t.store.update(t.id, (x) => { x.worktree = { path, branch: 'feat/held' } })
  assert.equal(await t.engine.removeWorktree(t.id, { safe: true }), true)
  assert.ok(!existsSync(path))
})

test('AC6: a Windows missing bin and a missing tsc on a linked folder get the one real install', async () => {
  for (const said of ["'tsc' is not recognized as an internal or external command,", 'This is not the tsc command you are looking for']) {
    const script = `import {lstatSync} from 'node:fs'\nif (lstatSync('web/node_modules').isSymbolicLink()) { console.log(${JSON.stringify(said)}); process.exit(1) }`
    const repo = await makeRepo({ folders: ['web'], checks: { web: 'node tool.mjs web' }, files: { 'tool.mjs': script } })
    installed(repo, 'web')
    const { rec, installs } = recordingRunner()
    const t = setup(repo, { script: implement(), runner: rec })
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', `${said}: ${JSON.stringify(out.blocked)}`)
    assert.equal(installs.length, 1, said)
    assert.equal(t.subagents.of('repairer').length, 0)
  }
})

test('AC6: the checks on a resolved merge get the one real install too', async () => {
  const linked = `import {lstatSync} from 'node:fs'\nif (lstatSync('web/node_modules').isSymbolicLink()) { console.log('Error [ERR_MODULE_NOT_FOUND]: x'); process.exit(1) }`
  const repo = await makeRepo({ folders: ['web'], checks: { web: 'node linked.mjs web' }, files: { 'linked.mjs': linked } })
  installed(repo, 'web')
  const commit = async (branch, text) => {
    await git(run, repo, ['checkout', '-q', ...branch])
    put(repo, 'app.js', text)
    await git(run, repo, ['commit', '-qam', text])
  }
  await commit(['-b', 'feat'], 'export const a = 2\n')
  const featHead = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  await commit(['main'], 'export const a = 3\n')
  const bare = join(mkdtempSync(join(tmpdir(), 'ardhan-sub-origin-')), 'o.git')
  await git(run, repo, ['init', '-q', '--bare', '-b', 'main', bare])
  await git(run, repo, ['remote', 'add', 'origin', bare])
  assert.equal((await git(run, repo, ['push', '-q', 'origin', 'main', 'feat'])).code, 0)
  const mr = { iid: 7, title: 'MR', state: 'opened', source_branch: 'feat', target_branch: 'main', source_project_id: 1, target_project_id: 1, web_url: 'https://git.test/g/api/-/merge_requests/7', diff_refs: { head_sha: featHead } }
  const { rec, installs } = recordingRunner()
  const forge = (argv, o) => (argv[0] === 'glab' ? Promise.resolve({ code: 0, stdout: JSON.stringify(mr), stderr: '', ms: 0 }) : rec(argv, o))
  const t = setup(repo, { runner: forge, script: async (role, req) => { writeFileSync(join(req.cwd, 'app.js'), 'export const a = 23\n'); return {} } })
  t.store.update(t.id, (x) => { x.kind = 'resolve'; x.resolveOf = { iid: 7, forge: 'gitlab' } })
  const out = await t.engine.resolve(t.id, {})
  assert.equal(out.stage, 'done', `${JSON.stringify(out.blocked)}\n${notes(out).join('\n')}`)
  assert.equal(installs.length, 1)
  assert.ok(notes(out).some((n) => /cannot use a linked node_modules.*: web/.test(n)))
})

test('AC7: a failed install is not repeated by task preparation then sync, nor after the linked-module retry', async () => {
  const repo = await makeRepo()
  const p = recordingRunner({ fail: 'web' })
  const t = setup(repo, { runner: p.rec })
  const path = await linkedWorktree(repo)
  await t.engine.prepareDeps(t.id, { path })
  await t.engine.syncDeps(t.id, { path }, new Set())
  assert.equal(p.installsIn(join(path, 'web')), 1)

  const linked = `import {lstatSync} from 'node:fs'\nif (lstatSync('web/node_modules').isSymbolicLink()) { console.log('Error [ERR_MODULE_NOT_FOUND]: x'); process.exit(1) }`
  const again = await makeRepo({ folders: ['web'], checks: { web: 'node linked.mjs web' }, files: { 'linked.mjs': linked } })
  installed(again, 'web')
  const r = recordingRunner({ fail: 'web' })
  const run2 = setup(again, { script: implement(), runner: r.rec })
  const out = await run2.engine.execute(run2.id, {})
  assert.equal(out.stage, 'blocked')
  assert.equal(r.installsIn(join(out.worktree.path, 'web')), 1)
})

test('AC5: a resumed run does not reuse a base verdict made before package folders had dependencies', async () => {
  const repo = await makeRepo()
  installed(repo, 'web'); installed(repo, 'api')
  const t = setup(repo, {
    runner: recordingRunner().rec,
    script: async (role, req) => {
      if (role === 'implementer') writeFileSync(join(req.cwd, 'app.js'), 'broken\n')
      if (role === 'repairer') writeFileSync(join(req.cwd, 'app.js'), 'export const a = 3\n')
      return role === 'reviewer' || role === 'security-reviewer' ? clear : {}
    },
  })
  t.store.update(t.id, (x) => { x.baseFailures = { web: { fp: 'old', names: ['TestChange'] } }; x.baseFailuresV = 2 })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.equal(t.subagents.of('repairer').length, 1)
  assert.deepEqual(out.baseFailures, {})
})

test('AC5: the regression gate runs the base with the package folders, linked or installed, and drops older cached results', async () => {
  for (const main of [['web'], []]) {
    const repo = await makeRepo({ folders: ['web'], checks: { web: 'node check.mjs web' } })
    for (const f of main) installed(repo, f)
    process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
    const base = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
    put(repo, 'app.js', 'export const a = 2\n')
    put(repo, 'test/reg.mjs', "import assert from 'node:assert/strict'\nimport {readFileSync} from 'node:fs'\nreadFileSync('web/node_modules/.ok')\nassert.match(readFileSync('app.js', 'utf8'), /a = 2/)\n")
    put(repo, 'test/deps.mjs', "import {readFileSync} from 'node:fs'\nreadFileSync('web/node_modules/.ok')\n")
    await git(run, repo, ['add', '-A']); await git(run, repo, ['commit', '-q', '-m', 'fix'])
    const head = await linkedWorktree(repo)
    put(head, 'web/node_modules/.ok')
    const cacheDir = mkdtempSync(join(tmpdir(), 'ardhan-cache-'))
    const opts = { worktree: head, baseCommit: base, files: ['test/reg.mjs'], command: 'node test/reg.mjs', cacheDir }
    // a result of the version before: the base "passed"
    const blob = (await git(run, head, ['rev-parse', 'HEAD:test/reg.mjs'])).stdout.trim()
    writeFileSync(join(cacheDir, `${sha256(`rg4\0${repo}\0${base}\0node test/reg.mjs\0test/reg.mjs\0${blob}`).slice(0, 24)}.json`), JSON.stringify({ code: 0, output: '' }))
    const out = await regressionGate(recordingRunner().rec, repo, opts)
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.headCode, 0)
    // only the dependencies are asked for: it passes on base, so they were there
    const deps = await regressionGate(recordingRunner().rec, repo, { ...opts, files: ['test/deps.mjs'], command: 'node test/deps.mjs' })
    assert.equal(deps.baseCode, 0, JSON.stringify(deps))
  }
})

test('E3: a committed link to a package folder that a check names is logged once', { skip: !canLinkDirs() && 'no directory symlinks' }, async () => {
  const repo = await makeRepo({ folders: ['pkg'], checks: { web: 'cd web && npm test && ls static' } })
  await git(run, repo, ['config', 'core.symlinks', 'true'])
  symlinkSync('pkg', join(repo, 'web'), 'dir')
  put(repo, 'assets/x.txt')
  symlinkSync('assets', join(repo, 'static'), 'dir') // a link a check names that leads to no package: not logged
  await git(run, repo, ['add', '-A']); await git(run, repo, ['commit', '-q', '-m', 'link'])
  const { rec, installs } = recordingRunner()
  const t = setup(repo, { runner: rec })
  const path = await linkedWorktree(repo)
  await t.engine.prepareDeps(t.id, { path })
  await t.engine.prepareDeps(t.id, { path })
  assert.equal(installs.length, 0)
  assert.equal(notes(t.store.get(t.id)).filter((n) => n === 'web: package folder left alone, it is a link, or is reached through one').length, 1)
  assert.ok(!notes(t.store.get(t.id)).some((n) => n.startsWith('static:')))
})

test('E3: a package below a tracked parent link that a check names is logged once', { skip: !canLinkDirs() && 'no directory symlinks' }, async () => {
  const repo = await makeRepo({ folders: ['pkgs/web'], checks: { web: 'cd apps/web && npm test', docs: 'ls ./docs/guide apps/web/../x' } })
  await git(run, repo, ['config', 'core.symlinks', 'true'])
  symlinkSync('pkgs', join(repo, 'apps'), 'dir')
  put(repo, 'assets/guide/x.txt')
  symlinkSync('assets', join(repo, 'docs'), 'dir') // no package.json on the named path: not logged
  await git(run, repo, ['add', '-A']); await git(run, repo, ['commit', '-q', '-m', 'link'])
  const { rec, installs } = recordingRunner()
  const t = setup(repo, { runner: rec })
  const path = await linkedWorktree(repo)
  await t.engine.prepareDeps(t.id, { path })
  await t.engine.prepareDeps(t.id, { path })
  assert.equal(installs.length, 0)
  assert.deepEqual(notes(t.store.get(t.id)).filter((n) => !n.startsWith('pkgs/')), ['apps/web: package folder left alone, it is a link, or is reached through one'])
})

// --- no ignore rule covers the dependencies: in every tree that has them they are untracked files, not work ---

const PARTIAL = /partial work from the stopped round/

/** A run stopped while its implementer works (`atStop(cwd)` runs first), then resumable as `ardhan resume` does it. */
async function stoppedRun({ atStop = () => {}, resumed = () => {} } = {}) {
  const repo = await makeRepo({ files: BARE })
  installed(repo, 'web'); installed(repo, 'api')
  let t
  let stopped = false
  const script = async (role, req) => {
    if (role !== 'implementer' && role !== 'repairer') return clear
    if (stopped) { await resumed(req.cwd); return {} }
    stopped = true
    atStop(req.cwd)
    t.engine.cancel(t.id)
    return { stopReason: 'error', error: 'cancelled' }
  }
  t = setup(repo, { script, runner: recordingRunner().rec })
  const first = await t.engine.execute(t.id, {})
  assert.equal(first.stage, 'cancelled', JSON.stringify(first.blocked))
  assert.ok(existsSync(join(first.worktree.path, 'web', 'node_modules', '.ok')))
  t.store.update(t.id, (x) => { freshAttempts(x); delete x.blocked; x.outcome = null })
  return { repo, first, t, resume: () => t.engine.execute(t.id, {}) }
}

test('stop then resume: installed dependencies are no partial work of the stopped round', async () => {
  const p = await stoppedRun({ resumed: async (cwd) => {
    writeFileSync(join(cwd, 'app.js'), 'export const a = 2\n')
    await git(run, cwd, ['commit', '-qm', 'feat: a', 'app.js'])
  } })
  assert.match(p.first.blocked.state, /, clean\./)
  const out = await p.resume()
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked))
  assert.ok(!notes(out).some((n) => PARTIAL.test(n)), notes(out).join('\n'))
  assert.ok(!out.history.some((h) => h.partial))
})

test('stop then resume: an uncommitted source file beside the dependencies is still kept, and listed without them', async () => {
  const p = await stoppedRun({ atStop: (cwd) => writeFileSync(join(cwd, 'web', 'partial.js'), 'export const wip = 1\n') })
  assert.match(p.first.blocked.state, /uncommitted: web\/partial\.js\./)
  const out = await p.resume()
  assert.equal(out.blocked?.reason, 'partial_work', JSON.stringify(out.blocked))
  assert.match(out.blocked.detail, /still uncommitted in web\/partial\.js:/)
  assert.equal(notes(out).filter((n) => PARTIAL.test(n)).length, 1)
  assert.ok(existsSync(join(out.worktree.path, 'web', 'partial.js')))
})

/** A tree of a recorded run that holds `feat/held` with real installs in it (`task`: a task tree), and another run that needs the branch. */
async function holder({ task = false, files = BARE, prepare = true } = {}) {
  const repo = await makeRepo({ files })
  installed(repo, 'web'); installed(repo, 'api')
  const t = setup(repo, { runner: recordingRunner().rec })
  const path = await linkedWorktree(repo, 'held', ['-b', 'feat/held'])
  t.store.update(t.id, (x) => {
    if (task) x.tasks = [{ id: 'T1', worktree: { path, branch: 'feat/held' } }]
    else x.worktree = { path, branch: 'feat/held' }
  })
  if (prepare) await t.engine.prepareDeps(t.id, { path }, { link: false })
  const other = t.store.save(newRun(t.store, { sessionId: 's', repo, goal: 'b' }))
  const tip = (await git(run, repo, ['rev-parse', 'feat/held'])).stdout.trim()
  return { repo, t, path, free: async () => (await t.engine.freeBranchHolder(other, 'feat/held', tip))() }
}

test('a holder tree with only installed dependencies is freed; with other work nothing is removed', async () => {
  for (const task of [false, true]) {
    const h = await holder({ task })
    const before = mainFiles(h.repo)
    // as pnpm leaves it: a link inside the installed packages, here into the main checkout
    symlinkSync(join(h.repo, 'web', 'node_modules', 'left-pad'), join(h.path, 'web', 'node_modules', 'linked'), 'junction')
    put(h.path, 'web/new.js')
    await assert.rejects(h.free(), /uncommitted changes \(1 path/)
    for (const f of ['web', 'api']) assert.ok(existsSync(join(h.path, f, 'node_modules', '.ok')), f)
    assert.deepEqual(mainFiles(h.repo), before)
    rmSync(join(h.path, 'web', 'new.js'))
    await h.free()
    assert.ok(!existsSync(h.path), `task: ${task}`)
    assert.deepEqual(mainFiles(h.repo), before)
  }
})

test('a changed tracked file below node_modules counts as work, and its folder is never removed', async () => {
  const h = await holder({ files: { ...BARE, 'web/node_modules/vendored.js': 'a\n' }, prepare: false })
  h.t.store.update(h.t.id, (x) => { x.depDirs = ['web'] })
  put(h.path, 'web/node_modules/.ok')
  put(h.path, 'web/node_modules/vendored.js', 'b\n')
  await assert.rejects(h.free(), /uncommitted changes \(1 path/)
  await git(run, h.path, ['checkout', '--', 'web/node_modules/vendored.js'])
  await assert.rejects(h.free(), /could not be removed \(no force was used\)/)
  assert.ok(existsSync(join(h.path, 'web', 'node_modules', '.ok')))
})

test('treeStatus leaves out only untracked dependencies of the listed folders, whatever git would quote', async () => {
  const repo = await makeRepo({ folders: ['wé b'], files: { ...BARE, 'wé b/node_modules/vendored.js': 'a\n', 'wé b/node_modules/gone.js': 'a\n' } })
  const clean = async (dirs) => (await treeStatus(run, repo, dirs)).stdout.split('\n').filter(Boolean)
  put(repo, 'wé b/node_modules/.ok')
  assert.deepEqual(await clean(['wé b']), [])
  assert.equal((await clean([])).length, 1)
  assert.equal((await clean(['wé'])).length, 1) // a folder name is matched whole
  put(repo, 'wé b/node_modules/vendored.js', 'b\n')
  rmSync(join(repo, 'wé b', 'node_modules', 'gone.js'))
  put(repo, 'node_modules_x')
  put(repo, 'staged.js')
  await git(run, repo, ['add', 'staged.js'])
  await git(run, repo, ['mv', 'app.js', 'moved.js'])
  assert.deepEqual((await clean(['wé b'])).sort(), [' D wé b/node_modules/gone.js', ' M wé b/node_modules/vendored.js', '?? node_modules_x', 'A  staged.js', 'R  app.js -> moved.js'])
  assert.equal((await treeStatus(run, join(repo, 'nowhere'), ['wé b'])).code !== 0, true)
})

test('a lane merge, a parallel repair and the cleanup of an unsaved task tree see no work in installed dependencies', async () => {
  const repo = await makeRepo({ files: BARE })
  const t = setup(repo, { runner: recordingRunner().rec })
  const main = await linkedWorktree(repo, 'run', ['-b', 'feat/run'])
  const task = await linkedWorktree(repo, 'task', ['-b', 'feat/t1'])
  put(task, 'app.js', 'export const a = 2\n')
  await git(run, task, ['commit', '-qam', 'feat: a'])
  for (const path of [main, task]) await t.engine.prepareDeps(t.id, { path })
  t.store.update(t.id, (x) => { x.worktree = { path: main, branch: 'feat/run' }; x.tasks = [{ id: 'T1', worktree: { path: task, branch: 'feat/t1', unsaved: true } }] })
  const head = async (cwd) => (await git(run, cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  await t.engine.parallelRepair(t.id, { wt: { path: main }, lanes: [], round: 2, signal: new AbortController().signal, tried: new Set() })
  assert.ok(!notes(t.store.get(t.id)).some((n) => /uncommitted files/.test(n)), notes(t.store.get(t.id)).join('\n'))
  const m = await t.engine.mergeTask(t.id, 'T1', { sha: await head(task), into: await head(main) })
  assert.equal(m.merged, true, JSON.stringify(m))
  assert.equal(await t.engine.dropTaskWorktrees(t.id), true)
  assert.ok(!existsSync(task))
})

test('a failed package folder listing fails the preparation and the base, never reads as no packages', async () => {
  const repo = await makeRepo()
  const broken = (argv, o) => (argv.includes('ls-files') && argv.includes('-s') ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: index broken', ms: 0 }) : run(argv, o))
  const t = setup(repo, { runner: broken })
  const path = await linkedWorktree(repo)
  await assert.rejects(t.engine.prepareDeps(t.id, { path }), /could not be listed.*index broken/)
  await assert.rejects(t.engine.syncDeps(t.id, { path }, new Set()), /could not be listed/)
  const said = []
  const commit = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  assert.deepEqual(await baseFailuresAt(broken, repo, commit, [{ name: 'web', command: 'node check.mjs web' }], { cacheDir: mkdtempSync(join(tmpdir(), 'ardhan-cache-')), onNote: (n) => said.push(n) }), {})
  assert.match(said.join('\n'), /git ls-files failed/)
})

test('E3: a folder that an earlier install turned into a link is not installed into, in the run and on the base', async () => {
  const repo = await makeRepo({ folders: ['web', 'web/e2e'], checks: { web: 'node check.mjs web', e2e: 'node check.mjs web/e2e' } })
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  put(outside, 'package.json', PKG('e2e')); put(outside, 'package-lock.json', LOCK)
  const swap = (cwd) => {
    if (!cwd.endsWith('web')) return
    rmSync(join(cwd, 'e2e'), { recursive: true, force: true })
    symlinkSync(outside, join(cwd, 'e2e'), 'junction')
  }
  const p = recordingRunner({ onInstall: swap })
  const t = setup(repo, { runner: p.rec })
  const path = await linkedWorktree(repo)
  await t.engine.prepareDeps(t.id, { path })
  const commit = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  await baseFailuresAt(p.rec, repo, commit, [{ name: 'web', command: 'node check.mjs web' }], { cacheDir: mkdtempSync(join(tmpdir(), 'ardhan-cache-')) })
  assert.ok(!existsSync(join(outside, 'node_modules')))
  assert.equal(p.installs.length, 2) // web, in the worktree and on the base
})

test('AC5: a failed folder install on the base drops only the checks that name it', async () => {
  const repo = await makeRepo({ files: { 'old.mjs': "console.log('--- FAIL: TestOld'); process.exit(1)" } })
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const commit = (await git(run, repo, ['rev-parse', 'HEAD'])).stdout.trim()
  const checks = [{ name: 'web', command: 'node check.mjs web', stage: 'fast' }, { name: 'go', command: 'node old.mjs', stage: 'fast' }]
  const cacheDir = mkdtempSync(join(tmpdir(), 'ardhan-cache-'))
  const out = await baseFailuresAt(recordingRunner({ fail: 'web' }).rec, repo, commit, checks, { cacheDir })
  assert.deepEqual(Object.keys(out), ['go'])
  assert.deepEqual(readdirSync(cacheDir), [], 'a partial result is not kept')
})

test('AC3: a link that cannot be made means a real install', async (t) => {
  const repo = await makeRepo({ folders: ['web'] })
  installed(repo, 'web')
  const p = recordingRunner()
  const tr = setup(repo, { runner: p.rec })
  const path = await linkedWorktree(repo)
  failing(t, 'symlinkSync', (target) => target === join(repo, 'web', 'node_modules'))
  await tr.engine.prepareDeps(tr.id, { path })
  assert.equal(p.installsIn(join(path, 'web')), 1)
})

test('a tester copy whose folder install fails is removed and the testers run one after the other', async () => {
  const text = '# Set a\n## Goal\nset a to 2\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n## Real test\n### Web\n- AC1 · web browser · input: open the page · expected: 2\n### Android\n- AC1 · Android app · input: open the screen · expected: 2\n'
  const repo = await makeRepo({ folders: ['web'], checks: { web: 'node check.mjs web' }, config: { crossCheck: 'off' } })
  installed(repo, 'web')
  const { rec } = recordingRunner({ fail: (cwd) => /ardhan-tester-tree-/.test(cwd) })
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const trees = []
  const runAgent = async (a) => {
    if (a.role === 'implementer') writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n')
    if (a.role === 'tester') { trees.push(a.cwd); return { ok: false, error: 'not tested here' } }
    const review = { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1', not_run: false }], findings: [] }
    return { ok: true, text: 'done', structured: a.role === 'implementer' ? undefined : review, model: a.route.model }
  }
  const engine = new Engine({ run: rec, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'a=2' }), spec: { title: 'Set a', text, sha256: sha256(text) }, criteria: parseCriteria(text) })
  await engine.execute(r.id, {})
  const said = notes(store.get(r.id))
  assert.ok(said.some((n) => /dependency install failed in web/.test(n)), said.join('\n'))
  assert.ok(trees.length && trees.every((d) => d === store.get(r.id).worktree.path), trees.join('\n'))
})
