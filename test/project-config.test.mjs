// projectConfig: settings in <ardhanHome()>/projects/<repo folder>.json and <repo>/.ardhan/project.json; the home file wins.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { projectConfig, detectChecks, homeProjectFile, saveMrReviewer, installCommand, installEnv, homeInstallScripts, skippedScriptHint, namesFolder } from '../src/checks.js'

function setup({ repoFile, homeFile } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-cfg-'))
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  if (repoFile !== undefined) { mkdirSync(join(repo, '.ardhan')); writeFileSync(join(repo, '.ardhan', 'project.json'), repoFile) }
  if (homeFile !== undefined) { mkdirSync(join(process.env.ARDHAN_HOME, 'projects')); writeFileSync(join(process.env.ARDHAN_HOME, 'projects', `${basename(repo)}.json`), homeFile) }
  return repo
}

test('no config file: {}', () => {
  assert.deepEqual(projectConfig(setup()), {})
})

test('the repo file alone, and the home file alone, are read', () => {
  assert.deepEqual(projectConfig(setup({ repoFile: '{"maxRounds":2}' })), { maxRounds: 2 })
  const tracker = { kind: 'gitlab', states: { ready: 'ready' } }
  assert.deepEqual(projectConfig(setup({ homeFile: JSON.stringify({ base: 'develop', tracker }) })), { base: 'develop', tracker })
})

test('both files: keys merge and the home file wins on a clash', () => {
  const repo = setup({ repoFile: '{"base":"main","maxRounds":2,"checks":{"unit":"node a.mjs"}}', homeFile: '{"base":"develop","tracker":{"kind":"github","states":{}}}' })
  assert.deepEqual(projectConfig(repo), { base: 'develop', maxRounds: 2, checks: { unit: 'node a.mjs' }, tracker: { kind: 'github', states: {} } })
  assert.equal(detectChecks(repo).checks[0].command, 'node a.mjs') // other readers see the merged config
})

test('a broken file returns { error } naming the file; the other file does not hide it', () => {
  const repo = setup({ repoFile: '{"base":"main"}', homeFile: '{nope' })
  const cfg = projectConfig(repo)
  assert.deepEqual(Object.keys(cfg), ['error'])
  assert.match(cfg.error, /projects[\\/].*\.json: /)
  assert.match(projectConfig(setup({ repoFile: '{nope' })).error, /^\.ardhan\/project\.json: /)
})

test('the mr block merges key by key: a home mr.reviewer does not hide the repo\'s mr.labels; the home file wins on a shared key', () => {
  const repo = setup({ repoFile: '{"mr":{"labels":["fe"],"title":"{sentence}","reviewer":"old"}}', homeFile: '{"mr":{"reviewer":"rev"}}' })
  assert.deepEqual(projectConfig(repo).mr, { labels: ['fe'], title: '{sentence}', reviewer: 'rev' })
  assert.deepEqual(projectConfig(setup({ repoFile: '{"mr":{"labels":["fe"]}}' })).mr, { labels: ['fe'] }, 'one file alone')
  assert.deepEqual(projectConfig(setup({ repoFile: '{"mr":"nope"}', homeFile: '{"mr":{"reviewer":"rev"}}' })).mr, { reviewer: 'rev' }, 'a repo mr that is not an object does not break the merge')
})

test('saveMrReviewer writes mr.reviewer into the home file, keeping its other keys and mr keys; the repo file is never written', () => {
  const repoFile = '{"mr":{"labels":["fe"]},"maxRounds":2}'
  const repo = setup({ repoFile, homeFile: '{"base":"develop","mr":{"title":"{sentence}"}}' })
  const file = saveMrReviewer(repo, 'alice')
  assert.equal(file, homeProjectFile(repo))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { base: 'develop', mr: { title: '{sentence}', reviewer: 'alice' } })
  assert.equal(readFileSync(join(repo, '.ardhan', 'project.json'), 'utf8'), repoFile)
  assert.deepEqual(projectConfig(repo).mr, { labels: ['fe'], title: '{sentence}', reviewer: 'alice' })
  // no home file yet: it is made, with the projects folder
  const fresh = setup()
  saveMrReviewer(fresh, 'bob')
  assert.deepEqual(JSON.parse(readFileSync(homeProjectFile(fresh), 'utf8')), { mr: { reviewer: 'bob' } })
})

test('saveMrReviewer refuses a home file it cannot read and leaves it as it is', () => {
  const repo = setup({ homeFile: '{nope' })
  assert.throws(() => saveMrReviewer(repo, 'alice'))
  assert.equal(readFileSync(homeProjectFile(repo), 'utf8'), '{nope')
  const arr = setup({ homeFile: '[1]' })
  assert.throws(() => saveMrReviewer(arr, 'alice'), /not a JSON object/)
})

test('namesFolder: a folder named as a whole word or path', () => {
  for (const c of ['cd web', 'npm --prefix web test', '--prefix=web', 'node ./web/x.mjs', 'tsc -p "web/tsconfig.json"', 'cd web&&npm t', 'cd web;ls']) assert.ok(namesFolder(c, 'web'), c)
  for (const c of ['webpack', 'my-web', 'web-app', 'cd apps/web', '../web', 'web.js', '', undefined]) assert.ok(!namesFolder(c, 'web'), String(c))
  assert.ok(namesFolder('cd apps\\web', 'apps/web'))
  assert.ok(!namesFolder('cd appsxweb', 'apps.web'), 'a folder name is not a pattern')
})

test('installCommand: install scripts are off by default, per package manager', () => {
  const repo = setup()
  const dirOf = (...files) => { const d = mkdtempSync(join(tmpdir(), 'ardhan-inst-')); for (const f of files) writeFileSync(join(d, f), ''); return d }
  assert.deepEqual(installCommand(dirOf('package-lock.json'), { repo }), ['npm', 'ci', '--no-audit', '--no-fund', '--ignore-scripts'])
  assert.deepEqual(installCommand(dirOf('package.json'), { repo }), ['npm', 'ci', '--no-audit', '--no-fund', '--ignore-scripts'])
  assert.deepEqual(installCommand(dirOf('pnpm-lock.yaml'), { repo }), ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'])
  assert.deepEqual(installCommand(dirOf('yarn.lock'), { repo }), ['yarn', 'install', '--frozen-lockfile', '--ignore-scripts'])
  assert.deepEqual(installCommand(dirOf('yarn.lock', '.yarnrc.yml'), { repo }), ['yarn', 'install', '--frozen-lockfile', '--mode=skip-build'])
  assert.ok(installCommand(dirOf('package-lock.json')).includes('--ignore-scripts')) // no repo given: still off
})

test('installCommand: win32 still wraps in cmd, flag kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-inst-'))
  writeFileSync(join(dir, 'package-lock.json'), '')
  assert.deepEqual(installCommand(dir, { repo: dir, platform: 'win32' }), ['cmd', '/d', '/s', '/c', 'npm', 'ci', '--no-audit', '--no-fund', '--ignore-scripts'])
})

test('installCommand: only the home file turns install scripts on; the repo file cannot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-inst-'))
  writeFileSync(join(dir, 'package-lock.json'), '')
  const on = '{"installScripts":true}'
  const home = setup({ homeFile: on })
  assert.deepEqual(installCommand(dir, { repo: home }), ['npm', 'ci', '--no-audit', '--no-fund'])
  assert.equal(homeInstallScripts(home), true)
  const repoOnly = setup({ repoFile: on })
  assert.ok(installCommand(dir, { repo: repoOnly }).includes('--ignore-scripts'))
  assert.equal(homeInstallScripts(repoOnly), false)
  // a value that is not exactly true, and a broken home file, keep scripts off
  for (const bad of ['{"installScripts":"true"}', '{"installScripts":1}', '{"installScripts":false}', '{nope', '[]', 'null']) {
    assert.equal(homeInstallScripts(setup({ homeFile: bad })), false, bad)
  }
})

test('skippedScriptHint: names the home file and key for a skipped-script failure, nothing for other output', () => {
  const repo = setup()
  const hint = (o) => skippedScriptHint(o, repo)
  for (const out of ['Error: @prisma/client did not initialize yet. Please run "prisma generate"', "Error: Cannot find module '../build/Release/x.node'",
    'Could not load the "sharp" module using the linux-x64 runtime', 'Error: You installed esbuild for another platform than the one you are running', 'gyp ERR! build error']) {
    const h = hint(out)
    assert.ok(h.includes(`~/.ardhan/projects/${basename(repo)}.json`), out)
    assert.ok(h.includes('"installScripts": true'), out)
  }
  assert.equal(hint('AssertionError: 1 !== 2'), '')
  assert.equal(skippedScriptHint(undefined), '')
  assert.ok(skippedScriptHint('node-gyp failed').includes('~/.ardhan/projects/<repo>.json'))
})

test('installEnv: scripts stay off for a yarn 1 repo whose .yarnrc.yml picks the berry flag', (t) => {
  const yarn = spawnSync('yarn', ['--version'], { encoding: 'utf8' })
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-yarn1-'))
  const dep = join(dir, 'dep')
  const app = join(dir, 'app')
  mkdirSync(dep); mkdirSync(app)
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', scripts: { postinstall: `node -e "require('fs').writeFileSync('${join(dir, 'RAN').replaceAll('\\', '/')}','1')"` } }))
  writeFileSync(join(app, 'package.json'), '{"name":"app","version":"1.0.0","dependencies":{"dep":"file:../dep"}}')
  writeFileSync(join(app, '.yarnrc.yml'), '')
  writeFileSync(join(app, 'yarn.lock'), '')
  assert.deepEqual(installEnv(app), { npm_config_ignore_scripts: 'true', YARN_IGNORE_SCRIPTS: 'true', YARN_ENABLE_SCRIPTS: 'false', YARN_ENABLE_STRICT_SETTINGS: 'false' })
  if (!yarn.stdout?.startsWith('1.')) return t.skip('no yarn 1 on PATH')
  const argv = installCommand(app, { repo: app }).filter((a) => a !== '--frozen-lockfile')
  const r = spawnSync(argv[0], argv.slice(1), { cwd: app, encoding: 'utf8', env: { ...process.env, ...installEnv(app), YARN_CACHE_FOLDER: join(dir, 'cache') } })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(join(app, 'node_modules', 'dep')), 'installed')
  assert.ok(!existsSync(join(dir, 'RAN')), 'the postinstall script did not run')
})
