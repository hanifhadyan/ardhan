// Commit identity: the run repo's git config user.name/user.email (local > global > system), else the operating-system user as `<user>@noidentity`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git, gitIdentity, osIdentity, FALLBACK_IDENTITY } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'

const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const tmp = (p) => mkdtempSync(join(tmpdir(), p))

/** A runner whose git sees `global` as ~/.gitconfig (a file path or /dev/null) and no system config. */
const runnerWith = (global) => {
  const run = nodeRunner()
  return (argv, o = {}) => run(argv, { ...o, env: { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', ...o.env } })
}
const globalFile = (name, email) => {
  const f = join(tmp('ardhan-gconf-'), 'gitconfig')
  writeFileSync(f, `[user]\n\tname = ${name}\n\temail = ${email}\n`)
  return f
}
const setConfig = async (run, repo, name, email) => {
  if (name !== undefined) await git(run, repo, ['config', 'user.name', name])
  if (email !== undefined) await git(run, repo, ['config', 'user.email', email])
}
const idOf = (name, email) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email })
const fallback = idOf(FALLBACK_IDENTITY.name, FALLBACK_IDENTITY.email)
const FALLBACK_LOG = Object.values(fallback).join(' ') // as `%an %ae %cn %ce` prints it

test('osIdentity: names the operating-system user, never the tool; a user name git would refuse still gives an identity', () => {
  const of = (username) => { const id = osIdentity(() => ({ username })); return `${id.name} <${id.email}>` }
  assert.equal(of('sam'), 'sam <sam@noidentity>')
  assert.equal(of('Sam Lee'), 'Sam Lee <sam-lee@noidentity>')
  assert.equal(of('CORP\\sam<x>\n'), 'CORPsamx <corpsamx@noidentity>')
  for (const none of ['', '...', undefined]) assert.equal(of(none), 'user <user@noidentity>')
  assert.equal(osIdentity(() => { throw new Error('no passwd entry') }).name, 'user')
})

async function bareRepo(run) {
  const dir = tmp('ardhan-id-')
  await git(run, dir, ['init', '-q', '-b', 'main'])
  return dir
}

test('gitIdentity: local beats global; none gives the fallback', async () => {
  const run = runnerWith(globalFile('Global Dev', 'global@x.test'))
  const repo = await bareRepo(run)
  assert.deepEqual(await gitIdentity(run, repo), idOf('Global Dev', 'global@x.test'))
  await setConfig(run, repo, 'Repo Dev', 'dev@repo.test')
  assert.deepEqual(await gitIdentity(run, repo), idOf('Repo Dev', 'dev@repo.test'))
  const none = runnerWith('/dev/null')
  assert.deepEqual(await gitIdentity(none, await bareRepo(none)), fallback)
})

test('gitIdentity: an invalid value gives the fallback for both fields', async () => {
  const run = runnerWith('/dev/null')
  for (const [name, email] of [['Repo Dev', ''], ['Repo Dev', '   '], ['  ', 'dev@repo.test'], ['a\nb', 'dev@repo.test'], ['Repo Dev', 'a@b\nc'], ['Repo Dev', undefined], [undefined, 'dev@repo.test']]) {
    const repo = await bareRepo(run)
    await setConfig(run, repo, name, email)
    assert.deepEqual(await gitIdentity(run, repo), fallback, JSON.stringify([name, email]))
  }
  // CR in the value: embedded or trailing (git's own output LF must not hide a trailing CR)
  for (const [name, email] of [['a\rb', 'dev@repo.test'], ['Repo Dev\r', 'dev@repo.test'], ['Repo Dev', 'dev@repo.test\r'], ['Repo Dev', '\r']]) {
    const repo = await bareRepo(run)
    await setConfig(run, repo, name, email)
    assert.deepEqual(await gitIdentity(run, repo), fallback, JSON.stringify([name, email]))
  }
})

/** A repo with the given config and one commit (by `seed`), ready for a run; also points ARDHAN_HOME at a fresh store. */
async function seedRepo(run, { name, email }) {
  const repo = await bareRepo(run)
  await setConfig(run, repo, name, email)
  mkdirSync(join(repo, '.ardhan'))
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node -e 0' }, lessons: false }))
  writeFileSync(join(repo, 'app.js'), 'export const a = 1\n')
  await git(run, repo, ['add', '-A'])
  await git(run, repo, ['-c', 'user.name=seed', '-c', 'user.email=seed@x.test', 'commit', '-q', '-m', 'init'])
  process.env.ARDHAN_HOME = tmp('ardhan-id-home-')
  return repo
}

/** A run on a repo with the given config; the fake backend records args.env and leaves an uncommitted file. */
async function runOn(run, cfg) {
  const repo = await seedRepo(run, cfg)
  const store = new Store()
  const envs = []
  const runAgent = async (a) => {
    envs.push({ role: a.role, env: a.env })
    if (a.role === 'implementer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'done' } }
    return { ok: true, text: '', structured: { ready: true, summary: 'ok', criteria: [], findings: [] } }
  }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'set a to 2' }))
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const log = (await git(run, out.worktree.path, ['log', '-2', '--format=%s|%an %ae %cn %ce'])).stdout.trim().split('\n')
  return { envs, log }
}

test('engine: the leftover commit and every agent env use the repo identity, not the global one', async () => {
  const run = runnerWith(globalFile('Global Dev', 'global@x.test'))
  const { envs, log } = await runOn(run, { name: 'Repo Dev', email: 'dev@repo.test' })
  assert.deepEqual(log, ['chore: commit leftover changes|Repo Dev dev@repo.test Repo Dev dev@repo.test', 'init|seed seed@x.test seed seed@x.test'])
  assert.ok(envs.length >= 2)
  for (const e of envs) assert.deepEqual(e.env, idOf('Repo Dev', 'dev@repo.test'), e.role)
})

test('engine: a repo with no identity commits and runs agents as the operating-system user', async () => {
  const run = runnerWith('/dev/null')
  const { envs, log } = await runOn(run, {})
  assert.deepEqual(log.slice(0, 1), [`chore: commit leftover changes|${FALLBACK_LOG}`])
  for (const e of envs) assert.deepEqual(e.env, fallback, e.role)
})

test('engine: the identity is read once per run (one `git config --get user.name`)', async () => {
  const base = runnerWith(globalFile('Global Dev', 'global@x.test'))
  let reads = 0
  const run = (argv, o) => {
    if (argv.includes('--get') && argv.includes('user.name')) reads++
    return base(argv, o)
  }
  await runOn(run, { name: 'Repo Dev', email: 'dev@repo.test' }) // execute + startCommit: many commits and agents
  assert.equal(reads, 1)
})

test('engine: the read-only stash commit uses the identity, with no identity configured anywhere', async () => {
  const run = runnerWith('/dev/null')
  const repo = await seedRepo(run, {})
  const store = new Store()
  const runAgent = async (a) => { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 999\n'); return { ok: true, text: 'done' } }
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  const wt = await engine.worktree(r.id)
  const res = await engine.agent(r.id, 'reviewer', 'reviewer', { cwd: wt.path, prompt: 'p' })
  assert.match(res.error, /may only read/)
  assert.match((await git(run, wt.path, ['stash', 'list'])).stdout, /read-only reviewer/)
  assert.equal((await git(run, wt.path, ['log', '-1', '--format=%an %ae %cn %ce', 'stash@{0}'])).stdout.trim(), FALLBACK_LOG)
})
