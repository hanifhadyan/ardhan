import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runSkills, MAX_CORE, CORE_MAX_CHARS, MAX_STACK, STACK_MAX_CHARS, MAX_DESIGN, DESIGN_MAX_CHARS, MAX_REVIEW, REVIEW_MAX_CHARS, BRIEF_MAX_CHARS, isUiPath } from '../src/run-skills.js'
import { scopePaths } from '../src/ticket.js'
import { fence, plannerBrief } from '../src/briefs.js'
import { mrReviewPrompt } from '../src/review.js'
import { Engine } from '../src/engine.js'

const STACK = ['go', 'vue', 'python', 'react', 'react-native', 'sql-migrations', 'api', 'deploy', 'e2e', 'laravel', 'dotnet']
const DESIGN = ['craft-floor', 'expo-native-ui', 'shadcn', 'match-existing-ui'] // the names `skills.design` may pick
const UI = 'ui-principles' // loaded after the picked design skill, never picked
const REVIEW_TIER = ['ui', 'ux', 'tester']
const NAMES = ['acceptance-criteria', 'search-first', 'tdd', 'minimal-implementation', 'surgical-patch', 'safe-refactor', 'debugging', 'review-lenses', 'security-review', 'resolve-conflicts']

/** A skills/run folder of stub files (`Sources: stub <name>`), minus the `skip` names. */
function stubDir(skip = []) {
  const dir = mkdtempSync(join(tmpdir(), 'run-skills-'))
  mkdirSync(join(dir, 'core'))
  mkdirSync(join(dir, 'stack'))
  mkdirSync(join(dir, 'design'))
  mkdirSync(join(dir, 'review'))
  for (const n of REVIEW_TIER) if (!skip.includes(`review/${n}`)) writeFileSync(join(dir, 'review', `${n}.md`), `Sources: stub ${n}\nbody of ${n}\n`)
  for (const n of NAMES) if (!skip.includes(n)) writeFileSync(join(dir, 'core', `${n}.md`), `Sources: stub ${n}\nbody of ${n}\n`)
  for (const n of STACK) if (!skip.includes(`stack/${n}`)) writeFileSync(join(dir, 'stack', `${n}.md`), `Sources: stub ${n}\nbody of ${n}\n`)
  for (const n of [...DESIGN, UI]) if (!skip.includes(`design/${n}`)) writeFileSync(join(dir, 'design', `${n}.md`), `Sources: stub ${n}\nbody of ${n}\n`)
  return dir
}
const names = (list) => list.map((s) => s.name)

const MAP = [
  ['planner', {}, ['acceptance-criteria', 'search-first']],
  ['implementer', { goal: 'Add an export button' }, ['tdd', 'minimal-implementation', 'review-lenses']],
  ['implementer', { goal: 'Refactor the store module' }, ['minimal-implementation', 'safe-refactor', 'review-lenses']],
  ['repairer', { goal: 'Refactor the store module' }, ['surgical-patch', 'tdd', 'review-lenses']],
  ['repairer', {}, ['surgical-patch', 'tdd', 'review-lenses']],
  ['debugger', {}, ['debugging']],
  ['resolver', {}, ['resolve-conflicts']],
  ['reviewer', {}, ['review-lenses']],
  ['cross-check', {}, ['review-lenses']],
  ['mr-reviewer', {}, ['review-lenses']],
  ['security-reviewer', {}, ['security-review']], // a specialist: security-review whatever `risky` says, never twice
  ['refactor', { goal: 'Refactor the store module' }, []], // not a role: only an implementer's goal selects the pair
  ['conflict-resolver', {}, []],
  ['retro', {}, []],
  ['constructor', {}, []],
  ['__proto__', {}, []],
]
const REVIEWING = new Set(['reviewer', 'cross-check', 'mr-reviewer'])

test('runSkills: every role row of the core map, risky on and off; security-review only on risky reviews', () => {
  const dir = stubDir()
  for (const [role, opts, want] of MAP) for (const risky of [false, true]) {
    const got = runSkills(role, { ...opts, risky, dir })
    const expected = [...want, ...(risky && REVIEWING.has(role) ? ['security-review'] : [])].map((n) => `core/${n}`)
    assert.deepEqual(names(got), expected, `${role} risky=${risky} ${opts.goal ?? ''}`)
    for (const s of got) assert.equal(s.text, `Sources: stub ${s.name.slice(5)}\nbody of ${s.name.slice(5)}`) // read from the file, trimmed
  }
  rmSync(dir, { recursive: true })
})

test('runSkills: the resolver gets only core/resolve-conflicts, whatever the paths, images, risk, goal or skills override', () => {
  const dir = stubDir()
  const opts = { paths: ['src/App.tsx', 'src/a.vue', 'routes/x.js'], images: true, risky: true, goal: 'refactor the landing page', config: { skills: { add: ['stack/go'], design: 'design/shadcn' } }, dir }
  assert.deepEqual(names(runSkills('resolver', opts)), ['core/resolve-conflicts'])
  assert.deepEqual(names(runSkills('resolver', { dir })), ['core/resolve-conflicts'])
  rmSync(dir, { recursive: true })
})

test('runSkills: the refactor pair needs an implementer and the word refactor in the goal (round 1)', () => {
  const dir = stubDir()
  assert.deepEqual(names(runSkills('implementer', { goal: 'refactoring the engine', dir })), ['core/minimal-implementation', 'core/safe-refactor', 'core/review-lenses'])
  assert.deepEqual(names(runSkills('implementer', { goal: 'Prefactor nothing', dir })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses'])
  assert.deepEqual(names(runSkills('implementer', { dir })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses'])
  assert.deepEqual(names(runSkills('planner', { goal: 'refactor it', dir })), ['core/acceptance-criteria', 'core/search-first'])
  rmSync(dir, { recursive: true })
})

test('runSkills: no role returns more than MAX_CORE core skills without risk (reviewers: MAX_CORE with security-review)', () => {
  const dir = stubDir()
  for (const [role, opts] of MAP) for (const risky of [false, true]) assert.ok(runSkills(role, { ...opts, risky, dir }).length <= MAX_CORE, role)
  assert.equal(MAX_CORE, 3)
  assert.equal(CORE_MAX_CHARS, 4000)
  rmSync(dir, { recursive: true })
})

test('runSkills: a missing file is dropped, the other skill is still returned; a missing folder gives []; an unknown role gives []', () => {
  const dir = stubDir(['tdd'])
  assert.deepEqual(names(runSkills('implementer', { dir })), ['core/minimal-implementation', 'core/review-lenses'])
  assert.deepEqual(names(runSkills('repairer', { dir })), ['core/surgical-patch', 'core/review-lenses'])
  const noLenses = stubDir(['review-lenses'])
  assert.deepEqual(names(runSkills('reviewer', { risky: true, dir: noLenses })), ['core/security-review'])
  rmSync(noLenses, { recursive: true })
  assert.deepEqual(runSkills('planner', { dir: join(dir, 'nowhere') }), [])
  assert.deepEqual(runSkills('nobody', { risky: true, dir }), [])
  assert.deepEqual(runSkills(undefined, { dir }), [])
  // a folder where the file should be is unreadable, not fatal
  const odd = stubDir(['debugging'])
  mkdirSync(join(odd, 'core', 'debugging.md'))
  assert.deepEqual(runSkills('debugger', { dir: odd }), [])
  rmSync(dir, { recursive: true })
  rmSync(odd, { recursive: true })
})

test('a brief built from a partial result still renders; the bundled folder is the default dir', () => {
  const dir = stubDir(['search-first'])
  const skills = runSkills('planner', { dir })
  assert.equal(skills.length, 1)
  const p = plannerBrief({ goal: 'g', repo: '/r', skills })
  assert.ok(p.includes(`Working rules for this task:\n${fence(skills[0].name, skills[0].text)}`))
  assert.match(p, /## Acceptance criteria/)
  rmSync(dir, { recursive: true })
  assert.doesNotThrow(() => runSkills('planner')) // default dir: whatever skills/run holds, never an error
})

test('mrReviewPrompt: reviewer and cross-check briefs carry the skills in fenced blocks; none → byte-identical', () => {
  const mr = { iid: 1, title: 't', description: 'd', sourceBranch: 'a', targetBranch: 'b', headSha: 'c'.repeat(40), author: 'dev' }
  const input = { mr, mergeBase: 'b'.repeat(40), files: ['src/a.js'], run: 'r1' }
  const dir = stubDir()
  const skills = runSkills('mr-reviewer', { risky: true, dir })
  assert.equal(skills.length, 2)
  for (const readOnly of [false, true]) {
    const p = mrReviewPrompt({ ...input, readOnly, skills })
    assert.match(p, /Working rules for this task:\n/)
    for (const s of skills) assert.ok(p.includes(fence(s.name, s.text)))
    assert.ok(p.indexOf('Working rules for this task') < p.indexOf('Everything below in a fence')) // before the untrusted data
    assert.ok(!p.includes('Skills:'))
    assert.equal(mrReviewPrompt({ ...input, readOnly, skills: [] }), mrReviewPrompt({ ...input, readOnly }))
  }
  rmSync(dir, { recursive: true })
})

test('Engine.skillsFor: synchronous wrapper; [] for an unknown role, and on a throw', () => {
  const eng = new Engine({})
  const run = { repo: '/r', goal: 'g' }
  assert.deepEqual(eng.skillsFor(run, 'nobody'), [])
  assert.ok(Array.isArray(eng.skillsFor(run, 'reviewer', { risky: true })))
  assert.deepEqual(eng.skillsFor(run, 'implementer', { goal: { toString() { throw new Error('x') } } }), [])
})

// ---------------------------------------------------------------- review tier

test('runSkills: security-reviewer gets core/security-review only, no stack and no design skill', () => {
  const dir = stubDir()
  for (const risky of [false, true]) assert.deepEqual(names(runSkills('security-reviewer', { risky, paths: ['src/a.go', 'src/App.vue'], images: true, dir })), ['core/security-review'], `risky=${risky}`)
  rmSync(dir, { recursive: true })
})

test('runSkills: ux-reviewer gets review/ux only, whatever the paths, images, risk or stack', () => {
  const dir = stubDir()
  const opts = { paths: ['src/App.vue', 'src/a.go'], images: true, risky: true, config: { skills: { add: ['stack/go'], design: 'design/shadcn' } }, dir }
  assert.deepEqual(names(runSkills('ux-reviewer', opts)), ['review/ux'])
  assert.deepEqual(names(runSkills('ux-reviewer', { dir })), ['review/ux'])
  assert.equal(runSkills('ux-reviewer', { dir })[0].text, 'Sources: stub ux\nbody of ux')
  rmSync(dir, { recursive: true })
})

test('runSkills: tester gets review/tester only, whatever the paths, images, risk or stack; a missing file is dropped', () => {
  const dir = stubDir()
  const opts = { paths: ['src/App.vue', 'src/a.go'], images: true, risky: true, config: { skills: { add: ['stack/go'], design: 'design/shadcn' } }, dir }
  assert.deepEqual(names(runSkills('tester', opts)), ['review/tester'])
  assert.deepEqual(names(runSkills('tester', { dir })), ['review/tester'])
  assert.equal(runSkills('tester', { dir })[0].text, 'Sources: stub tester\nbody of tester')
  assert.deepEqual(runSkills('tester', { dir: stubDir(['review/tester']) }), [])
  rmSync(dir, { recursive: true })
})

test('runSkills: ui-reviewer gets review/ui plus the one design skill design() picks for the paths; none without a UI signal', () => {
  const dir = stubDir()
  const ui = (opts) => names(runSkills('ui-reviewer', { dir, ...opts }))
  assert.deepEqual(ui({ paths: ['src/a.vue'] }), ['review/ui', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(ui({ paths: ['src/components/Card.ts'] }), ['review/ui', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(ui({ paths: ['src/**/*.{ts,tsx}'] }), ['review/ui', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(ui({ images: true }), ['review/ui', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(ui({ paths: ['src/a.vue'], goal: 'redesign the page' }), ['review/ui', 'design/craft-floor', 'design/ui-principles']) // the same rows as the implementer
  assert.deepEqual(ui({ paths: ['src/a.vue'], risky: true, config: { skills: { design: 'design/shadcn', add: ['stack/go'] } } }), ['review/ui', 'design/shadcn', 'design/ui-principles']) // no stack skills, risk adds nothing
  assert.deepEqual(ui({ paths: ['app/Models/User.php'] }), ['review/ui']) // a backend file under app/ is not UI
  assert.deepEqual(ui({ paths: ['src/a.go'] }), ['review/ui'])
  assert.deepEqual(ui({}), ['review/ui'])
  const repo = repoWith({ 'package.json': deps({ expo: '1' }) })
  assert.deepEqual(ui({ paths: ['src/a.tsx'], repo }), ['review/ui', 'design/expo-native-ui', 'design/ui-principles'])
  assert.deepEqual(ui({ paths: ['src/a.tsx'], repo: repoWith({ 'components.json': '{}' }) }), ['review/ui', 'design/shadcn', 'design/ui-principles'])
  assert.equal(runSkills('ui-reviewer', { dir, paths: ['src/a.vue'] })[0].text, 'Sources: stub ui\nbody of ui')
})

test('runSkills: the implementer and the repairer pick the same design skill as before (isUiPath shared)', () => {
  const dir = stubDir()
  for (const role of ['implementer', 'repairer']) {
    assert.deepEqual(names(runSkills(role, { dir, paths: ['src/a.vue'] })).filter((n) => n.startsWith('design/')), ['design/match-existing-ui', 'design/ui-principles'], role)
    assert.deepEqual(names(runSkills(role, { dir, paths: ['src/a.go'] })).filter((n) => n.startsWith('design/')), [], role)
  }
  rmSync(dir, { recursive: true })
})

test('runSkills: a missing review file is dropped, the design skill stays; a missing design file leaves review/ui', () => {
  const noUi = stubDir(['review/ui'])
  assert.deepEqual(names(runSkills('ui-reviewer', { dir: noUi, paths: ['a.vue'] })), ['design/match-existing-ui', 'design/ui-principles'])
  const noDesign = stubDir(['design/match-existing-ui'])
  assert.deepEqual(names(runSkills('ui-reviewer', { dir: noDesign, paths: ['a.vue'] })), ['review/ui', 'design/ui-principles'])
  assert.deepEqual(runSkills('ux-reviewer', { dir: join(noUi, 'nowhere') }), [])
  rmSync(noUi, { recursive: true })
  rmSync(noDesign, { recursive: true })
})

test('review tier caps: MAX_REVIEW and REVIEW_MAX_CHARS; no specialist brief carries more than one review skill', () => {
  assert.deepEqual([MAX_REVIEW, REVIEW_MAX_CHARS], [1, 8000])
  const dir = stubDir()
  for (const role of ['ui-reviewer', 'ux-reviewer', 'security-reviewer', 'reviewer', 'cross-check', 'mr-reviewer']) {
    assert.ok(runSkills(role, { dir, risky: true, paths: ['src/a.vue'] }).filter((s) => s.name.startsWith('review/')).length <= MAX_REVIEW, role)
  }
  rmSync(dir, { recursive: true })
})

test('isUiPath: UI files and components/pages/screens/app dirs that are not backend files; braces expand; non-strings are not UI', () => {
  for (const p of ['a.vue', 'src/a.tsx', 'x/b.jsx', 'styles/a.css', 'a.scss', 'src/components/Card.ts', 'pages/index.js', 'src/screens/Home.ts', 'app/page.ts', 'apps/web/app/layout.js', 'components/', 'src/**/*.{ts,tsx}', 'src/{a,b}.vue']) assert.equal(isUiPath(p), true, p)
  for (const p of ['src/a.js', 'src/a.go', 'app/Models/User.php', 'app/main.py', 'app/db/x.sql', 'src/components/Api.cs', 'src/application/a.ts', 'src/myapp/a.ts', 'src/a.vuex', 'src/*.{ts,js}', '', 'README.md']) assert.equal(isUiPath(p), false, p)
  for (const p of [undefined, null, 7, {}, ['a.vue']]) assert.equal(isUiPath(p), false, String(p))
})

// ---------------------------------------------------------------- stack tier

const tmps = []
after(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }) })
/** A temp repo of `files` (path → text, or an object written as JSON). */
function repoWith(files = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'run-skills-repo-'))
  tmps.push(repo)
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true })
    writeFileSync(join(repo, p), typeof body === 'string' ? body : JSON.stringify(body))
  }
  return repo
}
const stubs = stubDir()
tmps.push(stubs)
const deps = (d) => ({ dependencies: d })
/** The stack skill names (without `stack/`) of an implementer brief. */
const stackOf = (opts, role = 'implementer') => names(runSkills(role, { dir: stubs, ...opts })).filter((n) => n.startsWith('stack/')).map((n) => n.slice(6))

test('runSkills: the core skills come first, then the stack skills', () => {
  assert.deepEqual(names(runSkills('implementer', { dir: stubs, paths: ['a.go'] })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/go'])
  assert.deepEqual(names(runSkills('implementer', { dir: stubs, goal: 'Refactor it', paths: ['a.go'] })), ['core/minimal-implementation', 'core/safe-refactor', 'core/review-lenses', 'stack/go'])
  assert.deepEqual(names(runSkills('reviewer', { dir: stubs, risky: true, paths: ['a.go'] })), ['core/review-lenses', 'core/security-review', 'stack/go'])
  assert.deepEqual(runSkills('implementer', { dir: stubs, paths: ['a.go'] }).at(-1).text, 'Sources: stub go\nbody of go')
  assert.deepEqual([MAX_STACK, STACK_MAX_CHARS, BRIEF_MAX_CHARS], [2, 8000, 28000])
})

// one test per signal row of the table: every path form that row names, and one that it must not match
const SIGNALS = [
  ['go', ['cmd/main.go', 'internal/**/*.go', '*.go'], ['main.gox', 'go.mod']],
  ['vue', ['src/App.vue', 'src/views/*.vue'], ['src/App.vuex']],
  ['python', ['app/main.py', 'tests/*.py'], ['app/main.pyc']],
  ['react', ['src/a.tsx', 'src/b.jsx', 'src/**/*.tsx'], ['src/a.ts', 'src/a.js']],
  ['sql-migrations', ['db/schema.sql', 'db/migrations/0001_x.ts', 'migrations/', 'drizzle/0000.ts', 'prisma/schema.prisma', 'src/prisma'], ['src/migrations.ts', 'src/primary/a.ts']],
  ['api', ['src/routes/user.ts', 'internal/handlers/user.ts', 'app/controllers/x.rb', 'src/api/x.ts', 'api'], ['src/apis/x.ts', 'src/handler.ts']],
  ['deploy', ['Dockerfile', 'docker/Dockerfile.prod', 'docker-compose.yml', 'compose.yaml', '.github/workflows/ci.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile'], ['src/docker.ts', 'README.md']],
  ['e2e', ['e2e/login.spec.ts', 'apps/web/e2e/flows/login.spec.ts'], ['src/login.spec.ts', 'e2e/helpers.ts', 'e2e/login.spec.js']],
  ['laravel', ['app/Http/User.php', 'routes/web.php'], ['a.phtml']],
  ['dotnet', ['src/Program.cs', 'Api/Startup.cs'], ['a.csproj']],
]
for (const [name, yes, no] of SIGNALS) {
  test(`stack/${name}: scope signal`, () => {
    for (const p of yes) assert.ok(stackOf({ paths: [p] }).includes(name), `${p} → ${name}`)
    for (const p of no) assert.ok(!stackOf({ paths: [p] }).includes(name), `${p} is not ${name}`)
  })
}

test('stack/react-native and stack/react: .tsx and .jsx follow the nearest package.json above the path, up to the repo root', () => {
  const repo = repoWith({ 'package.json': deps({ expo: '1' }), 'a/package.json': deps({ react: '1' }), 'b/c/package.json': deps({ 'react-native': '1' }), 'd/package.json': { devDependencies: { expo: '1' } }, 'e/package.json': { peerDependencies: { 'react-native': '1' } } })
  const of = (p) => stackOf({ paths: [p], repo })
  assert.deepEqual(of('x.tsx'), ['react-native']) // the root package.json
  assert.deepEqual(of('a/src/x.tsx'), ['react']) // the nearest one wins over the root's expo
  assert.deepEqual(of('b/c/src/deep/x.jsx'), ['react-native'])
  assert.deepEqual(of('b/x.tsx'), ['react-native']) // no b/package.json: up to the root
  assert.deepEqual(of('d/x.tsx'), ['react-native']) // devDependencies
  assert.deepEqual(of('e/x.tsx'), ['react-native']) // peerDependencies
  assert.deepEqual(of('src/new/dir/that/is/not/there.tsx'), ['react-native']) // the file need not exist
  assert.deepEqual(stackOf({ paths: ['a/x.tsx'], repo: repoWith() }), ['react']) // no package.json at all
  assert.deepEqual(stackOf({ paths: ['x.tsx'] }), ['react']) // no repo given
})

test('stack/react-native: the package.json search stops at the repo root, and a broken one is no signal', () => {
  const outer = repoWith({ 'package.json': deps({ expo: '1' }), 'repo/src/.keep': '', 'bad/package.json': '{not json', 'bad/src/.keep': '' })
  assert.deepEqual(stackOf({ paths: ['src/a.tsx'], repo: join(outer, 'repo') }), ['react']) // the folder above the repo has expo: not read
  assert.deepEqual(stackOf({ paths: ['src/a.tsx'], repo: join(outer, 'bad') }), ['react']) // unparsable: no match, no throw
})

test('a nearest package.json that cannot be read stops the search: an ancestor with expo does not stand in for it', () => {
  const repo = repoWith({ 'package.json': deps({ expo: '1' }), 'apps/web/package.json': '{not json', 'apps/dir/package.json/.keep': '', 'apps/ok/package.json': deps({ react: '1' }) })
  assert.deepEqual(stackOf({ repo, paths: ['apps/web/src/a.tsx'] }), ['react']) // broken JSON
  assert.deepEqual(stackOf({ repo, paths: ['apps/dir/src/a.tsx'] }), ['react']) // a folder, not a file: unreadable
  assert.deepEqual(stackOf({ repo, paths: ['apps/ok/a.tsx'] }), ['react'])
  assert.deepEqual(stackOf({ repo, paths: ['apps/none/a.tsx'] }), ['react-native']) // absent: the search goes on up to the root
})

test('a checkout whose folder name looks like a path does not hang the search', () => {
  const parent = repoWith()
  const repo = join(parent, 'app.tsx')
  mkdirSync(repo)
  writeFileSync(join(repo, 'package.json'), JSON.stringify(deps({ expo: '1' })))
  for (const p of ['../app.tsx', '../app.tsx/../app.tsx']) assert.deepEqual(stackOf({ repo, paths: [p] }), ['react'], p) // the repo itself: no signal, so not native
  for (const p of ['.', './', 'a/../..']) assert.deepEqual(stackOf({ repo, paths: [p] }), [], p)
  assert.deepEqual(stackOf({ repo, paths: ['../app.tsx', 'src/a.tsx'] }), ['react', 'react-native'])
  assert.deepEqual(stackOf({ repo: '/', paths: ['a.tsx'] }), ['react']) // the filesystem root as a repo: no loop either
})

test('a glob with braces counts for every extension it names', () => {
  const repo = repoWith({ 'apps/app/package.json': deps({ expo: '1' }) })
  assert.deepEqual(stackOf({ repo, paths: ['apps/app/**/*.{ts,tsx}'] }), ['react-native'])
  assert.deepEqual(stackOf({ paths: ['src/**/*.{go,py}', 'a.go'] }), ['go', 'python'])
  assert.deepEqual(stackOf({ paths: ['src/{a,b}/{c,d}.vue'] }), ['vue'])
  assert.deepEqual(stackOf({ paths: ['x.{}', 'src/{a,b}.ts'] }), [])
})

test('extraction to routing: an Expo route and a brace glob in a real Scope line keep the native signal, with no repo-wide fallback', () => {
  const repo = repoWith({ 'package.json': deps({ vue: '3' }), 'apps/app/package.json': deps({ expo: '50' }), 'apps/web/package.json': deps({ vue: '3' }) })
  const pick = (inn) => stackOf({ repo, paths: scopePaths(specOf(inn)) })
  assert.deepEqual(pick('`apps/app/app/[id].tsx`'), ['react-native'])
  assert.deepEqual(pick('`apps/app/app/(tabs)/[id].tsx`, `apps/app/app/+not-found.tsx`'), ['react-native'])
  assert.deepEqual(pick('`apps/app/**/*.{ts,tsx}`'), ['react-native'])
  assert.deepEqual(pick('`apps/app/app/[id].ts`'), []) // a path that signals nothing: still no fallback to the root's vue
})

test('a scope path outside the repo gives no dependency signal and does not throw', () => {
  const outer = repoWith({ 'package.json': deps({ expo: '1' }), 'outside/package.json': deps({ expo: '1' }), 'repo/package.json': deps({ react: '1' }) })
  const repo = join(outer, 'repo')
  for (const p of ['../outside/a.tsx', '../a.tsx', '../../x/a.jsx', join(outer, 'outside', 'a.tsx'), '/etc/a.tsx', '/a.tsx']) {
    assert.deepEqual(stackOf({ paths: [p], repo }), ['react'], p)
  }
  assert.deepEqual(stackOf({ paths: ['../outside/a.go', '/etc/b.py'], repo }), ['go', 'python']) // extension signals still count
  // a package.json that is a symlink out of the repo is not read either
  const linked = repoWith({ 'apps/app/src/.keep': '' })
  symlinkSync(join(outer, 'outside', 'package.json'), join(linked, 'apps', 'app', 'package.json'))
  assert.deepEqual(stackOf({ paths: ['apps/app/src/a.tsx'], repo: linked }), ['react'])
  assert.deepEqual(stackOf({ repo: linked }), [])
  assert.doesNotThrow(() => runSkills('implementer', { dir: stubs, paths: ['../x', 7, null, {}], repo: join(outer, 'missing') }))
})

// manifest fallback: only when `paths` is empty
const FALLBACKS = [
  ['go', { 'go.mod': 'module x\n' }],
  ['vue', { 'package.json': deps({ vue: '3' }) }],
  ['python', { 'pyproject.toml': '[project]\nname = "x"\n' }],
  ['python', { 'requirements.txt': 'flask\n' }],
  ['react', { 'package.json': deps({ react: '18' }) }],
  ['react', { 'package.json': { devDependencies: { next: '14' } } }],
  ['react-native', { 'package.json': deps({ expo: '50' }) }],
  ['react-native', { 'package.json': deps({ 'react-native': '0.7' }) }],
  ['e2e', { 'package.json': { devDependencies: { '@playwright/test': '1' } } }],
  ['e2e', { 'apps/web/package.json': { devDependencies: { '@playwright/test': '1' } } }],
  ['laravel', { 'composer.json': '{"require":{"laravel/framework":"^11"}}' }],
  ['dotnet', { 'Api.csproj': '<Project/>' }],
  ['dotnet', { 'x.sln': '' }],
]
for (const [name, files] of FALLBACKS) {
  test(`stack/${name}: manifest fallback (${Object.keys(files)[0]})`, () => {
    assert.deepEqual(stackOf({ repo: repoWith(files), paths: [] }), [name])
    assert.deepEqual(stackOf({ repo: repoWith(files) }), [name]) // paths left out
    assert.deepEqual(stackOf({ repo: repoWith(files), paths: ['README.md'] }), []) // a scope with a path never reads the manifests
  })
}

test('manifest fallback: the table has none for sql-migrations (an ORM dependency is not a signal), api or deploy', () => {
  assert.deepEqual(stackOf({ repo: repoWith({ 'package.json': { dependencies: { 'drizzle-orm': '1', prisma: '5', '@prisma/client': '5' }, devDependencies: { 'drizzle-kit': '1' } } }) }), [])
  assert.deepEqual(stackOf({ repo: repoWith({ 'package.json': { dependencies: { 'react-dom': '18' } } }) }), []) // react or next only
})

test('manifest fallback: no manifest, broken manifests, a repo that is not there, and the path-only skills give nothing', () => {
  assert.deepEqual(stackOf({ repo: repoWith() }), [])
  assert.deepEqual(stackOf({ repo: repoWith({ 'package.json': '{broken' }) }), [])
  assert.deepEqual(stackOf({ repo: repoWith({ 'package.json': '[1]', 'apps/a/package.json': '{"dependencies":5}' }) }), [])
  assert.deepEqual(stackOf({ repo: join(tmpdir(), 'run-skills-nowhere') }), [])
  assert.deepEqual(stackOf({ repo: repoWith({ Dockerfile: 'FROM x', 'e2e/a.spec.ts': '', 'routes/a.ts': '', '.github/workflows/ci.yml': '' }) }), []) // api, deploy, e2e: paths only
  assert.deepEqual(stackOf({ repo: 7 }), [])
})

test('monorepo shaped like shop-app: the nearest package.json decides per path; no path gives both', () => {
  const repo = repoWith({ 'package.json': deps({ typescript: '5' }), 'apps/app/package.json': deps({ expo: '50', react: '18' }), 'apps/cms/package.json': deps({ next: '14' }) })
  assert.deepEqual(stackOf({ repo, paths: ['apps/app/src/a.tsx'] }), ['react-native'])
  assert.deepEqual(stackOf({ repo, paths: ['apps/cms/src/b.tsx'] }), ['react'])
  assert.deepEqual(stackOf({ repo, paths: [] }), ['react', 'react-native']) // a tie goes by table order: react first
  assert.deepEqual(stackOf({ repo, paths: ['apps/app/src/a.tsx', 'apps/cms/src/b.tsx', 'apps/cms/src/c.tsx'] }), ['react', 'react-native']) // 2 paths beat 1
})

test('monorepo shaped like booking-app: vue only in apps/web gives stack/vue with no path; packages/* is read too', () => {
  const repo = repoWith({ 'package.json': { devDependencies: { turbo: '2' } }, 'apps/web/package.json': deps({ vue: '3' }), 'apps/extension/package.json': deps({ vite: '5' }), 'packages/ui/package.json': deps({ typescript: '5' }) })
  assert.deepEqual(stackOf({ repo, paths: [] }), ['vue'])
  const pkgs = repoWith({ 'package.json': {}, 'packages/ui/package.json': deps({ react: '18' }), 'tools/x/package.json': deps({ vue: '3' }), 'apps/web/deep/package.json': deps({ vue: '3' }) })
  assert.deepEqual(stackOf({ repo: pkgs }), ['react']) // grandchildren and other folders are not read
})

test('more than 2 matches: the most matching paths win, ties go by table order', () => {
  assert.deepEqual(stackOf({ paths: ['a.py', 'b.py', 'c.py', 'd.go', 'e.vue'] }), ['python', 'go'])
  assert.deepEqual(stackOf({ paths: ['d.go', 'e.vue', 'f.vue', 'g.php', 'h.php', 'i.php'] }), ['laravel', 'vue'])
  assert.deepEqual(stackOf({ paths: ['a.cs', 'a.php', 'a.sql', 'a.py', 'a.vue', 'a.go'] }), ['go', 'vue']) // all tie: table order
  assert.deepEqual(stackOf({ paths: ['a.cs', 'a.php', 'a.sql'] }), ['sql-migrations', 'laravel'])
  assert.deepEqual(stackOf({ paths: ['a.go', 'a.go', './a.go', 'b.vue'] }), ['go', 'vue']) // a path counts once
  assert.deepEqual(stackOf({ paths: ['a.go', 'b.vue', 'c.py'], repo: repoWith({ 'go.mod': 'module x' }) }), ['go', 'vue']) // paths win over manifests
  assert.equal(stackOf({ paths: STACK.map((n) => ({ go: 'a.go', vue: 'a.vue', python: 'a.py', react: 'a.tsx', 'react-native': 'b.tsx', 'sql-migrations': 'a.sql', api: 'api/a', deploy: 'Dockerfile', e2e: 'e2e/a.spec.ts', laravel: 'a.php', dotnet: 'a.cs' })[n]) }).length, MAX_STACK)
  // the manifest fallback ranks by table order too
  const repo = repoWith({ 'go.mod': 'module x', 'package.json': deps({ vue: '3', react: '18' }), 'pyproject.toml': '' })
  assert.deepEqual(stackOf({ repo }), ['go', 'vue'])
})

test('the planner and unknown roles get no stack skills, whatever the paths, repo and override', () => {
  const repo = repoWith({ 'go.mod': 'module x' })
  const opts = { dir: stubs, paths: ['a.go'], repo, config: { skills: { add: ['stack/vue'] } } }
  assert.deepEqual(names(runSkills('planner', opts)), ['core/acceptance-criteria', 'core/search-first'])
  for (const role of ['conflict-resolver', 'retro', 'nobody', 'constructor', '__proto__', undefined]) assert.deepEqual(runSkills(role, opts), [], String(role))
  for (const role of ['implementer', 'repairer', 'debugger', 'reviewer', 'cross-check', 'mr-reviewer']) assert.deepEqual(stackOf(opts, role), ['vue', 'go'], role)
})

test('a missing stack file is dropped; the core skills and the other stack skill are still returned', () => {
  const dir = stubDir(['stack/go'])
  tmps.push(dir)
  assert.deepEqual(names(runSkills('implementer', { dir, paths: ['a.go', 'b.vue'] })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/vue', 'design/match-existing-ui', 'design/ui-principles'])
  rmSync(join(dir, 'stack'), { recursive: true })
  assert.deepEqual(names(runSkills('debugger', { dir, paths: ['a.go'] })), ['core/debugging'])
  mkdirSync(join(dir, 'stack', 'go.md'), { recursive: true }) // unreadable: a folder
  assert.deepEqual(names(runSkills('debugger', { dir, paths: ['a.go'] })), ['core/debugging'])
})

test('override add: only the 11 known stack names count; anything else is ignored without a throw', () => {
  const run = (config, paths = ['a.py']) => stackOf({ paths, config })
  assert.deepEqual(run({ skills: { add: ['stack/go'] } }), ['go', 'python'])
  assert.deepEqual(run({ skills: { add: STACK.map((n) => `stack/${n}`) } }, []), ['go', 'vue']) // every known name is accepted, capped at 2
  for (const n of STACK) assert.deepEqual(run({ skills: { add: [`stack/${n}`] } }, []), [n], n)
  for (const bad of ['../x', 'stack/../core/tdd', 'core/tdd', 'design/x', 'stack/nope', 'stack/', 'stack', 'go', 'constructor', '__proto__', 'stack/__proto__', 'stack/constructor', 'toString', 'hasOwnProperty', '', 7, null, {}, ['stack/go']]) {
    assert.deepEqual(run({ skills: { add: [bad] } }), ['python'], String(bad))
  }
  for (const odd of [undefined, null, 'stack/go', 7, true, {}, [], ['stack/go'], { add: 'stack/go' }, { add: { 0: 'stack/go' } }, { add: 7 }, { remove: 'stack/python' }, { error: 'bad json', skills: { add: ['stack/go'], remove: ['stack/python'] } }]) {
    assert.deepEqual(run({ skills: odd }), ['python'], JSON.stringify(odd))
  }
  for (const config of [undefined, null, 'x', 7, [], { error: 'x' }, { skills: { add: ['stack/go'] }, error: 'x' }]) assert.deepEqual(run(config), ['python'])
  assert.deepEqual(run(JSON.parse('{"skills":{"add":["stack/go"],"__proto__":{"add":["stack/vue"]}}}')), ['go', 'python'])
  assert.deepEqual(run({ skills: { add: ['stack/go', 'stack/go', 'stack/python'] } }), ['go', 'python']) // no duplicate
})

test('override remove: applied before the cap; added skills rank first and count toward the cap', () => {
  const run = (skills, paths) => stackOf({ paths, config: { skills } })
  assert.deepEqual(run({}, ['a.go', 'b.py', 'c.vue']), ['go', 'vue']) // the table order, before an override
  assert.deepEqual(run({ remove: ['stack/go'] }, ['a.go', 'b.py', 'c.vue']), ['vue', 'python']) // a removed skill frees its place for the next
  assert.deepEqual(run({ remove: ['stack/go', 'stack/vue', 'stack/python'] }, ['a.go', 'b.py', 'c.vue']), [])
  assert.deepEqual(run({ remove: ['stack/go', '../x', 'core/tdd', 'constructor', '__proto__'] }, ['a.go']), []) // junk beside a real name is skipped
  assert.deepEqual(run({ remove: ['core/tdd', 'constructor'] }, ['a.go']), ['go']) // junk alone removes nothing
  assert.deepEqual(run({ add: ['stack/laravel'] }, ['a.go', 'b.py', 'c.vue']), ['laravel', 'go']) // added first, counts toward 2
  assert.deepEqual(run({ add: ['stack/laravel', 'stack/dotnet'] }, ['a.go']), ['laravel', 'dotnet']) // two adds fill the cap
  assert.deepEqual(run({ add: ['stack/laravel', 'stack/dotnet', 'stack/api'] }, ['a.go']), ['laravel', 'dotnet']) // a third add is cut
  assert.deepEqual(run({ add: ['stack/laravel'], remove: ['stack/laravel'] }, ['a.go']), ['go']) // remove wins
  assert.deepEqual(run({ add: ['stack/vue'], remove: ['stack/go'] }, ['a.go', 'b.py']), ['vue', 'python'])
  assert.deepEqual(run({ add: ['stack/go'] }, ['a.go', 'b.py', 'c.vue']), ['go', 'vue']) // an add of a detected name is not repeated
  // the override also applies to the manifest fallback
  const repo = repoWith({ 'go.mod': 'module x' })
  assert.deepEqual(stackOf({ repo, config: { skills: { remove: ['stack/go'], add: ['stack/api'] } } }), ['api'])
})

// ---------------------------------------------------------------- design tier

/** The design skill names (without `design/`) of an implementer brief. */
const designOf = (opts, role = 'implementer') => names(runSkills(role, { dir: stubs, ...opts })).filter((n) => n.startsWith('design/') && n !== `design/${UI}`).map((n) => n.slice(7)) // the picked skill; ui-principles has its own tests
const MATCH = ['match-existing-ui']

test('design: the limits are exported', () => {
  assert.deepEqual([MAX_DESIGN, DESIGN_MAX_CHARS], [1, 8000])
})

test('design: the UI signal from a Scope path (brace expansion counts); implementer and repairer alike', () => {
  const yes = ['src/a.vue', 'a.tsx', 'a.jsx', 'a.css', 'a.scss', 'src/**/*.{ts,tsx}', 'a.{go,css}', 'src/components/Button.ts', 'components/', 'pages/index.ts', 'screens/Home.ts', 'app/page.ts', 'src/app/', 'src/app/**', 'a/{b,components}/c.ts', './src/a.vue']
  const no = ['a.go', 'main.ts', 'README.md', 'src/apps/x.ts', 'src/component/x.ts', 'src/pagesx/a.ts', 'a.vuex', 'a.{go,py}', 'app.ts', 'src/a.ts', 'x.{}']
  for (const role of ['implementer', 'repairer']) {
    for (const p of yes) assert.deepEqual(designOf({ paths: [p] }, role), MATCH, `${role} ${p}`)
    for (const p of no) assert.deepEqual(designOf({ paths: [p] }, role), [], `${role} ${p}`)
  }
})

test('design: a folder match does not count for a backend source file (Laravel app/, Python app/)', () => {
  for (const ext of ['php', 'py', 'go', 'rb', 'cs', 'java', 'sql']) {
    for (const dir of ['app', 'components', 'pages', 'screens']) assert.deepEqual(designOf({ paths: [`${dir}/x/y.${ext}`] }), [], `${dir}/x/y.${ext}`)
  }
  assert.deepEqual(designOf({ paths: ['app/Http/Controllers/UserController.php'] }), [])
  assert.deepEqual(designOf({ paths: ['app/main.py'] }), [])
  assert.deepEqual(designOf({ paths: ['app/Http/Controllers/UserController.php', 'resources/views/a.css'] }), MATCH) // another path still signals
  assert.deepEqual(designOf({ paths: ['app/main.py', 'app/ui/Page.vue'] }), MATCH)
})

test('design: images alone are a UI signal for the implementer and the repairer, with no scope path', () => {
  for (const role of ['implementer', 'repairer']) {
    assert.deepEqual(designOf({ images: true }, role), MATCH, role)
    assert.deepEqual(designOf({ images: true, paths: ['internal/a.go'] }, role), MATCH, role)
    assert.deepEqual(designOf({ images: false, paths: ['internal/a.go'] }, role), [], role)
  }
  assert.deepEqual(designOf({}), [])
})

test('design row 5: any other UI change gets design/match-existing-ui, whatever the goal says', () => {
  assert.deepEqual(designOf({ paths: ['src/a.vue'], goal: 'Add a button' }), MATCH)
  assert.deepEqual(designOf({ paths: ['src/a.vue'], goal: 'a new pagination' }), MATCH)
  assert.deepEqual(designOf({ paths: ['src/a.vue'], repo: repoWith({ 'package.json': deps({ vue: '3' }) }) }), MATCH)
})

test('design row 4: components.json at the repo root, or in a direct child of apps/ or packages/, gives design/shadcn', () => {
  const at = (p) => designOf({ paths: ['src/a.tsx'], repo: repoWith({ [p]: {} }) })
  assert.deepEqual(at('components.json'), ['shadcn'])
  assert.deepEqual(at('apps/web/components.json'), ['shadcn'])
  assert.deepEqual(at('packages/ui/components.json'), ['shadcn'])
  assert.deepEqual(at('apps/web/deep/components.json'), MATCH) // grandchildren are not read
  assert.deepEqual(at('tools/x/components.json'), MATCH)
  assert.deepEqual(at('apps/components.json'), MATCH)
  assert.deepEqual(designOf({ paths: ['src/a.tsx'], repo: repoWith() }), MATCH)
  assert.deepEqual(designOf({ paths: ['src/a.tsx'], repo: join(tmpdir(), 'run-skills-nowhere') }), MATCH)
  assert.deepEqual(designOf({ paths: ['src/a.tsx'] }), MATCH) // no repo given
  assert.deepEqual(designOf({ images: true, repo: repoWith({ 'components.json': {} }) }), ['shadcn']) // images alone, with no path
})

test('design row 3: new page, landing page, redesign or revamp in the goal gives design/craft-floor', () => {
  const run = (goal) => designOf({ paths: ['src/a.vue'], goal })
  for (const goal of ['Build the landing page', 'Add a new page for billing', 'New Page', 'Redesign the header', 'a revamp of settings', 'Revamping the nav', 'redesigned footer']) assert.deepEqual(run(goal), ['craft-floor'], goal)
  for (const goal of ['', 'Fix the page', 'the landing is slow', 'a pageless newsletter', 'unrevamped', 'Add a button', 'renew page']) assert.deepEqual(run(goal), MATCH, goal)
  assert.deepEqual(designOf({ images: true, goal: 'new page' }), ['craft-floor'])
  assert.deepEqual(designOf({ paths: ['src/a.vue'], goal: 'new page', repo: repoWith({ 'components.json': {} }) }), ['craft-floor']) // beats row 4
})

test('design row 2: a native app gives design/expo-native-ui, read from the nearest package.json (or the manifests with no path)', () => {
  const repo = repoWith({ 'package.json': deps({ vue: '3' }), 'apps/mobile/package.json': deps({ expo: '51' }), 'apps/rn/package.json': { devDependencies: { 'react-native': '0.7' } }, 'apps/web/package.json': deps({ react: '18' }) })
  assert.deepEqual(designOf({ repo, paths: ['apps/mobile/app/(tabs)/index.tsx'] }), ['expo-native-ui'])
  assert.deepEqual(designOf({ repo, paths: ['apps/rn/src/a.tsx'] }), ['expo-native-ui'])
  assert.deepEqual(designOf({ repo, paths: ['apps/mobile/src/not-a-ui-file.ts'], images: true }), ['expo-native-ui']) // any scope path in the native app, with a signal
  assert.deepEqual(designOf({ repo, paths: ['apps/mobile/src/**/*.{ts,tsx}'] }), ['expo-native-ui'])
  assert.deepEqual(designOf({ repo, paths: ['apps/{web,mobile}/a.tsx'] }), ['expo-native-ui']) // braces expand
  assert.deepEqual(designOf({ repo, paths: ['apps/web/src/a.tsx'] }), MATCH)
  assert.deepEqual(designOf({ repo, paths: ['apps/web/src/a.tsx', 'apps/mobile/a.tsx'] }), ['expo-native-ui']) // one native path is enough
  assert.deepEqual(designOf({ repo, images: true }), ['expo-native-ui']) // no path: the manifest fallback
  assert.deepEqual(designOf({ repo: repoWith({ 'package.json': deps({ react: '18' }) }), images: true }), MATCH)
  assert.deepEqual(designOf({ repo: repoWith({ 'package.json': deps({ expo: '51' }) }), paths: ['a.tsx'], goal: 'redesign it' }), ['expo-native-ui']) // beats row 3
  assert.deepEqual(designOf({ repo: repoWith({ 'package.json': deps({ expo: '51' }), 'components.json': {} }), paths: ['a.tsx'] }), ['expo-native-ui']) // beats row 4
  assert.deepEqual(designOf({ repo: repoWith({ 'package.json': deps({ expo: '51' }) }), paths: ['a.go'] }), []) // still needs a signal
  assert.deepEqual(designOf({ repo: repoWith({ 'package.json': deps({ expo: '51' }) }) }), []) // no path, no images
})

test('design row 1: a valid config.skills.design wins, but only with a UI signal', () => {
  const repo = repoWith({ 'package.json': deps({ expo: '51' }), 'components.json': {} })
  for (const n of DESIGN) {
    const config = { skills: { design: `design/${n}` } }
    assert.deepEqual(designOf({ repo, paths: ['a.tsx'], goal: 'redesign', config }), [n], n)
    assert.deepEqual(designOf({ images: true, config }), [n], n)
    assert.deepEqual(designOf({ paths: ['a.go'], goal: 'redesign', config }), [], n) // no signal: no design skill
    assert.deepEqual(designOf({ goal: 'redesign', config }), [], n)
  }
})

test('design override: anything but one of the 4 bundled design/<name> names is ignored, the order goes on at row 2, no throw', () => {
  const repo = repoWith({ 'package.json': deps({ expo: '51' }) })
  const run = (config) => designOf({ repo, paths: ['a.tsx'], config })
  for (const bad of ['../x', 'design/../core/tdd', 'stack/go', 'core/tdd', 'design/nope', 'design/', 'design', 'craft-floor', 'constructor', '__proto__', 'design/__proto__', 'toString', '', ' design/shadcn', 'design/shadcn ', 'design/shadcn/x', 'Design/shadcn', 7, null, true, {}, ['design/shadcn'], undefined]) {
    assert.deepEqual(run({ skills: { design: bad } }), ['expo-native-ui'], JSON.stringify(bad))
  }
  for (const odd of [undefined, null, 'design/shadcn', 7, true, [], ['design/shadcn'], { add: ['design/shadcn'] }, { error: 'bad json', skills: { design: 'design/shadcn' } }]) {
    assert.deepEqual(run(odd === undefined ? undefined : { skills: odd }), ['expo-native-ui'], JSON.stringify(odd))
  }
  for (const config of [undefined, null, 'x', 7, [], { error: 'x' }, { skills: { design: 'design/shadcn' }, error: 'x' }]) assert.deepEqual(run(config), ['expo-native-ui'], JSON.stringify(config))
  assert.deepEqual(run(JSON.parse('{"skills":{"__proto__":{"design":"design/shadcn"}}}')), ['expo-native-ui'])
  // skills.add and skills.remove stay stack-only
  assert.deepEqual(designOf({ paths: ['a.vue'], config: { skills: { add: ['design/craft-floor'], remove: ['design/match-existing-ui'] } } }), MATCH)
})

test('design: planner, debugger, reviewer, cross-check, mr-reviewer and unknown roles get none, even with a signal, images and an override', () => {
  const repo = repoWith({ 'package.json': deps({ expo: '51' }), 'components.json': {} })
  const opts = { dir: stubs, paths: ['a.tsx', 'b.vue'], images: true, goal: 'redesign the landing page', repo, config: { skills: { design: 'design/shadcn' } } }
  for (const role of ['planner', 'debugger', 'reviewer', 'cross-check', 'mr-reviewer', 'conflict-resolver', 'retro', 'nobody', 'constructor', '__proto__', undefined]) {
    assert.deepEqual(names(runSkills(role, opts)).filter((n) => n.startsWith('design/')), [], String(role))
  }
  for (const role of ['implementer', 'repairer']) assert.deepEqual(designOf(opts, role), ['shadcn'], role)
})

test('design: the skill comes last, after the core and stack skills, and at most MAX_DESIGN of it', () => {
  assert.deepEqual(names(runSkills('implementer', { dir: stubs, paths: ['a.vue', 'b.go'] })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/go', 'stack/vue', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(names(runSkills('repairer', { dir: stubs, paths: ['a.vue'], goal: 'redesign' })), ['core/surgical-patch', 'core/tdd', 'core/review-lenses', 'stack/vue', 'design/craft-floor', 'design/ui-principles'])
  assert.deepEqual(runSkills('implementer', { dir: stubs, paths: ['a.vue'] }).at(-2).text, 'Sources: stub match-existing-ui\nbody of match-existing-ui') // the picked skill, then ui-principles
  assert.equal(designOf({ paths: ['a.vue', 'b.tsx', 'c.css'], goal: 'redesign', repo: repoWith({ 'components.json': {} }) }).length, MAX_DESIGN)
})

test('design/ui-principles: after the picked design skill for implementer, repairer and ui-reviewer with a UI signal; never without one or for another role; never picked by config', () => {
  const last = (role, opts) => names(runSkills(role, { dir: stubs, ...opts })).slice(-2)
  for (const role of ['implementer', 'repairer', 'ui-reviewer']) {
    assert.deepEqual(last(role, { paths: ['src/a.vue'] }), ['design/match-existing-ui', 'design/ui-principles'], role)
    assert.deepEqual(last(role, { images: true }), ['design/match-existing-ui', 'design/ui-principles'], `${role} images`)
    assert.deepEqual(last(role, { paths: ['src/a.vue'], goal: 'redesign' }), ['design/craft-floor', 'design/ui-principles'], `${role} craft-floor`)
    const none = names(runSkills(role, { dir: stubs, paths: ['cmd/main.go'] }))
    assert.deepEqual(none.filter((n) => n.startsWith('design/')), [], `${role} without a UI signal`)
  }
  for (const role of ['planner', 'debugger', 'resolver', 'reviewer', 'cross-check', 'mr-reviewer', 'security-reviewer', 'ux-reviewer', 'tester']) {
    assert.ok(!names(runSkills(role, { dir: stubs, paths: ['src/a.vue'], images: true })).includes('design/ui-principles'), role)
  }
  // config.skills.design cannot pick it: the picked skill falls back to the order and ui-principles is still added once
  for (const role of ['implementer', 'repairer', 'ui-reviewer']) {
    const got = names(runSkills(role, { dir: stubs, paths: ['src/a.vue'], config: { skills: { design: 'design/ui-principles' } } }))
    assert.deepEqual(got.filter((n) => n.startsWith('design/')), ['design/match-existing-ui', 'design/ui-principles'], role)
  }
  assert.deepEqual(designOf({ paths: ['src/a.vue'], config: { skills: { design: 'design/ui-principles' } } }), MATCH)
})

test('design: a missing ui-principles file is dropped; the picked design skill stays', () => {
  const dir = stubDir(['design/ui-principles'])
  tmps.push(dir)
  assert.deepEqual(names(runSkills('implementer', { dir, paths: ['a.vue'] })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/vue', 'design/match-existing-ui'])
})

test('design: a missing or unreadable design file is dropped; the core and stack skills are still returned', () => {
  const dir = stubDir(['design/match-existing-ui'])
  tmps.push(dir)
  assert.deepEqual(names(runSkills('implementer', { dir, paths: ['a.vue'] })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/vue', 'design/ui-principles'])
  rmSync(join(dir, 'design'), { recursive: true })
  assert.deepEqual(names(runSkills('implementer', { dir, paths: ['a.vue'], goal: 'redesign' })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/vue'])
  mkdirSync(join(dir, 'design', 'craft-floor.md'), { recursive: true }) // unreadable: a folder
  assert.deepEqual(names(runSkills('implementer', { dir, paths: ['a.vue'], goal: 'redesign' })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/vue'])
})

test('Engine.skillsFor passes images through: an image goal with no UI scope path gets design/match-existing-ui', () => {
  const eng = new Engine({ skillsDir: stubs })
  const run = { repo: repoWith(), goal: 'g' }
  const at = (role, opts) => names(eng.skillsFor(run, role, opts))
  assert.deepEqual(at('implementer', { paths: ['internal/a.go'], images: true }), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/go', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(at('repairer', { images: true }), ['core/surgical-patch', 'core/tdd', 'core/review-lenses', 'design/match-existing-ui', 'design/ui-principles'])
  assert.deepEqual(at('implementer', { paths: ['internal/a.go'] }), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/go']) // images default to false
  assert.deepEqual(at('implementer', { paths: ['internal/a.go'], images: false }), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'stack/go'])
  assert.deepEqual(at('reviewer', { images: true }), ['core/review-lenses'])
  const bare = new Engine({ skillsDir: stubDir(['design/match-existing-ui']) })
  assert.deepEqual(names(bare.skillsFor(run, 'implementer', { images: true })), ['core/tdd', 'core/minimal-implementation', 'core/review-lenses', 'design/ui-principles']) // a missing design file is dropped; ui-principles stays
})

// ---------------------------------------------------------------- scopePaths + the replay of real scopes

const specOf = (inn, out = 'the rest') => `# T\n## Goal\nx\n## Acceptance criteria\n- [ ] AC1: works\n## Scope\n- In: ${inn}\n- Out: ${out}\n## Approach\n- a\n`

// Scope sections shaped like real specs (a Go backend, a Vue web app), in the bullet form the planner writes
const GO_SCOPE = specOf('`internal/auth/` (service, http handler, middleware, postgres repo), `db/migrations/0009_staff_sessions.sql`,\n`internal/platform/config/config.go` (one new var), bootstrap wiring, tests under `test/integration/`, README, env\nexamples, regenerated Swagger `docs/` with the repo\'s swag command.', 'private history and one booking per person (PROJ-103), booking changes, the web app, rate limiting,\nremoval of password login. No identity provider setting changes.')
const VUE_SCOPE = specOf('`apps/web/src/views/Login.vue`, new `apps/web/src/views/LoggedOut.vue`, `apps/web/src/router/**`,\n`apps/web/src/utils/authHelper.ts`, `apps/web/src/components/Header.vue` (only if needed for AC3),\n`apps/web/src/assets/**`, their tests, `apps/web/README.md` (one line about `/logged-out`).', 'the dashboard layout, `packages/ui` components, the extension, the backend.')

test('replay: the Go/backend scope gives stack/go; the Vue/app scope gives stack/vue', () => {
  assert.deepEqual(scopePaths(GO_SCOPE), ['internal/auth/', 'db/migrations/0009_staff_sessions.sql', 'internal/platform/config/config.go', 'test/integration/', 'docs/'])
  assert.deepEqual(scopePaths(VUE_SCOPE), ['apps/web/src/views/Login.vue', 'apps/web/src/views/LoggedOut.vue', 'apps/web/src/router/**', 'apps/web/src/utils/authHelper.ts', 'apps/web/src/components/Header.vue', 'apps/web/src/assets/**', 'apps/web/README.md', '/logged-out']) // the URL route is a harmless absolute path: it matches nothing
  assert.deepEqual(stackOf({ paths: scopePaths(GO_SCOPE) }), ['go', 'sql-migrations'])
  assert.deepEqual(stackOf({ paths: scopePaths(VUE_SCOPE) }), ['vue'])
  const web = repoWith({ 'package.json': {}, 'apps/web/package.json': deps({ vue: '3' }) })
  assert.deepEqual(stackOf({ paths: scopePaths(VUE_SCOPE), repo: web }), ['vue'])
})

test('replay: the Vue page scope gives design/match-existing-ui, or design/craft-floor for a landing page; an Expo screen gives design/expo-native-ui; the Go scope gives none', () => {
  const vue = { paths: scopePaths(VUE_SCOPE) }
  assert.deepEqual(designOf(vue), MATCH)
  assert.deepEqual(designOf({ ...vue, goal: 'Build the landing page' }), ['craft-floor'])
  assert.deepEqual(designOf({ ...vue, goal: 'Build the landing page' }, 'repairer'), ['craft-floor'])
  assert.deepEqual(designOf({ ...vue, goal: 'Build the landing page' }, 'reviewer'), [])
  const expo = specOf('`apps/mobile/app/(tabs)/index.tsx`')
  assert.deepEqual(scopePaths(expo), ['apps/mobile/app/(tabs)/index.tsx'])
  assert.deepEqual(designOf({ paths: scopePaths(expo), repo: repoWith({ 'apps/mobile/package.json': deps({ expo: '51' }) }) }), ['expo-native-ui'])
  assert.deepEqual(designOf({ paths: scopePaths(GO_SCOPE) }), [])
  assert.deepEqual(designOf({ paths: scopePaths(GO_SCOPE), goal: 'Build the landing page' }), [])
})

test('replay: a directory-only Scope reads its own package.json (Expo in apps/app/, none at the root)', () => {
  const repo = repoWith({ 'package.json': deps({ vue: '3' }), 'apps/app/package.json': deps({ expo: '51' }), 'apps/app/app/index.tsx': '', 'apps/web/package.json': deps({ react: '18' }), 'apps/web/components/a.tsx': '' })
  const scope = (inn) => scopePaths(specOf(inn))
  assert.deepEqual(scope('`apps/app/`'), ['apps/app/'])
  assert.deepEqual(designOf({ repo, paths: scope('`apps/app/`') }), ['expo-native-ui']) // not 'apps/', not the root
  assert.deepEqual(designOf({ repo, paths: ['apps/app'] }), ['expo-native-ui']) // a directory on disk, no trailing slash
  assert.deepEqual(designOf({ repo, paths: ['apps/app/app/'] }), ['expo-native-ui']) // a deeper directory finds the app above it
  assert.deepEqual(designOf({ repo, paths: ['apps/web/components/'] }), MATCH) // the nearest manifest is the web app's
  assert.deepEqual(designOf({ repo, paths: ['apps/{web,app}/'], images: true }), ['expo-native-ui']) // braces keep the trailing slash
})

test('design: a components.json folder is not the file; one long brace group keeps its only UI alternative', () => {
  assert.deepEqual(designOf({ paths: ['src/a.tsx'], repo: repoWith({ 'components.json/.keep': '' }) }), MATCH)
  const many = Array.from({ length: 40 }, (_, i) => `x${i}`).join(',')
  assert.deepEqual(designOf({ paths: [`src/a.{${many},vue}`] }), MATCH) // the 41st alternative is the only UI one
  assert.deepEqual(designOf({ paths: [`src/{${many},components}/a.ts`] }), MATCH)
  assert.deepEqual(designOf({ paths: [`src/a.{${many}}`] }), [])
})
