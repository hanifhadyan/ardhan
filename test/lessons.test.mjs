// Lessons: what went wrong in a repo feeds the next run. The store, the facts a finished run yields, the retro the
// engine holds after each run, the lessons block in the briefs and the `ardhan lessons` command.
import './own-temp.mjs' // first: a foreground run deletes old temporary files
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun } from '../src/store.js'
import { resolveRoles } from '../src/models.js'
import { tasksOf } from '../src/team.js'
import { implementerBrief, debuggerBrief, plannerBrief, lessonsBlock } from '../src/briefs.js'
import { MAX_LESSONS, lessonsPath, normalizeLesson, loadLessons, addLessons, removeLesson, clearLessons, factsOf, rankLessons, SELF } from '../src/lessons.js'
import { nextIssue } from '../src/self.js'
import { main, statusText } from '../bin/ardhan.mjs'
import { clearHostEnv, NO_HERMES } from './host-env.mjs'

const run = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const clear = { structured: { ready: true, summary: 'ok', criteria: [], findings: [] } }

const home = () => { process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-lessons-')); return process.env.ARDHAN_HOME }

async function makeRepo(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-lrepo-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), "import {readFileSync} from 'node:fs'; if (readFileSync('app.js','utf8').includes('BUG')) { console.error('app.js has a BUG'); process.exit(1) }")
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 4, ...config }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  return dir
}

/** An agent backend (deps.runAgent) that records every call; `retro` answers the retro role. */
function backend({ retro, bug = true } = {}) {
  const calls = []
  const runAgent = async (a) => {
    calls.push(a)
    if (a.role === 'implementer') { writeFileSync(join(a.cwd, 'app.js'), `export const a = 2${bug ? ' // BUG' : ''}\n`); return { ok: true, text: 'done' } }
    if (a.role === 'repairer') { writeFileSync(join(a.cwd, 'app.js'), 'export const a = 2\n'); return { ok: true, text: 'fixed' } }
    if (a.role === 'retro') return retro ? retro(a) : { ok: true, text: '', structured: { lessons: [] } }
    return { ok: true, text: '', structured: clear.structured }
  }
  return { calls, runAgent }
}

const engineFor = (store, runAgent) => new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
/** Run to the outcome, then wait for the background retro (engine.execute returns without it). */
const execute = async (engine, id) => { const out = await engine.execute(id, {}); await engine.retros.get(id); return out }
const retroCalls = (calls) => calls.filter((c) => c.role === 'retro')

test('store: key is folder name + short sha256; add, dedupe by normalised text, remove, clear', () => {
  home()
  const repo = '/work/projects/my-app'
  assert.match(lessonsPath(repo), /lessons[\\/]my-app-[0-9a-f]{12}\.json$/)
  assert.notEqual(lessonsPath('/a/my-app'), lessonsPath('/b/my-app')) // same folder name, other path
  assert.deepEqual(loadLessons(repo), [])

  assert.deepEqual(addLessons(repo, [{ text: 'Run the build in /tmp/wt-12 with a real install.', kind: 'build', runId: 'A-1' }, { text: 'Pin the node version.', kind: 'nonsense' }]), { added: 2, bumped: 0 })
  const [a, b] = loadLessons(repo)
  assert.match(a.id, /^[0-9a-f]{8}$/)
  assert.deepEqual([a.kind, a.hits, a.runId, typeof a.at], ['build', 1, 'A-1', 'number'])
  assert.equal(b.kind, 'process') // an unknown kind falls back

  // the same lesson with other digits, another path and other case bumps hits and at instead of adding
  assert.equal(normalizeLesson('RUN the build in /var/x/wt-99 with a REAL install'), normalizeLesson('Run the build in /tmp/wt-12 with a real install.'))
  const before = a.at
  assert.deepEqual(addLessons(repo, [{ text: 'run THE build in C:\\wt\\7 with a real install', runId: 'A-2' }, { text: 'Pin the node version', kind: 'build' }, { text: '  ' }]), { added: 0, bumped: 2 })
  const after = loadLessons(repo)
  assert.equal(after.length, 2)
  assert.deepEqual([after[0].hits, after[0].runId, after[1].hits], [2, 'A-2', 2])
  assert.ok(after[0].at >= before)
  assert.deepEqual(addLessons(repo, [{ text: 'same one' }, { text: 'Same one.' }]), { added: 1, bumped: 0 }) // a repeat inside one call counts once

  assert.equal(removeLesson(repo, 'nope'), false)
  assert.equal(removeLesson(repo, a.id), true)
  assert.equal(loadLessons(repo).some((l) => l.id === a.id), false)
  assert.equal(clearLessons(repo), 2)
  assert.deepEqual(loadLessons(repo), [])
  assert.equal(existsSync(lessonsPath(repo)), false)
})

test('addLessons: a run counts once per lesson; a new run bumps; an item without a runId still bumps', () => {
  home()
  const repo = mkdtempSync(join(tmpdir(), 'ardhan-lrepo-'))
  const T = 'Run the build with a real install in worktrees.'
  assert.deepEqual(addLessons(repo, [{ text: T, runId: 'A-1' }]), { added: 1, bumped: 0 })
  assert.deepEqual(addLessons(repo, [{ text: T, runId: 'A-1' }]), { added: 0, bumped: 0 })
  const first = loadLessons(repo)[0]
  assert.deepEqual([first.hits, first.runs], [1, ['A-1']])
  assert.deepEqual(addLessons(repo, [{ text: T, runId: 'A-2' }]), { added: 0, bumped: 1 })
  const second = loadLessons(repo)[0]
  assert.deepEqual([second.hits, second.runs], [2, ['A-1', 'A-2']])
  assert.deepEqual(addLessons(repo, [{ text: T }]), { added: 0, bumped: 1 }) // no runId: counted as before
  assert.equal(loadLessons(repo)[0].hits, 3)
  // sameAs names a saved lesson in other words: the same run still counts once
  assert.deepEqual(addLessons(repo, [{ text: 'Other words.', runId: 'A-2', sameAs: second.id }]), { added: 0, bumped: 0 })
  // a lesson saved before `runs` existed knows its one run by `runId`
  mkdirSync(join(lessonsPath(repo), '..'), { recursive: true })
  writeFileSync(lessonsPath(repo), JSON.stringify({ lessons: [{ id: 'legacy01', text: 'Old lesson.', kind: 'process', at: 1, runId: 'A-9', hits: 1 }] }))
  assert.deepEqual(addLessons(repo, [{ text: 'Old lesson.', runId: 'A-9' }]), { added: 0, bumped: 0 })
})

test('retro: a stalled run retro-ed twice leaves one hit on the Ardhan lesson and no self-fix issue', async () => {
  const repo = await makeRepo()
  home()
  const runAgent = async () => ({ ok: true, text: '', structured: { lessons: [{ text: 'Stop an agent that stalls.', kind: 'process', about: 'ardhan', same_as: '' }] } })
  const store = new Store()
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  store.update(r.id, (x) => { x.stage = 'ready'; x.outcome = 'READY'; x.history = [{ round: 1, stalled: true, items: ['agent:stalled'] }, { round: 2, results: [], items: [] }] })
  const a = await engine.retro(r.id)
  const b = await engine.retro(r.id) // a resumed run ends again: the same facts, the same lesson
  assert.deepEqual([a.self, b.self], [{ added: 1, bumped: 0 }, { added: 0, bumped: 0 }])
  const [issue] = loadLessons(SELF)
  assert.deepEqual([issue.hits, issue.runs], [1, [r.id]])
  assert.equal(nextIssue(loadLessons(SELF)), null)
})

/** A finished run with one fact (a stalled round), and an engine whose retro agent answers `answer(prompt)`. */
async function stalledRun(repo, answer) {
  const prompts = []
  const runAgent = async (a) => { prompts.push(a.prompt); return { ok: true, text: '', structured: { lessons: [answer(a.prompt)] } } }
  const store = new Store()
  const engine = new Engine({ run, store, runAgent, roles: () => resolveRoles(catalog) })
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'g' }))
  store.update(r.id, (x) => { x.stage = 'ready'; x.outcome = 'READY'; x.history = [{ round: 1, stalled: true, items: ['agent:stalled'] }, { round: 2, results: [], items: [] }] })
  return { engine, id: r.id, prompts }
}

test('retro: saved repo lessons are shown and a repo same_as bumps hits', async () => {
  const repo = await makeRepo()
  home()
  addLessons(repo, [{ text: 'Add a lint rule that bans copying the fetch call.', kind: 'tests', runId: 'A-0' }])
  const [saved] = loadLessons(repo)
  const { engine, id, prompts } = await stalledRun(repo, (p) => {
    const m = /`+saved-repo-lessons\n([0-9a-f]{8}): /.exec(p) // the agent can only repeat an id it was shown
    return { text: 'Never copy the fetch call; a lint rule should catch it.', kind: 'tests', about: 'repo', same_as: m ? m[1] : '' }
  })
  assert.deepEqual(await engine.retro(id), { added: 0, bumped: 1, self: { added: 0, bumped: 0 } })
  assert.match(prompts[0], new RegExp(`\`+saved-repo-lessons\\n${saved.id}: Add a lint rule that bans copying the fetch call\\.\\n\`+`))
  const after = loadLessons(repo)
  assert.deepEqual(after.map((l) => [l.id, l.hits]), [[saved.id, 2]]) // bumped, nothing new
  assert.deepEqual(loadLessons(SELF), [])
  const brief = plannerBrief({ goal: 'g', repo, lessons: loadLessons(repo) })
  assert.match(brief, /seen 2 times\n`+lesson\nAdd a lint rule/)
  assert.match(brief, /a repeated code-mistake lesson that no existing check catches → one acceptance criterion that adds a rule to the repo's existing linter config or a test/)
})

test('retro: a run whose facts are unrelated adds a lesson and leaves the saved one at one hit', async () => {
  const repo = await makeRepo()
  home()
  addLessons(repo, [{ text: 'Add a lint rule that bans copying the fetch call.', kind: 'tests', runId: 'A-0' }])
  const { engine, id } = await stalledRun(repo, () => ({ text: 'Pin the node version in CI.', kind: 'build', about: 'repo', same_as: '' }))
  assert.deepEqual(await engine.retro(id), { added: 1, bumped: 0, self: { added: 0, bumped: 0 } })
  assert.deepEqual(loadLessons(repo).map((l) => l.hits), [1, 1])
})

test('addLessons: an id from the other store adds instead of bumping', () => {
  home()
  const repo = '/work/other-store'
  addLessons(repo, [{ text: 'A repo lesson.', runId: 'A-0' }])
  addLessons(SELF, [{ text: 'An Ardhan issue.', runId: 'A-0' }])
  const [r] = loadLessons(repo)
  const [s] = loadLessons(SELF)
  assert.deepEqual(addLessons(repo, [{ text: 'Repo words for the issue.', runId: 'A-1', sameAs: s.id }]), { added: 1, bumped: 0 })
  assert.deepEqual(addLessons(SELF, [{ text: 'Issue words for the repo lesson.', runId: 'A-1', sameAs: r.id }]), { added: 1, bumped: 0 })
  assert.deepEqual(loadLessons(SELF).map((l) => [l.id === s.id, l.hits]), [[true, 1], [false, 1]]) // SELF hits as they were
  assert.deepEqual(loadLessons(repo).map((l) => [l.id === r.id, l.hits]), [[true, 1], [false, 1]]) // the repo lesson is not bumped either
})

test('store: at most 30 are kept, the least-hit and oldest are dropped first; a corrupt file reads as none', () => {
  home()
  const repo = '/work/capped'
  addLessons(repo, Array.from({ length: MAX_LESSONS }, (_, i) => ({ text: `lesson ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))} about thing`.replace(/[0-9]/g, '') })))
  assert.equal(loadLessons(repo).length, MAX_LESSONS)
  const keep = loadLessons(repo)[5]
  addLessons(repo, [{ text: keep.text }]) // 2 hits: survives
  addLessons(repo, [{ text: 'a brand new lesson' }])
  const left = loadLessons(repo)
  assert.equal(left.length, MAX_LESSONS)
  assert.ok(left.some((l) => l.id === keep.id), 'the lesson with most hits stays')
  assert.ok(left.some((l) => l.text === 'a brand new lesson'))
  assert.equal(left.some((l) => l.text === 'lesson aa about thing'), false, 'the oldest single-hit one was dropped')

  writeFileSync(lessonsPath(repo), '{ not json')
  assert.deepEqual(loadLessons(repo), [])
  assert.deepEqual(addLessons(repo, [{ text: 'fresh start' }]), { added: 1, bumped: 0 }) // the next write replaces it
})

/** Which of the one-lesson texts are relevant to `paths`: a relevant one moves before the higher-hit filler. */
const relevant = (paths, lessons, texts) => lessons.filter((text) => rankLessons([{ text: 'filler', hits: 9 }, { text, hits: 1 }], { paths, texts })[0].text === text)

test('rankLessons: relevant lessons first, then most hits and newest; no paths keeps the old order and the input', () => {
  const list = [{ text: 'none, often', hits: 5, at: 1 }, { text: 'about src/a.js, old', hits: 1, at: 1 }, { text: 'about src/a.js, back', hits: 2, at: 1 }, { text: 'about src/a.js, new', hits: 1, at: 2 }, { text: 'none, new', hits: 1, at: 9 }]
  const before = list.map((l) => l.text)
  assert.deepEqual(rankLessons(list, { paths: ['src/a.js'] }).map((l) => l.text), ['about src/a.js, back', 'about src/a.js, new', 'about src/a.js, old', 'none, often', 'none, new'])
  for (const paths of [undefined, [], ['docs/x.md']]) assert.deepEqual(rankLessons(list, { paths }).map((l) => l.text), ['none, often', 'about src/a.js, back', 'none, new', 'about src/a.js, new', 'about src/a.js, old'])
  assert.deepEqual(list.map((l) => l.text), before)
  assert.deepEqual(rankLessons(undefined, { paths: ['src/a.js'] }), [])
})

test('rankLessons: a full path matches that path or a folder or glob holding it; a folder matches what is inside it', () => {
  const texts = ['Fix src/auth/login.js first.', 'Look at (src/auth/login.js:12).', 'Read `SRC\\Auth\\Login.js`.', 'Keep src/auth/ small.', 'Never touch lib/auth/login.js.', 'Fix src/auth/logout.js.']
  const hit = ['Fix src/auth/login.js first.', 'Look at (src/auth/login.js:12).', 'Read `SRC\\Auth\\Login.js`.', 'Keep src/auth/ small.']
  assert.deepEqual(relevant(['src/auth/login.js'], texts), hit)
  assert.deepEqual(relevant(['.\\Src\\auth\\LOGIN.js:40'], texts), hit)
  for (const holds of ['src/auth', 'src/auth/', 'src/**/*.js', 'src/auth/{login,x}.js']) assert.ok(relevant([holds], ['Fix src/auth/login.js first.']).length, holds)
  assert.deepEqual(relevant(['login.js'], ['Fix src/auth/login.js first.']), []) // a full path never matches by its name alone
  assert.deepEqual(relevant(['src/authz/a.js'], ['Keep src/auth/ small.']), [])
  assert.deepEqual(relevant(['src/a.js'], ['Run the tests in src/*.js.']), []) // a lesson's text is never a pattern
})

test('rankLessons: a glob covers the folders under its fixed part, and no other folder or file', () => {
  const texts = ['Keep src/auth/ isolated.', 'Keep src/auth isolated.', 'Keep src/a/b/ isolated.', 'Keep lib/auth/ isolated.', 'Fix src/auth/login.ts.']
  assert.deepEqual(relevant(['src/**/*.js'], texts), texts.slice(0, 3))
  assert.deepEqual(relevant(['src/*/index.js'], texts), texts.slice(0, 3))
  assert.deepEqual(relevant(['src/*.js'], texts), texts.slice(0, 3))
  assert.deepEqual(relevant(['*.js'], texts), []) // no fixed folder: it stands for none
})

test('rankLessons: a file without an extension matches by its bare name, shared names and prose words do not', () => {
  assert.equal(relevant(['build/Makefile'], ['Check the Makefile before changing targets.']).length, 1)
  assert.equal(relevant(['LICENSE'], ['Keep the year in the LICENSE.', 'Sign the license header.']).length, 2)
  assert.equal(relevant(['ci/Gemfile:3'], ['Pin rails in the Gemfile']).length, 1)
  assert.deepEqual(relevant(['docs/README', 'src/App'], ['Read the README.', 'The App starts slowly.']), [])
  assert.equal(relevant(['build/makefile', 'bin/tool'], ['Run the tool after the makefile.']).length, 1)
  assert.deepEqual(relevant(['test/'], ['Add a test for auth.']), []) // a folder gives no file name
})

test('rankLessons: a quoted or backticked path with spaces is one path, a quoted command is not', () => {
  const texts = ['Keep `src/account settings/page.tsx` small.', 'Keep "src\\account settings\\page.tsx:4" small.', "Keep 'src/account settings/' small."]
  assert.deepEqual(relevant(['src/account settings/page.tsx'], texts), texts)
  assert.deepEqual(relevant(['src/other settings/page.tsx'], texts), [])
  assert.deepEqual(relevant(['docs/user guide.md'], ['Keep docs/user guide.md short.', 'Keep docs/user guide.mdx short.']), ['Keep docs/user guide.md short.'])
  const commands = ['Run `npm run test src/a.js` first.', 'Run `src/run.sh --all src/a.js` first.', "It's in 'src/b.js and src/a.js' too."]
  assert.deepEqual(relevant(['src/a.js'], commands), commands)
})

test('rankLessons: a glob with many wildcards from a spec or goal does not stall a brief', () => {
  const inside = `Keep src/${'a'.repeat(50)} small.`
  assert.deepEqual(relevant([`src/${'*a'.repeat(25)}b`], [inside, 'Keep lib/a small.']), [inside]) // by its fixed part, never as a regex
  assert.equal(relevant(['src/**/*.test.*'], ['Fix src/a/b.test.js.']).length, 1)
})

test('rankLessons: a root-level brace or extensionless glob matches the files inside it', () => {
  assert.equal(relevant(['**/*.{ts,tsx}'], ['Fix src/a.ts']).length, 1)
  assert.equal(relevant(['{src,lib}/**/*.js'], ['Fix src/a.js']).length, 1)
  assert.equal(relevant(['**/Dockerfile'], ['Fix api/Dockerfile']).length, 1)
})

test('rankLessons: a glob with more than 3 wildcards is judged by its fixed part', () => {
  assert.deepEqual(relevant(['apps/*/src/**/*.test.*'], ['Fix apps/web/src/a.test.ts', 'Fix lib/a.test.ts']), ['Fix apps/web/src/a.test.ts'])
  assert.equal(relevant(['src/**/__tests__/**/*.test.*'], ['Fix src/a/__tests__/b.test.js']).length, 1)
})

test('rankLessons: a folder or glob with a space holds the files inside it', () => {
  for (const path of ['src/account settings/', 'src/account settings/**']) {
    assert.deepEqual(relevant([path], ['Keep src/account settings/page.tsx small.', 'Keep src/other settings/page.tsx small.']), ['Keep src/account settings/page.tsx small.'], path)
  }
})

test('rankLessons: a one-segment folder is not the same word in a text, as in a failed `test` check', () => {
  const lesson = ['Put fixtures under test/ only.']
  assert.deepEqual(relevant([], lesson, ['Check `test` fails']), [])
  for (const text of ['FAIL test/a.test.mjs', 'at ./test/x.js:3', 'Nothing under test/ ran.']) assert.deepEqual(relevant([], lesson, [text]), lesson, text)
})

test('rankLessons: a huge run of `{` in check output is searched in linear time', () => {
  const start = Date.now()
  assert.equal(relevant([], ['Fix src/a.js.'], [`${'{'.repeat(200_000)} src/a.js`]).length, 1)
  assert.ok(Date.now() - start < 5000) // read as paths, unbounded, it took 16 s
})

test('rankLessons: a wildcard bomb in check output is no pattern', () => {
  const start = Date.now()
  assert.deepEqual(relevant(['src/x.js'], [`Keep src/${'a'.repeat(50)} small.`], [`src/${'*a'.repeat(25)}b`]), [])
  assert.ok(Date.now() - start < 500)
})

test('rankLessons: a text names a path or file only as a whole, never as a piece of a longer one', () => {
  const lessons = ['Fix lib/x.js.', 'Fix x.js.', 'Keep lib/sub/ small.']
  for (const text of ['FAIL lib/x.js', './lib/x.js:12:3', '(lib\\X.js)', 'see lib/x.js.']) assert.deepEqual(relevant([], lessons, [text]), lessons.slice(0, 2), text)
  for (const text of ['mylib/x.js', 'a/lib/x.js', '../lib/x.js', 'lib/x.json', 'lib/x.js.map', 'lib/x.js-old', 'lib/x.js/y']) assert.ok(!relevant([], lessons, [text]).includes('Fix lib/x.js.'), text)
  assert.deepEqual(relevant([], lessons, ['pre-x.js x.js_ .x.js x.jsx']), [])
  assert.deepEqual(relevant([], lessons, ['at lib/sub/deep.js']), ['Keep lib/sub/ small.'])
  assert.deepEqual(relevant([], ['Say e.g. why.', 'Pin 1.2 here.'], ['e.g. 1.2']), [])
  assert.deepEqual(relevant([], ['Run test/*.test.mjs first.'], ['node --test test/*.test.mjs']), [])
})

test('rankLessons: route folders with brackets or parentheses match literally', () => {
  const texts = ['Keep (in app/(shop)/[id]) server only.', 'See app/(shop)/[id]/page.tsx.', 'The [locale]/(auth) group needs a guard.']
  assert.deepEqual(relevant(['app/(shop)/[id]/page.tsx'], texts), texts.slice(0, 2))
  assert.deepEqual(relevant(['app/shop/i/page.tsx'], texts), [])
  assert.deepEqual(relevant(['[locale]/(auth)/page.tsx'], texts), texts.slice(2))
})

test('rankLessons: a bare file name matches that name in any folder, except the names many folders share', () => {
  assert.equal(relevant(['src/lessons.js'], ['Test lessons.js.', 'Test Lessons.JS, then stop', 'Test briefs.js.']).length, 2)
  assert.equal(relevant(['ci/Dockerfile'], ['Pin the base image in the Dockerfile.']).length, 1)
  for (const name of ['index.ts', 'page.tsx', 'layout.tsx', 'route.ts', 'main.go', 'app.js', 'README.md']) {
    assert.deepEqual(relevant([`web/x/${name}`, name], [`Check ${name} again.`]), [], name)
    assert.equal(relevant([`web/x/${name}`], [`Check web/x/${name} again.`]).length, 1, name)
  }
  assert.deepEqual(relevant(['test/'], ['Add a test for it, e.g. one.']), []) // a prose word is no file name
  assert.equal(relevant([`${'{a,b}'.repeat(60)}/x.js`, 'src/a.js'], ['Fix src/a.js.']).length, 1) // a brace run from check output does not explode
})

test('factsOf: recorded run shapes become short facts; a READY round-1 run has none', () => {
  const ready1 = { stage: 'ready', outcome: 'READY', history: [{ round: 1, items: [] }], notes: [], baseFailures: {} }
  assert.deepEqual(factsOf(ready1), [])
  assert.deepEqual(factsOf({ ...ready1, stage: 'cancelled' }), [])

  const repaired = factsOf({ stage: 'ready', outcome: 'READY', notes: [], history: [
    { round: 1, results: [], items: ['check:unit:app.js has a bug\nsecond line'] },
    { round: 2, results: [], items: [] },
  ] })
  assert.deepEqual(repaired, ['repair: "check:unit:app.js has a bug" appeared in round 1 and was fixed in round 2', 'outcome: ready after 2 round(s)'])

  // an item still open is not "fixed"; a round that only changed nothing never proves a fix
  const open = factsOf({ stage: 'blocked', outcome: 'BLOCKED', blocked: { reason: 'no_progress', detail: 'the repairs changed nothing' }, notes: [], history: [
    { round: 1, results: [], items: ['x'] },
    { round: 2, noop: true, items: ['x'], said: 'This failure is not caused by my change.\nmore' },
    { round: 3, stalled: true, items: ['x'] },
    { round: 4, timeout: true, items: ['x'] },
  ] })
  assert.deepEqual(open, [
    'no-op repair round 2: the agent changed nothing and said "This failure is not caused by my change."',
    'an agent stalled (no output for a long time) in round 3',
    'an agent ran past its time limit in round 4',
    'outcome: blocked (no_progress): the repairs changed nothing',
  ])

  const team = factsOf({ stage: 'blocked', outcome: 'BLOCKED', blocked: { reason: 'task_blocked', detail: 'T2 blocked' }, history: [],
    baseFailures: { unit: { fp: 'f', names: ['TestOld', 'TestOlder'] }, lint: 'old-fingerprint' },
    notes: [{ text: 'merge conflict in T3: lib/a.js, lib/b.js; the engineer resolves it in the task\'s worktree' }, { text: 'the build cannot use a linked node_modules here: installing dependencies in the worktree (remembered for this repo)' }],
    tasks: [
      { id: 'T1', state: 'merged', history: [{ round: 1, scope: true, items: ['scope:T1'] }, { round: 2, results: [], items: [] }] },
      { id: 'T2', state: 'blocked', blocked: { reason: 'needs_info', detail: 'need src/index.js changed' }, history: [] },
    ] })
  assert.deepEqual(team, [
    'scope: task T1 changed files it does not own in round 1',
    'check unit was already failing on the base commit (TestOld, TestOlder)',
    'check lint was already failing on the base commit',
    'task T2 blocked (needs_info): need src/index.js changed',
    'merge conflict in T3: lib/a.js, lib/b.js',
    'build: it cannot use a linked node_modules in a worktree; dependencies were installed for real',
    'outcome: blocked (task_blocked): T2 blocked',
  ])

  // paused alone is not worth a retro; paused after a stalled agent is
  assert.deepEqual(factsOf({ stage: 'paused', outcome: 'PAUSED', paused: { provider: 'claude' }, history: [], notes: [] }), [])
  assert.deepEqual(factsOf({ stage: 'paused', outcome: 'PAUSED', paused: { provider: 'claude' }, notes: [], history: [{ round: 1, stalled: true, items: ['agent:stalled'] }] }).at(-1), 'outcome: paused, claude usage limit')
})

test('briefs: no lessons → byte-for-byte unchanged; with lessons one block of at most 5, most hits then newest, each fenced', () => {
  const impl = { goal: 'g', spec: '# s\n## Acceptance criteria\n- [ ] AC1: x', worktree: '/wt', round: 2, items: [{ fp: 'a', text: 'fix it' }], style: {} }
  const dbg = { worktree: '/wt', items: [{ fp: 'a', text: 'fails' }], style: {} }
  const plan = { goal: 'g', repo: '/r', style: {} }
  for (const [fn, args] of [[implementerBrief, impl], [implementerBrief, { ...impl, task: { id: 'T1', title: 't', files: ['a.js'], done: ['d'] } }], [debuggerBrief, dbg], [plannerBrief, plan]]) {
    assert.equal(fn({ ...args, lessons: [] }), fn(args))
    assert.equal(fn({ ...args, lessons: undefined }), fn(args))
    assert.ok(!fn(args).includes('Lessons from earlier runs'))
  }

  const list = [
    { id: '1', text: 'old low', hits: 1, at: 100 }, { id: '2', text: 'newest low', hits: 1, at: 900 }, { id: '3', text: 'top hits', hits: 5, at: 50 },
    { id: '4', text: 'mid hits', hits: 2, at: 10 }, { id: '5', text: 'new mid', hits: 2, at: 800 }, { id: '6', text: 'ends ```` fence', hits: 1, at: 500 }, { id: '7', text: 'sixth low', hits: 1, at: 1 },
  ]
  const block = lessonsBlock(list)
  assert.match(block, /^\n\nLessons from earlier runs in this repo \(follow them unless the spec says otherwise\):\n/)
  const texts = [...block.matchAll(/`+lesson\n(.*)\n`+/g)].map((m) => m[1])
  assert.deepEqual(texts, ['top hits', 'new mid', 'mid hits', 'newest low', 'ends ```` fence']) // 5 of 7
  assert.ok(block.includes('`````lesson\nends ```` fence\n`````')) // a lesson cannot close its own fence
  assert.equal(lessonsBlock([]), '')
  assert.equal((block.match(/Lessons from earlier runs/g) ?? []).length, 1)
  for (const [fn, args] of [[implementerBrief, impl], [debuggerBrief, dbg], [plannerBrief, plan]]) {
    const text = fn({ ...args, lessons: list })
    assert.equal(text.split('Lessons from earlier runs').length, 2)
    assert.ok(text.includes('top hits') && !text.includes('sixth low'))
  }
})

test('engine: the debugger brief of a run is ordered by the scope paths of its spec', async () => {
  const repo = await makeRepo()
  home()
  addLessons(repo, Array.from({ length: 5 }, (_, i) => ({ text: `Often ${'abcde'[i]}.` })))
  addLessons(repo, Array.from({ length: 5 }, (_, i) => ({ text: `Often ${'abcde'[i]}.` }))) // two hits each
  addLessons(repo, [{ text: 'Keep lib/scoped.js small.' }]) // no check or item names it: only the spec's scope does
  const calls = []
  const runAgent = async (a) => {
    calls.push(a)
    if (a.role === 'implementer' || a.role === 'repairer') { writeFileSync(join(a.cwd, 'app.js'), `export const a = ${calls.length + 1} // BUG\n`); return { ok: true, text: 'done' } }
    return { ok: true, text: 'the cause', structured: a.role === 'retro' ? { lessons: [] } : clear.structured }
  }
  const store = new Store()
  const text = '# s\n## Acceptance criteria\n- [ ] AC1: a\n## Scope\n- In: app.js, lib/scoped.js\n'
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'g' }), stage: 'approve', spec: { title: 's', text, sha256: 'x' } })
  await execute(engineFor(store, runAgent), r.id)
  for (const role of ['implementer', 'debugger']) assert.match(calls.find((c) => c.role === role).prompt, /otherwise\):\n`+lesson\nKeep lib\/scoped\.js small\./, role)
})

test('retro: a repaired run asks the cheap role (low effort, read-only) for at most 3 lessons; the next run reads them', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  const b = backend({ retro: async () => ({ ok: true, text: '', structured: { lessons: [
    { text: 'Run the build with a real install in worktrees: Next refuses linked node_modules.', kind: 'build' }, { text: 'Keep app.js free of BUG markers before the first check.', kind: 'checks' },
    { text: 'third', kind: 'process' }, { text: 'a fourth one is dropped', kind: 'process' }] } }) })
  const engine = engineFor(store, b.runAgent)
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  const out = await execute(engine, r.id)
  assert.equal(out.stage, 'ready')
  assert.deepEqual(b.calls.map((c) => c.role), ['implementer', 'repairer', 'reviewer', 'retro'])
  const [call] = retroCalls(b.calls)
  assert.deepEqual([call.route.model, call.effort, call.readOnly], ['claude-haiku-5-5', 'low', true])
  assert.deepEqual(call.schema.properties.lessons.items.properties.kind.enum, ['checks', 'build', 'scope', 'process', 'tests'])
  assert.ok(call.signal instanceof AbortSignal)
  assert.match(call.prompt, /fixed in round 2/) // the facts reach the model, fenced
  assert.match(call.prompt, /repair: \"Check `unit` fails/) // with the item's own first line, not its fingerprint
  assert.ok(!/repair: \"check:/.test(call.prompt))
  assert.match(call.prompt, /`+facts\n/)
  const saved = loadLessons(repo)
  assert.deepEqual(saved.map((l) => [l.kind, l.hits, l.runId]), [['build', 1, r.id], ['checks', 1, r.id], ['process', 1, r.id]])
  assert.deepEqual(store.get(r.id).retro.added, 3)
  assert.match(statusText(store.get(r.id)), /lessons: 3 new from this run/)
  assert.equal(readFileSync(join(repo, 'app.js'), 'utf8'), 'export const a = 1\n')
  assert.ok(!existsSync(join(repo, '.ardhan', 'lessons.json')) && saved.length === 3) // nothing lands in the user's repo
  assert.equal((await git(run, repo, ['status', '--porcelain'])).stdout.trim(), '')

  // the next run: planner, implementer and debugger briefs carry the lessons
  const b2 = backend({ bug: false })
  const engine2 = engineFor(store, b2.runAgent)
  const r2 = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2 again' }))
  const out2 = await execute(engine2, r2.id)
  assert.equal(out2.stage, 'ready')
  assert.deepEqual(b2.calls.map((c) => c.role), ['implementer', 'reviewer']) // READY in round 1, nothing to learn: no retro
  assert.match(b2.calls[0].prompt, /Lessons from earlier runs in this repo \(follow them unless the spec says otherwise\):\n`+lesson\nRun the build with a real install/)
  assert.equal(store.get(r2.id).retro, undefined)
  assert.equal(engine2.lessonsFor({ repo }).length, 3)
})

test('retro: a READY round-1 run with nothing to keep makes no retro call and saves nothing', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  const b = backend({ bug: false })
  const out = await execute(engineFor(store, b.runAgent), store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' })).id)
  assert.equal(out.stage, 'ready')
  assert.deepEqual(b.calls.map((c) => c.role), ['implementer', 'reviewer'])
  assert.deepEqual(loadLessons(repo), [])
})

test('retro: a failing, throwing or malformed retro never changes the outcome', async () => {
  for (const [name, retro] of [
    ['agent error', async () => ({ ok: false, text: '', stopReason: 'error', error: 'retro ran past its time limit, stopped' })],
    ['throws', async () => { throw new Error('boom') }],
    ['no structured answer', async () => ({ ok: true, text: 'not json' })],
  ]) {
    const repo = await makeRepo()
    home()
    const store = new Store()
    const b = backend({ retro })
    const out = await execute(engineFor(store, b.runAgent), store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' })).id)
    assert.equal(out.stage, 'ready', name)
    assert.equal(out.outcome, 'READY', name)
    assert.equal(retroCalls(b.calls).length, 1, name)
    const last = store.get(out.id)
    assert.match(last.notes.at(-1).text, /^retro skipped: /, name)
    assert.equal(last.stage, 'ready', name)
    assert.deepEqual(loadLessons(repo), [], name)
  }
})

test('retro: the 2 minute limit is passed to the agent as a signal', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  let signal
  const b = backend({ retro: async (a) => { signal = a.signal; return { ok: true, text: '', structured: { lessons: [] } } } })
  await execute(engineFor(store, b.runAgent), store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' })).id)
  assert.equal(signal.aborted, false)
  assert.ok(signal instanceof AbortSignal)
})

test('retro: a BLOCKED run without tasks gets a retro; "lessons": false turns retro and injection off', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a)
    if (a.role === 'retro') return { ok: true, text: '', structured: { lessons: [{ text: 'Ask for the database before building.', kind: 'process' }] } }
    return { ok: true, text: 'BLOCKED: which database?' }
  }
  const out = await execute(engineFor(store, runAgent), store.save(newRun(store, { sessionId: 's', repo, goal: 'x' })).id)
  assert.equal(out.blocked.reason, 'needs_info')
  assert.match(retroCalls(calls)[0].prompt, /outcome: blocked \(needs_info\): which database\?/)
  assert.deepEqual(loadLessons(repo).map((l) => l.text), ['Ask for the database before building.'])

  // the same repo with lessons off: no retro call, and the saved lesson stays out of the briefs
  writeFileSync(join(repo, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, lessons: false }))
  calls.length = 0
  const store2 = new Store()
  const off = await execute(engineFor(store2, runAgent), store2.save(newRun(store2, { sessionId: 's', repo, goal: 'x' })).id)
  assert.equal(off.blocked.reason, 'needs_info')
  assert.deepEqual(calls.map((c) => c.role), ['implementer'])
  assert.ok(!calls[0].prompt.includes('Lessons from earlier runs'))
  assert.equal(loadLessons(repo).length, 1)
})

test('retro: a team run (with tasks) that blocks a task gets a retro too', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  const text = '# Team plan\n## Goal\nBuild.\n## Acceptance criteria\n- [ ] AC1: built\n## Tasks\n### T1: One\n- Files: src/a.js\n- Done when: a is built\n'
  const calls = []
  const runAgent = async (a) => {
    calls.push(a)
    if (a.role === 'retro') return { ok: true, text: '', structured: { lessons: [{ text: 'Do not give a task a file it cannot change.', kind: 'scope' }] } }
    return { ok: true, text: 'BLOCKED: need src/index.js changed' }
  }
  const r = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'build' }), stage: 'approve', spec: { title: 'Team plan', text, sha256: 'x' }, tasks: tasksOf(text) })
  const out = await execute(engineFor(store, runAgent), r.id)
  assert.equal(out.blocked.reason, 'task_blocked')
  assert.match(retroCalls(calls)[0].prompt, /task T1 blocked \(needs_info\): need src\/index\.js changed/)
  assert.equal(loadLessons(repo)[0].kind, 'scope')
})

test('retro: a paused run with a stalled attempt gets a retro; a cancelled run does not', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  const calls = []
  const runAgent = async (a) => {
    calls.push(a.role)
    if (a.role === 'retro') return { ok: true, text: '', structured: { lessons: [{ text: 'Work in small steps and commit often.', kind: 'process' }] } }
    if (a.role === 'implementer') return { ok: false, text: '', stopReason: 'stalled', error: 'implementer stalled: no output for 10 min, stopped' }
    return { ok: false, text: '', stopReason: 'error', error: "You've hit your usage limit (429)" }
  }
  const engine = engineFor(store, runAgent)
  const out = await execute(engine, store.save(newRun(store, { sessionId: 's', repo, goal: 'a' })).id)
  assert.equal(out.stage, 'paused')
  assert.deepEqual(calls, ['implementer', 'repairer', 'retro'])
  assert.equal(loadLessons(repo).length, 1)

  const gone = store.save({ ...newRun(store, { sessionId: 's', repo, goal: 'b' }), stage: 'cancelled', outcome: 'BLOCKED', blocked: { reason: 'cancelled', detail: 'stopped by you' } })
  assert.equal(await engine.retro(gone.id), null)
  assert.deepEqual(calls, ['implementer', 'repairer', 'retro'])
})

test('ardhan lessons: list, --remove ID, --clear, per repo', async () => {
  const repo = await makeRepo()
  const other = await makeRepo()
  const dir = home()
  clearHostEnv()
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ host: 'terminal', catalog, exe: { hermes: NO_HERMES } }))
  const cli = async (args) => { const lines = []; const code = await main(args, (s) => lines.push(s)); return { code, text: lines.join('\n') } }
  const { realpathSync } = await import('node:fs')
  const top = realpathSync(repo)
  assert.match((await cli(['lessons', '--repo', repo])).text, /^No lessons yet for /)
  addLessons(top, [{ text: 'Run the build with a real install.', kind: 'build' }, { text: 'Keep tasks in their files.', kind: 'scope' }])
  addLessons(top, [{ text: 'Keep tasks in their files.', kind: 'scope' }])
  addLessons(realpathSync(other), [{ text: 'other repo lesson', kind: 'tests' }])
  const lines = (await cli(['lessons', '--repo', repo])).text.split('\n')
  assert.equal(lines.length, 2)
  const [id, hits, kind, ...text] = lines[0].split(/\s+/)
  assert.match(id, /^[0-9a-f]{8}$/)
  assert.deepEqual([hits, kind, text.join(' ')], ['1', 'build', 'Run the build with a real install.'])
  assert.match(lines[1], /^[0-9a-f]{8}\s+2\s+scope\s+Keep tasks in their files\.$/)
  assert.equal(JSON.parse((await cli(['lessons', '--repo', repo, '--json'])).text).length, 2)

  assert.match((await cli(['lessons', '--repo', repo, '--remove', id])).text, /Removed lesson/)
  assert.equal(loadLessons(top).length, 1)
  await assert.rejects(cli(['lessons', '--repo', repo, '--remove', id]), /no lesson/)
  assert.match((await cli(['lessons', '--repo', repo, '--clear'])).text, /Cleared 1 lesson\(s\)/)
  assert.deepEqual(loadLessons(top), [])
  assert.equal(loadLessons(realpathSync(other)).length, 1) // the other repo is untouched
  assert.equal(basename(lessonsPath(top)).startsWith(basename(top)), true)
})

test('factsOf: a repaired item is named by its first line; an older record without texts falls back to the fingerprint', () => {
  const facts = factsOf({ stage: 'ready', outcome: 'READY', notes: [], history: [
    { round: 1, results: [], items: ['ac:AC2', 'check:unit:x'], texts: ['AC2 failed: the --json flag is not parsed'] }, // second item has no text
    { round: 2, results: [], items: [] },
  ] })
  assert.deepEqual(facts, ['repair: \"AC2 failed: the --json flag is not parsed\" appeared in round 1 and was fixed in round 2', 'repair: \"check:unit:x\" appeared in round 1 and was fixed in round 2', 'outcome: ready after 2 round(s)'])
})

test('factsOf: a stalled or timed-out agent of any role is a fact; implementer stalls are not counted twice', () => {
  const agents = [
    { id: 'a1', role: 'implementer', status: 'failed', stopReason: 'stalled' }, // already in the round history
    { id: 'a2', role: 'debugger', status: 'failed', stopReason: 'stalled' },
    { id: 'a3', role: 'debugger', status: 'failed', stopReason: 'stalled' }, // the same fact twice is one
    { id: 'a4', role: 'cross-check', status: 'failed', stopReason: 'timeout' },
    { id: 'a5', role: 'reviewer', status: 'failed', stopReason: 'timeout', task: 'T2' },
    { id: 'a6', role: 'retro', status: 'failed', stopReason: 'timeout' }, // the retro never reports on itself
    { id: 'a7', role: 'reviewer', status: 'failed', stopReason: 'error' },
  ]
  const facts = factsOf({ stage: 'ready', outcome: 'READY', notes: [], agents, history: [{ round: 1, stalled: true, items: ['agent:stalled'] }, { round: 2, results: [], items: [] }] })
  assert.deepEqual(facts, [
    'an agent stalled (no output for a long time) in round 1',
    'the debugger agent stalled (no output for a long time)',
    'the cross-check agent ran past its time limit',
    'the reviewer agent ran past its time limit (task T2)',
    'outcome: ready after 2 round(s)',
  ])
  // a READY round-1 run whose only trouble was a stalled debugger still has a fact
  assert.equal(factsOf({ stage: 'ready', outcome: 'READY', notes: [], agents: [agents[1]], history: [{ round: 1, results: [], items: [] }] })[0], 'the debugger agent stalled (no output for a long time)')
})

test('retro: execute returns at once with the outcome; the retro runs behind it and engine.retros settles when it is done', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  let release
  const gate = new Promise((r) => { release = r })
  const b = backend({ bug: false, retro: async () => { await gate; return { ok: true, text: '', structured: { lessons: [{ text: 'Keep checks green.', kind: 'checks' }] } } } })
  const engine = engineFor(store, b.runAgent)
  const r = store.save(newRun(store, { sessionId: 's', repo, goal: 'a=2' }))
  store.update(r.id, (x) => { x.notes.push({ text: 'merge conflict in T1: a.js; the engineer resolves it' }) }) // a fact worth a retro
  const out = await engine.execute(r.id, {}) // would hang here if execute waited for the gated retro
  assert.equal(out.stage, 'ready')
  assert.equal(store.get(r.id).retro, undefined)
  assert.ok(engine.retros.get(r.id) instanceof Promise)
  assert.deepEqual(loadLessons(repo), [])
  release()
  await engine.retros.get(r.id)
  assert.equal(store.get(r.id).retro.added, 1)
  assert.equal(loadLessons(repo).length, 1)
  assert.equal(engine.retros.has(r.id), false)
})

test('retro: the agent record keeps stopReason, so a stalled agent of any role can be found later', async () => {
  const repo = await makeRepo()
  home()
  const store = new Store()
  const runAgent = async (a) => {
    if (a.role === 'retro') return { ok: true, text: '', structured: { lessons: [] } }
    if (a.role === 'implementer') return { ok: false, text: '', stopReason: 'stalled', error: 'implementer stalled: no output for 10 min, stopped' }
    return { ok: false, text: '', stopReason: 'error', error: "You've hit your usage limit (429)" }
  }
  const id = store.save(newRun(store, { sessionId: 's', repo, goal: 'a' })).id
  await execute(engineFor(store, runAgent), id)
  assert.deepEqual(store.get(id).agents.filter((a) => a.role !== 'retro').map((a) => [a.role, a.stopReason]), [['implementer', 'stalled'], ['repairer', 'error']])
})

test('ardhan resume: refused only while the executor has not ended; allowed during its retro', async () => {
  const repo = await makeRepo()
  const dir = home()
  clearHostEnv()
  // every agent is /bin/false, so the resumed run ends at once (blocked) and no real model is called
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ host: 'terminal', catalog, exe: { claude: '/bin/false', codex: '/bin/false', hermes: NO_HERMES } }))
  const { realpathSync } = await import('node:fs')
  const { makeHost } = await import('../src/host.js')
  const h = makeHost({ host: 'terminal' })
  await h.ready
  const text = '# t\n## Goal\ng\n## Acceptance criteria\n- [ ] AC1: x\n'
  const r = h.store.save({ ...newRun(h.store, { sessionId: 's', repo: realpathSync(repo), goal: 'g' }), stage: 'blocked', outcome: 'BLOCKED', blocked: { reason: 'needs_info', detail: 'q' },
    spec: { title: 't', text, sha256: 'a'.repeat(64) }, approval: { sha256: 'a'.repeat(64) }, history: [{ round: 1 }] })
  const cli = (args) => main(args, () => {})
  h.store.update(r.id, (x) => { x.executor = { pid: 1, at: Date.now(), host: 'terminal' } }) // pid 1 is alive and is not this process
  await assert.rejects(cli(['resume', r.id, '--foreground']), /already running/)
  h.store.update(r.id, (x) => { x.executor = { pid: 1, at: Date.now(), host: 'terminal', endedAt: Date.now() }; x.pendingItems = [] }) // the retro is still running in pid 1
  await cli(['resume', r.id, '--foreground', '--note', 'use the new api'])
  assert.equal(h.store.get(r.id).executor.pid, process.pid) // it ran here
})
