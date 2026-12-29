// The spec's `- Base: <branch | !N>` line sets the worktree base and the draft MR target. Origin is a real bare repo on
// disk; the forge (glab / gh) is a fake runner. Nothing touches the network.
import './own-temp.mjs' // first: no test may use or prune the machine's own temporary folders
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun, parseBase, parseBranch, parseCriteria, checkSpecRefs, checkRegressionSection, checkSpec, regressionTest, regressionText, isBranchName, realTestCases } from '../src/store.js'
import { main } from '../bin/ardhan.mjs'
import { spliceSection, BODY_MAX } from '../src/forge.js'
import { resolveRoles } from '../src/models.js'
import { clearHostEnv, NO_HERMES } from './host-env.mjs'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const REMOTE_URL = 'https://gitlab.example.com/g/p.git'
const clear = { structured: { ready: true, summary: 'looks right', criteria: [{ id: 'AC1', met: true, evidence: 'app.js' }], findings: [] } }

const specWith = (...scope) => `# Set a\n## Goal\nset a\n## Acceptance criteria\n- [ ] AC1: a is 2\n## Scope\n- In: app.js\n${scope.map((l) => `${l}\n`).join('')}## Approach\n- edit\n`

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-base-'))
  await git(real, dir, ['init', '-q', '-b', 'main'])
  await git(real, dir, ['config', 'user.email', 't@t'])
  await git(real, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 3, lessons: false }))
  writeFileSync(join(dir, 'app.js'), 'export const a = 1\n')
  await git(real, dir, ['add', '-A'])
  await git(real, dir, ['commit', '-q', '-m', 'init'])
  const bare = mkdtempSync(join(tmpdir(), 'ardhan-origin-'))
  await git(real, bare, ['init', '-q', '--bare', '-b', 'main'])
  await git(real, dir, ['remote', 'add', 'origin', bare])
  await git(real, dir, ['push', '-q', 'origin', 'main'])
  return { dir, bare }
}

/** A branch `name` on origin made by someone else, one commit past main. Returns its head. */
async function originBranch(bare, name) {
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', bare, '.'])
  await git(real, other, ['config', 'user.email', 'o@o'])
  await git(real, other, ['config', 'user.name', 'other'])
  await git(real, other, ['checkout', '-q', '-b', name])
  writeFileSync(join(other, 'feature.js'), 'export const f = 1\n')
  await git(real, other, ['add', '-A'])
  await git(real, other, ['commit', '-q', '-m', 'feat: x'])
  await git(real, other, ['push', '-q', 'origin', name])
  return (await git(real, other, ['rev-parse', 'HEAD'])).stdout.trim()
}

/** `mr`: what `glab api …/merge_requests/N` answers (an object), or null for a failed read. */
async function setup({ spec, mr = null, projectBase, desc, onImplement, onReview, onRepair }) {
  const { dir, bare } = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  if (projectBase) {
    mkdirSync(join(process.env.ARDHAN_HOME, 'projects'), { recursive: true })
    writeFileSync(join(process.env.ARDHAN_HOME, 'projects', `${dir.split('/').pop()}.json`), JSON.stringify({ base: projectBase }))
  }
  // `desc`: the MR description on the fake host (a string), or null for a host that cannot be read; undefined: the old fake
  const fake = { calls: [], pushes: [], adds: [], fetches: [], prompts: [], desc, updates: 0 }
  fake.run = (argv, opts) => {
    if (argv.includes('push')) fake.pushes.push(argv)
    if (argv.includes('worktree') && argv.includes('add')) fake.adds.push(argv)
    if (argv.includes('fetch')) fake.fetches.push(argv)
    if (argv[0] !== 'glab' && argv[0] !== 'gh') return real(argv, opts)
    fake.calls.push(argv)
    if (fake.desc !== undefined && argv[1] === 'mr') {
      if (argv[2] === 'view') return Promise.resolve(fake.desc === null ? { code: 1, stderr: '404 Not Found', stdout: '' } : { code: 0, stderr: '', stdout: JSON.stringify({ web_url: MR_URL, description: fake.desc }) })
      if (argv[2] === 'update' && argv.includes('--description')) { fake.desc = argv[argv.indexOf('--description') + 1]; fake.updates++ }
    }
    if (argv[1] === 'api') return Promise.resolve(mr ? { code: 0, stderr: '', stdout: JSON.stringify(mr) } : { code: 1, stderr: '404 Not Found', stdout: '' })
    return Promise.resolve({ code: 0, stderr: '', stdout: `${MR_URL}\n` })
  }
  const subagents = {
    async startActivation(s) {
      const role = s.label.replace('ardhan ', '')
      fake.prompts.push({ role, text: s.request.prompt[0].text })
      let stop
      if (role === 'implementer') { stop = await onImplement?.(s.request.cwd, fake); writeFileSync(join(s.request.cwd, 'app.js'), 'export const a = 2\n') }
      if (role === 'repairer') stop = await onRepair?.(s.request.cwd)
      const a = role === 'reviewer' ? (onReview?.() ?? clear) : {}
      // `onImplement` may return { stalled: true }: that implementer round ends stalled
      return { childId: 'c', result: Promise.resolve({ stopReason: stop?.stalled ? 'stalled' : 'completed', diagnostic: stop?.stalled ? 'implementer stalled' : undefined, output: [{ type: 'text', text: 'done' }], structured: a.structured }), dispose: async () => {} }
    },
  }
  const store = new Store()
  const engine = new Engine({ run: fake.run, store, subagents, roles: () => resolveRoles(catalog), remoteUrl: REMOTE_URL })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo: dir, goal: 'set a to 2' }), spec: { title: 'Set a', text: spec }, criteria: parseCriteria(spec) })
  return { dir, bare, store, engine, fake, id: r.id, get: () => store.get(r.id) }
}

const targets = (fake) => fake.calls.filter((a) => a.includes('create')).map((a) => a[a.indexOf('--target-branch') + 1])

test('parseBase reads the Base line of ## Scope only', () => {
  assert.equal(parseBase(specWith('- Base: feature-x')), 'feature-x')
  assert.equal(parseBase(specWith('- Base: !24')), '!24')
  assert.equal(parseBase(specWith()), undefined)
  assert.equal(parseBase('## Approach\n- Base: elsewhere\n'), undefined)
})

test('Base: <branch> starts the worktree at that branch and the draft MR targets it', async () => {
  const t = await setup({ spec: specWith('- Base: feature-x'), projectBase: 'develop' })
  const tip = await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'feature-x')
  assert.equal(out.worktree.baseCommit, tip)
  assert.ok(existsSync(join(out.worktree.path, 'feature.js')))
  assert.ok(targets(t.fake).length >= 1)
  assert.ok(targets(t.fake).every((x) => x === 'feature-x'), targets(t.fake).join(','))
})

test('Base: !N takes the source branch of MR N through the forge read', async () => {
  const t = await setup({ spec: specWith('- Base: !24'), mr: { iid: 24, state: 'opened', source_branch: 'feature-x', target_branch: 'develop', title: 't' } })
  const tip = await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'feature-x')
  assert.equal(out.worktree.baseCommit, tip)
  assert.ok(t.fake.calls.some((a) => a[1] === 'api' && a.at(-1).endsWith('merge_requests/24')))
  assert.ok(targets(t.fake).every((x) => x === 'feature-x'))
})

test('Base: a failed MR read or an unsafe name blocks the run, never falls back to the project base', async () => {
  const t = await setup({ spec: specWith('- Base: !24'), projectBase: 'develop' })
  await originBranch(t.bare, 'develop')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.match(out.blocked.detail, /spec Base !24: could not read the MR/)
  assert.equal(out.worktree, null)

  const u = await setup({ spec: specWith('- Base: --upload-pack=x'), projectBase: 'develop' })
  const bad = await u.engine.execute(u.id, {})
  assert.equal(bad.stage, 'blocked')
  assert.match(bad.blocked.detail, /bad base branch .* in the spec/)
  assert.equal(bad.worktree, null)
})

test('without a Base line the project base is used', async () => {
  const t = await setup({ spec: specWith(), projectBase: 'develop' })
  const tip = await originBranch(t.bare, 'develop')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'develop')
  assert.equal(out.worktree.baseCommit, tip)
  assert.ok(targets(t.fake).every((x) => x === 'develop'))
})

test('Base: origin/<branch> in the spec is fetched as <branch>, stored and targeted as <branch>', async () => {
  const t = await setup({ spec: specWith('- Base: origin/feature-x'), projectBase: 'develop' })
  const tip = await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'feature-x')
  assert.equal(out.worktree.baseCommit, tip)
  assert.ok(targets(t.fake).length >= 1)
  assert.ok(targets(t.fake).every((x) => x === 'feature-x'), targets(t.fake).join(','))
  assert.ok(t.fake.fetches.length >= 1)
  assert.ok(t.fake.fetches.every((a) => !a.includes('origin/feature-x')), t.fake.fetches.map((a) => a.join(' ')).join('; '))
})

test('project base origin/<branch> is fetched as <branch>, stored and targeted as <branch>', async () => {
  const t = await setup({ spec: specWith(), projectBase: 'origin/develop' })
  const tip = await originBranch(t.bare, 'develop')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'develop')
  assert.equal(out.worktree.baseCommit, tip)
  assert.ok(targets(t.fake).every((x) => x === 'develop'))
  assert.ok(t.fake.fetches.every((a) => !a.includes('origin/develop')), t.fake.fetches.map((a) => a.join(' ')).join('; '))
})

test('Base: !N blocks on a fork MR, even when its source branch name also exists on origin', async () => {
  const t = await setup({ spec: specWith('- Base: !24'), projectBase: 'develop', mr: { iid: 24, state: 'opened', source_branch: 'main', target_branch: 'develop', source_project_id: 2, target_project_id: 1, title: 't' } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.match(out.blocked.detail, /spec Base !24: MR 24 comes from a fork/)
  assert.equal(out.worktree, null)
})

test('Base: !N blocks when the MR read answers without a source branch, never starts at HEAD', async () => {
  const t = await setup({ spec: specWith('- Base: !24'), projectBase: 'develop', mr: { iid: 24, state: 'opened', target_branch: 'develop', title: 't' } })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked')
  assert.match(out.blocked.detail, /spec Base !24: the MR read has no source branch/)
  assert.equal(out.worktree, null)
})

test('parseBranch reads the Branch line of ## Scope only, beside Base', () => {
  assert.equal(parseBranch(specWith('- Branch: feature-x')), 'feature-x')
  assert.equal(parseBranch(specWith('- Branch: !24')), '!24')
  assert.equal(parseBranch(specWith('- Base: main', '- Branch: x')), 'x')
  assert.equal(parseBranch(specWith('- Base: main')), undefined)
  assert.equal(parseBranch('## Approach\n- Branch: elsewhere\n'), undefined)
})

test('spliceSection appends once, replaces after that, keeps the outside text byte for byte', () => {
  const human = 'Human text\r\n\r\n  indented  \n'
  const first = spliceSection(human, 'v1')
  assert.equal(first, `${human}\n<!-- ardhan:begin -->\nv1\n<!-- ardhan:end -->\n`)
  const second = spliceSection(`${first}Notes after`, 'v2')
  assert.equal(second, `${human}\n<!-- ardhan:begin -->\nv2\n<!-- ardhan:end -->\nNotes after`)
  assert.equal(spliceSection('', 'v1'), '<!-- ardhan:begin -->\nv1\n<!-- ardhan:end -->\n')
  assert.equal(spliceSection('no newline', 'v1'), 'no newline\n\n<!-- ardhan:begin -->\nv1\n<!-- ardhan:end -->\n')
})

test('spliceSection refuses a broken marker pair, and marker text inside the section never counts', () => {
  assert.equal(spliceSection('a <!-- ardhan:begin --> b', 'x'), null)
  assert.equal(spliceSection('a <!-- ardhan:end --> b', 'x'), null)
  assert.equal(spliceSection('<!-- ardhan:end --> <!-- ardhan:begin -->', 'x'), null)
  const quoted = spliceSection('hi', 'spec: <!-- ardhan:begin --> and <!-- ardhan:end -->')
  assert.equal(spliceSection(quoted, 'again'), 'hi\n\n<!-- ardhan:begin -->\nagain\n<!-- ardhan:end -->\n')
})

// ---------------------------------------------------------------- `- Branch:` continues an existing MR branch

const mrOf = (extra = {}) => ({ iid: 7, state: 'opened', source_branch: 'feature-x', target_branch: 'main', title: 'Human title', web_url: MR_URL, draft: true, ...extra })
const HUMAN = 'Human notes\n\nsee the ticket\n'
const descUpdates = (fake) => fake.calls.filter((a) => a[1] === 'mr' && a[2] === 'update' && a.includes('--description'))
const markerCount = (text) => (text.match(/<!-- ardhan:begin -->/g) ?? []).length
const blockedWith = async (t, re) => {
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked', JSON.stringify(out.notes))
  assert.match(out.blocked.detail, re)
  assert.equal(out.worktree, null)
  return out
}

/** Someone else pushes one more commit to origin's `name`. */
async function pushOther(bare, name) {
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', '-b', name, bare, '.'])
  await git(real, other, ['config', 'user.email', 'o@o'])
  await git(real, other, ['config', 'user.name', 'other'])
  writeFileSync(join(other, 'theirs.js'), `export const t = ${Math.random()}\n`)
  await git(real, other, ['add', '-A'])
  await git(real, other, ['commit', '-q', '-m', 'feat: theirs'])
  await git(real, other, ['push', '-q', 'origin', name])
  return (await git(real, other, ['rev-parse', 'HEAD'])).stdout.trim()
}

test('Branch: a fork MR blocks, even when its source branch name also exists on origin; no worktree', async () => {
  for (const ref of ['!7', 'main']) {
    const t = await setup({ spec: specWith(`- Branch: ${ref}`), desc: HUMAN, mr: mrOf({ source_branch: 'main', source_project_id: 2, target_project_id: 1 }) })
    await blockedWith(t, new RegExp(`spec Branch ${ref}: MR 7 comes from a fork`))
  }
})

test('Branch: an MR read without a source branch blocks, never starts at HEAD', async () => {
  const t = await setup({ spec: specWith('- Branch: !7'), desc: HUMAN, mr: mrOf({ source_branch: undefined }) })
  await blockedWith(t, /spec Branch !7: the MR read has no source branch/)
})

test('Branch: blocks on Base and Branch together, a failed MR read, an MR that is not open, no MR for the name, an unsafe name', async () => {
  await blockedWith(await setup({ spec: specWith('- Base: develop', '- Branch: feature-x'), desc: HUMAN, mr: mrOf() }), /both Base: develop and Branch: feature-x/)
  await blockedWith(await setup({ spec: specWith('- Branch: !7'), desc: HUMAN, mr: null }), /spec Branch !7: could not read the MR/)
  await blockedWith(await setup({ spec: specWith('- Branch: !7'), desc: HUMAN, mr: mrOf({ state: 'merged' }) }), /spec Branch !7: MR 7 is merged, not open/)
  await blockedWith(await setup({ spec: specWith('- Branch: feature-x'), desc: null, mr: mrOf() }), /spec Branch feature-x: no open MR found for the branch/)
  await blockedWith(await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf({ source_branch: 'other' }) }), /the MR found for it is from branch other/)
  await blockedWith(await setup({ spec: specWith('- Branch: --upload-pack=x'), desc: HUMAN, mr: mrOf() }), /bad branch .* in the spec/)
  await blockedWith(await setup({ spec: specWith('- Branch: !7'), desc: HUMAN, mr: mrOf({ source_branch: '-x' }) }), /bad branch "-x" in MR 7/)
})

test('Branch: <name> and Branch: !N work on origin\'s tip: no new branch, no start commit, no create, plain pushes, Ardhan section spliced in', async () => {
  for (const ref of ['feature-x', '!7']) {
    const t = await setup({ spec: specWith(`- Branch: ${ref}`), desc: HUMAN, mr: mrOf(), projectBase: 'develop' })
    const tip = await originBranch(t.bare, 'feature-x')
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.equal(out.worktree.branch, 'feature-x')
    assert.equal(out.worktree.baseCommit, tip)
    assert.equal(out.base, undefined)
    assert.deepEqual(out.mr, { url: MR_URL, forge: 'gitlab', adopted: { iid: 7, seen: out.ready.head }, bodyHash: out.mr.bodyHash })
    assert.equal((await git(real, t.dir, ['branch', '--list', 'feat/*'])).stdout.trim(), '')
    assert.equal(t.fake.calls.filter((a) => a.includes('create')).length, 0)
    const subjects = (await git(real, out.worktree.path, ['log', '--format=%s', `${tip}..HEAD`])).stdout
    assert.ok(!/chore: start/.test(subjects), subjects)
    assert.ok(t.fake.pushes.length >= 1 && t.fake.pushes.every((a) => !a.some((x) => /force|^\+/.test(x))), JSON.stringify(t.fake.pushes))
    assert.equal((await git(real, t.bare, ['rev-parse', 'feature-x'])).stdout.trim(), out.ready.head) // the run's work is on the MR branch
    // the description: the human text first, byte for byte, then one Ardhan section
    assert.ok(t.fake.desc.startsWith(`${HUMAN}\n<!-- ardhan:begin -->\n`), t.fake.desc)
    assert.equal(markerCount(t.fake.desc), 1)
    assert.doesNotMatch(t.fake.desc, /## Tests/) // the draft stays until ship
    assert.match(t.fake.desc, /## To-do\n\n- \[x\] AC1/)
    assert.ok(descUpdates(t.fake).length >= 2) // rewritten at each checkpoint, replaced not appended
    assert.ok(!t.fake.calls.some((a) => a.includes('--title')))
  }
})

test('Branch: a local branch behind origin is fast-forwarded; one with commits origin lacks blocks', async () => {
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf() })
  const old = await originBranch(t.bare, 'feature-x')
  await git(real, t.dir, ['fetch', '-q', 'origin', 'feature-x'])
  await git(real, t.dir, ['branch', 'feature-x', old])
  const tip = await pushOther(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.worktree.baseCommit, tip)

  const u = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf() })
  await originBranch(u.bare, 'feature-x')
  await git(real, u.dir, ['fetch', '-q', 'origin', 'feature-x'])
  await git(real, u.dir, ['branch', 'feature-x', 'origin/feature-x'])
  await git(real, u.dir, ['checkout', '-q', 'feature-x'])
  writeFileSync(join(u.dir, 'mine.js'), 'x\n')
  await git(real, u.dir, ['add', '-A'])
  await git(real, u.dir, ['commit', '-q', '-m', 'local only'])
  await git(real, u.dir, ['checkout', '-q', 'main'])
  await blockedWith(u, /local branch feature-x has commits that origin\/feature-x lacks/)
})

test('Branch: a branch checked out in the main checkout surfaces git\'s error and creates nothing', async () => {
  const t = await setup({ spec: specWith('- Branch: main'), desc: HUMAN, mr: mrOf({ source_branch: 'main' }) })
  await blockedWith(t, /git worktree add failed: .*main/s)
})

test('Branch: a description edited after Ardhan wrote it is kept, noted once, and never rewritten', async () => {
  let before
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf(), onImplement: (cwd, fake) => { before = fake.updates; fake.desc += '\n![screenshot](x.png)\n' } })
  await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.fake.updates, before) // the start checkpoint wrote; nothing after the human edit
  assert.ok(t.fake.desc.endsWith('![screenshot](x.png)\n'))
  assert.equal(out.notes.filter((n) => n.text === 'the MR description was edited outside Ardhan: kept it, not replaced').length, 1)
})

test('Branch: a description a human cleared (empty or blank) after Ardhan wrote it is kept, noted once, never rewritten', async () => {
  for (const cleared of ['', '  \n\t\n']) {
    let before
    const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf(), onImplement: (cwd, fake) => { before = fake.updates; fake.desc = cleared } })
    await originBranch(t.bare, 'feature-x')
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    assert.ok(before >= 1, 'the start checkpoint wrote first')
    assert.equal(t.fake.updates, before, JSON.stringify(cleared))
    assert.equal(t.fake.desc, cleared)
    assert.equal(out.notes.filter((n) => n.text === 'the MR description was edited outside Ardhan: kept it, not replaced').length, 1)
  }
})

test('Branch: no open MR for the name, an unreadable description and a half marker pair all write nothing', async () => {
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: null, mr: mrOf() })
  await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'blocked') // by name the MR is found through the view, which cannot be read here
  assert.equal(descUpdates(t.fake).length, 0)

  const u = await setup({ spec: specWith('- Branch: !7'), desc: null, mr: mrOf() }) // by !N the MR is found without the view; its description cannot be read
  await originBranch(u.bare, 'feature-x')
  const read = await u.engine.execute(u.id, {})
  assert.equal(read.stage, 'ready', JSON.stringify(read.blocked ?? read.notes))
  assert.equal(descUpdates(u.fake).length, 0)
  assert.ok(read.notes.some((n) => /could not read the MR description, so nothing was written/.test(n.text)))

  const v = await setup({ spec: specWith('- Branch: !7'), desc: 'start <!-- ardhan:begin --> no end', mr: mrOf() })
  await originBranch(v.bare, 'feature-x')
  const half = await v.engine.execute(v.id, {})
  assert.equal(half.stage, 'ready', JSON.stringify(half.blocked ?? half.notes))
  assert.equal(descUpdates(v.fake).length, 0)
  assert.equal(v.fake.desc, 'start <!-- ardhan:begin --> no end')
})

test('Branch: a remote that diverged pauses the run with nothing pushed', async () => {
  let theirs
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf(), onImplement: async (cwd) => {
    await git(real, cwd, ['-c', 'user.name=Me', '-c', 'user.email=m@m', 'commit', '--allow-empty', '-q', '-m', 'mine'])
    theirs = await pushOther(t.bare, 'feature-x')
  } })
  await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'paused', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.paused.reason, 'remote_diverged')
  assert.equal(out.paused.rewound, undefined) // both sides have commits: the merge-or-rebase advice stays
  assert.ok(out.notes.some((n) => /PAUSED: .*Merge or rebase in \S+, then \/ardhan resume\./.test(n.text)), JSON.stringify(out.notes))
  assert.equal((await git(real, t.bare, ['rev-parse', 'feature-x'])).stdout.trim(), theirs)
  assert.ok(t.fake.pushes.every((a) => !a.some((x) => /force/.test(x))))
})

test('ship on a Branch run keeps the MR title and calls markReady only for a draft', async () => {
  for (const draft of [true, false]) {
    const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf({ draft }) })
    await originBranch(t.bare, 'feature-x')
    const out = await t.engine.execute(t.id, {})
    assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
    const preview = await t.engine.shipPreview(t.id)
    assert.equal(preview.mrUrl, MR_URL)
    const done = await t.engine.ship(t.id, { head: preview.head, preview: preview.id, quote: 'ship it' }, { reviewer: 'rev' })
    assert.equal(done.stage, 'done')
    assert.equal(done.ship.prUrl, MR_URL)
    assert.equal(t.fake.calls.filter((a) => a.includes('create')).length, 0)
    assert.ok(!t.fake.calls.some((a) => a.includes('--title')))
    assert.equal(t.fake.calls.filter((a) => a.includes('--ready')).length, draft ? 1 : 0)
    assert.equal(markerCount(t.fake.desc), 1)
    assert.ok(t.fake.desc.startsWith(HUMAN))
  }
})

// ---------------------------------------------------------------- an adopted branch someone rewound is never pushed back

/** An adopted run at READY with its work pushed, then origin's branch put back to `tip` (a rewind: `tip` is below the pushed head). */
async function rewound() {
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf() })
  const tip = await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(t.get().mr.adopted.seen, out.ready.head)
  await git(real, t.bare, ['update-ref', 'refs/heads/feature-x', tip])
  return { t, tip, head: out.ready.head, wt: out.worktree.path }
}
const bareHead = async (t) => (await git(real, t.bare, ['rev-parse', 'feature-x'])).stdout.trim()
const resumed = (t) => t.store.update(t.id, (x) => { x.stage = 'ready'; delete x.paused })

test('Branch: a rewound remote pauses the run with nothing pushed; an old record without seen is caught through baseCommit', async () => {
  for (const legacy of [false, true]) {
    const { t, tip: was } = await rewound()
    let tip = was
    if (legacy) { // the record has no seen, so only a rewind below the adopted tip shows
      t.store.update(t.id, (x) => { delete x.mr.adopted.seen })
      tip = (await git(real, t.bare, ['rev-parse', 'main'])).stdout.trim()
      await git(real, t.bare, ['update-ref', 'refs/heads/feature-x', tip])
    }
    const pushes = t.fake.pushes.length
    assert.deepEqual(await t.engine.publish(t.id, 'test'), { paused: true })
    assert.equal(t.get().paused.reason, 'remote_diverged')
    assert.match(t.get().paused.detail, /rewound or force-pushed/)
    assert.equal(t.get().paused.rewound, true)
    assert.ok(t.get().notes.some((n) => /PAUSED: .*Drop the commits locally in \S+ or push them yourself, then \/ardhan resume\./.test(n.text)), JSON.stringify(t.get().notes))
    assert.equal(await bareHead(t), tip)
    assert.equal(t.fake.pushes.length, pushes)
  }
})

test('Branch: ship on a rewound remote throws "nothing was pushed" and leaves origin alone', async () => {
  const { t, tip } = await rewound()
  const preview = await t.engine.shipPreview(t.id)
  const pushes = t.fake.pushes.length
  await assert.rejects(t.engine.ship(t.id, { head: preview.head, preview: preview.id, quote: 'ship it' }, { reviewer: 'rev' }), /rewound or force-pushed.*nothing was pushed\. Drop the commits locally in \S+ or push them yourself, then \/ardhan resume/)
  assert.equal(await bareHead(t), tip)
  assert.equal(t.fake.pushes.length, pushes)
})

test('Branch: once the commits are dropped locally, or pushed by the human, the next checkpoint pushes normally', async () => {
  const dropped = await rewound()
  await git(real, dropped.wt, ['reset', '-q', '--hard', dropped.tip])
  writeFileSync(join(dropped.wt, 'again.js'), 'x\n')
  await git(real, dropped.wt, ['add', '-A'])
  await git(real, dropped.wt, ['-c', 'user.name=Me', '-c', 'user.email=m@m', 'commit', '-q', '-m', 'redo'])
  resumed(dropped.t)
  assert.deepEqual(await dropped.t.engine.publish(dropped.t.id, 'test'), { ok: true })
  assert.equal(await bareHead(dropped.t), (await git(real, dropped.wt, ['rev-parse', 'HEAD'])).stdout.trim())
  assert.equal(dropped.t.get().mr.adopted.seen, await bareHead(dropped.t))

  const pushed = await rewound()
  await git(real, pushed.wt, ['push', '-q', 'origin', 'HEAD:feature-x'])
  resumed(pushed.t)
  assert.deepEqual(await pushed.t.engine.publish(pushed.t.id, 'test'), { ok: true })
  assert.equal(await bareHead(pushed.t), pushed.head)
})

test('Branch: the ship preview shows the MR\'s own title from the forge, the fallback text when the read fails', async () => {
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf({ title: 'Real MR title' }) })
  await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal((await t.engine.shipPreview(t.id)).title, 'Real MR title')
  const run = t.engine.d.run
  t.engine.d.run = (argv, opts) => argv[1] === 'api' ? Promise.resolve({ code: 1, stderr: '404 Not Found', stdout: '' }) : run(argv, opts)
  assert.equal((await t.engine.shipPreview(t.id)).title, '(the MR\'s own title is kept)')
})

test('parseBase and parseBranch drop one pair of backticks around the value', () => {
  assert.equal(parseBase(specWith('- Base: `feat/x`')), 'feat/x')
  assert.equal(parseBranch(specWith('- Branch: `!12`')), '!12')
  assert.equal(parseBase(specWith('- Base: `feat/x')), '`feat/x') // not a pair: left for the branch-name check
})

test('Base: `<branch>` in backticks starts the run at that branch, it is not blocked', async () => {
  const t = await setup({ spec: specWith('- Base: `feature-x`') })
  const tip = await originBranch(t.bare, 'feature-x')
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'feature-x')
  assert.equal(out.worktree.baseCommit, tip)
})

test('a run on Ardhan\'s own code (self + base) ignores the spec Base line and logs it; another run does not', async () => {
  const t = await setup({ spec: specWith('- Base: feature-x') })
  await originBranch(t.bare, 'feature-x')
  const main = (await git(real, t.dir, ['rev-parse', 'main'])).stdout.trim()
  t.store.update(t.id, (x) => { x.self = { issue: 'i1' }; x.base = 'main' })
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  assert.equal(out.base, 'main')
  assert.equal(out.worktree.baseCommit, main)
  assert.ok(!existsSync(join(out.worktree.path, 'feature.js')))
  assert.deepEqual(targets(t.fake), []) // no human reads a self-fix: it opens no MR, and only landFix pushes it, to its base
  assert.ok(out.notes.some((n) => /spec Base: feature-x ignored/.test(n.text)), JSON.stringify(out.notes))

  // a self run without a base set keeps the old rule: the spec's Base wins
  const u = await setup({ spec: specWith('- Base: feature-x') })
  await originBranch(u.bare, 'feature-x')
  u.store.update(u.id, (x) => { x.self = { issue: 'i2' } })
  assert.equal((await u.engine.execute(u.id, {})).base, 'feature-x')
})

test('Branch: the ship preview counts from the merge base with the adopted MR\'s own target branch, not the default branch', async () => {
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf({ target_branch: 'develop' }) })
  const tip = await originBranch(t.bare, 'feature-x')
  await git(real, t.bare, ['update-ref', 'refs/heads/develop', tip]) // the MR targets a branch that already holds feature.js
  const out = await t.engine.execute(t.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  const pre = await t.engine.shipPreview(t.id)
  assert.match(pre.stat, /app\.js/)
  assert.doesNotMatch(pre.stat, /feature\.js/) // from main it would show the other developer's file too
})

// ---------------------------------------------------------------- spliceSection with a key: one block per phase

test('spliceSection with a key: keyed markers, appended beside the others, replaced only by the same key; the plain markers are untouched', () => {
  const plain = spliceSection('Human\n', 'v1')
  const one = spliceSection(plain, 'phase 2', 'A-2')
  assert.equal(one, `${plain}\n<!-- ardhan:begin A-2 -->\nphase 2\n<!-- ardhan:end A-2 -->\n`)
  const two = spliceSection(one, 'phase 3', 'A-3')
  assert.equal(two, `${one}\n<!-- ardhan:begin A-3 -->\nphase 3\n<!-- ardhan:end A-3 -->\n`) // a third phase adds a third block
  assert.equal(spliceSection(two, 'phase 2 again', 'A-2'), two.replace('\nphase 2\n', '\nphase 2 again\n')) // the same key replaces its own block only
  assert.equal(spliceSection('', 'x', 'A-2'), '<!-- ardhan:begin A-2 -->\nx\n<!-- ardhan:end A-2 -->\n')
  assert.equal(spliceSection(two, 'v2'), two.replace('\nv1\n', '\nv2\n')) // the plain call still finds the plain block, never a keyed one
  assert.equal(spliceSection('a <!-- ardhan:begin A-2 --> b', 'x', 'A-2'), null) // a broken keyed pair is kept as it is
  assert.equal(spliceSection('<!-- ardhan:end A-2 --> <!-- ardhan:begin A-2 -->', 'x', 'A-2'), null)
  const quoted = spliceSection('hi', 'spec: <!-- ardhan:begin A-2 --> and <!-- ardhan:end A-2 -->', 'A-2')
  assert.equal(spliceSection(quoted, 'again', 'A-2'), 'hi\n\n<!-- ardhan:begin A-2 -->\nagain\n<!-- ardhan:end A-2 -->\n')
})

// ---------------------------------------------------------------- a continued run (`ardhan plan --continue`) adopts the earlier run's MR

const phaseSpec = (n, ...scope) => specWith(...scope).replace('# Set a', `# Phase ${n}`).replace('set a', `PHASE-${n}-MARK`)
const keyedBlocks = (text) => [...text.matchAll(/<!-- ardhan:begin (A-[\w-]+) -->/g)].map((m) => m[1])
const blockOf = (text, key) => text.slice(text.indexOf(`<!-- ardhan:begin ${key} -->`), text.indexOf(`<!-- ardhan:end ${key} -->`) + `<!-- ardhan:end ${key} -->`.length)

/** Phase 1 run to READY on a real bare origin, with a fake forge whose MR is !7 on phase 1's branch. */
async function firstPhase(extra = {}) {
  let phase = 1
  const mr = mrOf({ source_branch: 'unset' })
  const t = await setup({ spec: phaseSpec(1), desc: HUMAN, mr, onImplement: (cwd) => writeFileSync(join(cwd, `phase-${phase}.js`), `export const p = ${phase}\n`), ...extra })
  const a = await t.engine.execute(t.id, {})
  assert.equal(a.stage, 'ready', JSON.stringify(a.blocked ?? a.notes))
  mr.source_branch = a.worktree.branch
  /** A new run that continues `of` (default: phase 1). */
  const next = (n, of = t.id, ...scope) => {
    phase = n
    return t.store.save({ ...newRun(t.store, { sessionId: 's', repo: t.dir, goal: `phase ${n}` }), spec: { title: `Phase ${n}`, text: phaseSpec(n, ...scope) }, continues: of }).id
  }
  return { t, a, next }
}
const refused = async (t, id, re) => {
  const adds = t.fake.adds.length
  const out = await t.engine.execute(id, {})
  assert.equal(out.stage, 'blocked', JSON.stringify(out.notes))
  assert.match(out.blocked.detail, re)
  assert.equal(out.worktree, null) // refused: no worktree, and `git worktree add` was never reached
  assert.equal(t.fake.adds.length, adds)
  return out
}

test('a continued run adopts the earlier run\'s MR at origin\'s tip: no start commit, no create, adopted set, earlier worktree removed; the briefs hold only the new spec', async () => {
  const { t, a, next } = await firstPhase()
  const creates = t.fake.calls.filter((c) => c.includes('create')).length
  assert.equal(creates, 1) // phase 1 opened the draft
  const phase1Body = t.fake.desc
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(b.worktree.branch, a.worktree.branch)
  assert.equal(b.worktree.baseCommit, a.ready.head) // origin's tip: phase 1's last push
  assert.equal(b.mr.adopted.iid, 7)
  assert.equal(b.mr.url, MR_URL)
  assert.equal(b.base, undefined)
  assert.equal(t.fake.calls.filter((c) => c.includes('create')).length, creates) // no createDraft
  assert.ok(!/chore: start/.test((await git(real, b.worktree.path, ['log', '--format=%s', `${a.ready.head}..HEAD`])).stdout))
  assert.equal(t.store.get(a.id).worktree.removed, true)
  assert.ok(!existsSync(a.worktree.path))
  assert.equal((await git(real, t.bare, ['rev-parse', a.worktree.branch])).stdout.trim(), b.ready.head) // phase 2 landed on the same branch
  // the review brief: only the new spec, the diff from the adopted tip
  const review = t.fake.prompts.filter((p) => p.role === 'reviewer').at(-1).text
  assert.match(review, /PHASE-2-MARK/)
  assert.doesNotMatch(review, /PHASE-1-MARK/)
  assert.ok(review.includes(`git diff ${a.ready.head}`))
  // the description: phase 1's text byte for byte, then one block for phase 2 with markers keyed by its run id
  assert.ok(t.fake.desc.startsWith(phase1Body), t.fake.desc)
  assert.deepEqual(keyedBlocks(t.fake.desc), [b.id])
  assert.equal((t.fake.desc.match(/<!-- ardhan:end /g) ?? []).length, 1)
  assert.ok(!t.fake.desc.includes('<!-- ardhan:begin -->'))
  assert.match(blockOf(t.fake.desc, b.id), /## Summary\n\nPHASE-2-MARK/)
  assert.doesNotMatch(blockOf(t.fake.desc, b.id), /## Tests/) // the draft form: ship writes the full one
})

// A regression test that fails on main (a = 1) and passes once phase 1's fix is in (a = 2)
const REG_FILE = 'reg.test.mjs'
const REG_BODY = `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('a is 2', () => assert.match(readFileSync(new URL('./app.js', import.meta.url), 'utf8'), /a = 2/))\n`
const withReg = (n) => `${phaseSpec(n)}## Regression test\n- Files: ${REG_FILE}\n- Command: node --test ${REG_FILE}\n`
/** A run that continues `of` with a given spec text. */
const continuing = (t, n, of, text) => t.store.save({ ...newRun(t.store, { sessionId: 's', repo: t.dir, goal: `phase ${n}` }), spec: { title: `Phase ${n}`, text }, continues: of }).id

test('run defect: a continued run\'s regression gate uses the first phase\'s base', async () => {
  delete process.env.NODE_TEST_CONTEXT // set by the outer `node --test`: the nested `node --test` of the gate would skip its file
  let n = 1
  const { t, a } = await firstPhase({ onImplement: (cwd) => { writeFileSync(join(cwd, REG_FILE), REG_BODY); writeFileSync(join(cwd, `phase-${n}.js`), `export const p = ${n}\n`) } })
  const firstBase = a.worktree.baseCommit
  n = 2
  const b = await t.engine.execute(continuing(t, 2, t.id, withReg(2)), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.notEqual(b.worktree.baseCommit, firstBase) // phase 2 starts at phase 1's tip: the test passes there
  assert.equal(b.worktree.firstBase, firstBase)
  assert.equal(b.regression.base, firstBase)
  assert.equal(b.regression.ok, true)
  n = 3
  const c = await t.engine.execute(continuing(t, 3, b.id, withReg(3)), {}) // a phase 3 that continues phase 2: the same base
  assert.equal(c.stage, 'ready', JSON.stringify(c.blocked ?? c.notes))
  assert.equal(c.worktree.firstBase, firstBase)
  assert.equal(c.regression.base, firstBase)
  assert.equal(a.worktree.firstBase, undefined) // a run that continues nothing keeps its own base
})

test('run defect: a continued phase whose implementer changes nothing reaches READY', async () => {
  let idle = false
  const { t, a, next } = await firstPhase({ onImplement: (cwd) => { if (!idle) writeFileSync(join(cwd, 'phase-1.js'), 'export const p = 1\n') } })
  idle = true
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(b.ready.head, a.ready.head) // no new commit in this phase
  assert.ok(Object.keys(b.files).includes('phase-1.js'), JSON.stringify(b.files)) // the branch since phase 1's base is what was checked
  assert.ok(t.fake.prompts.filter((p) => p.role === 'reviewer').at(-1).text.includes(`git diff ${a.worktree.baseCommit}`))
})

test('run defect: a continued phase whose implementer stalls and whose repair changes nothing reaches READY', async () => {
  let mode = 'work'
  const { t, a, next } = await firstPhase({ onImplement: (cwd) => (mode === 'work' ? void writeFileSync(join(cwd, 'phase-1.js'), 'export const p = 1\n') : { stalled: true }) })
  mode = 'stall'
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(b.ready.head, a.ready.head)
  assert.ok(!t.fake.prompts.some((p) => p.role === 'debugger')) // the ladder never climbed
  assert.ok(t.fake.prompts.some((p) => p.role === 'repairer')) // the no-op repair did run
  assert.ok(t.fake.prompts.filter((p) => p.role === 'reviewer').at(-1).text.includes(`git diff ${a.worktree.baseCommit}`))
})

const reject = { structured: { ready: false, summary: 'no', criteria: [{ id: 'AC1', met: true, evidence: 'app.js:1' }], findings: [{ severity: 'MAJOR', title: 'wrong value', file: 'app.js', line: 1, detail: 'a must be 3' }] } }

test('run defect: a continued branch verified as it is does not excuse a failure only the adopted tip has', async () => {
  let idle = false
  const { t, a, next } = await firstPhase({ onImplement: (cwd) => { if (!idle) writeFileSync(join(cwd, 'phase-1.js'), 'export const p = 1\n') } })
  // a commit by a human on the branch breaks the check: it passes on phase 1's base and fails on the adopted tip
  const other = mkdtempSync(join(tmpdir(), 'ardhan-other-'))
  await git(real, other, ['clone', '-q', '-b', a.worktree.branch, t.bare, '.'])
  await git(real, other, ['config', 'user.email', 'o@o'])
  await git(real, other, ['config', 'user.name', 'other'])
  writeFileSync(join(other, 'check.mjs'), 'process.exit(1)')
  await git(real, other, ['commit', '-q', '-am', 'break the check'])
  await git(real, other, ['push', '-q', 'origin', a.worktree.branch])
  idle = true
  const b = await t.engine.execute(next(2), {}) // the implementer changes nothing: the branch is verified as it is
  assert.notEqual(b.stage, 'ready', 'READY with a check that fails only since the first base')
  assert.notEqual(b.blocked.reason, 'no_change') // the check ran on the branch as it is (on the base: "the implementer changed nothing")
  assert.match(b.blocked.detail, /Check `unit` fails/) // and its failure is the branch's own: it passes on the first base
  assert.ok(!b.notes.some((n) => /already failing before any change/.test(n.text)), JSON.stringify(b.notes))
})

test('run defect: a continued run saved without firstBase gets it back, in the record, and its old regression verdict is not reused', async () => {
  delete process.env.NODE_TEST_CONTEXT // set by the outer `node --test`: the nested `node --test` of the gate would skip its file
  const { t, a } = await firstPhase({ onImplement: (cwd) => writeFileSync(join(cwd, REG_FILE), REG_BODY) })
  const firstBase = a.worktree.baseCommit
  const b = await t.engine.execute(continuing(t, 2, t.id, withReg(2)), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  // phase 3 was cut off right after its adoption: the worktree is saved, the first base is not, and a verdict gated against the tip is there
  const id = continuing(t, 3, b.id, withReg(3))
  const tip = (await t.engine.worktree(id)).baseCommit
  const legacy = () => t.store.update(id, (x) => { delete x.worktree.firstBase; x.regression = { command: `node --test ${REG_FILE}`, files: [REG_FILE], base: tip, head: tip, ok: true } })
  legacy()
  assert.equal((await t.engine.worktree(id)).firstBase, firstBase) // the folder is there
  assert.equal(t.store.get(id).worktree.firstBase, firstBase)
  legacy()
  rmSync(t.store.get(id).worktree.path, { recursive: true, force: true }) // the folder is gone: the revive path
  assert.equal((await t.engine.worktree(id)).firstBase, firstBase)
  legacy()
  const c = await t.engine.execute(id, {}) // nothing to build: the branch is verified as it is, on the first base
  assert.equal(c.stage, 'ready', JSON.stringify(c.blocked ?? c.notes))
  assert.equal(c.worktree.firstBase, firstBase)
  assert.equal(c.regression.base, firstBase) // gated again: the verdict of the tip is not replayed
})

test('run defect: the once-only as-is verification is spent by the first round: a rejected one, a stall and a no-op repair climb the ladder', async () => {
  let idle = false
  let rejects = 0
  let repairs = 0
  const { t, next } = await firstPhase({
    onImplement: (cwd) => { if (!idle) writeFileSync(join(cwd, 'phase-1.js'), 'export const p = 1\n') },
    onReview: () => (rejects-- > 0 ? reject : undefined),
    onRepair: () => (repairs++ === 0 ? { stalled: true } : undefined),
  })
  idle = true
  rejects = 1
  await t.engine.execute(next(2), {}) // implement (nothing, verified as it is, rejected), repair (stalls), repair (nothing)
  assert.ok(repairs >= 2, `repair rounds: ${repairs}`)
  assert.ok(t.fake.prompts.some((p) => p.role === 'debugger'), 'the no-op repair did not verify as it is again: the ladder climbed')
})

test('run defect: firstBaseOf walks the continues chain: a recorded firstBase wins, else the root\'s baseCommit; a broken or looping chain is safe', async () => {
  const { firstBaseOf } = await import('../src/store.js') // not a static import: on the base this file must still load, so the tests below fail on their own assertions
  const runs = { A: { id: 'A', worktree: { baseCommit: 'a0' } }, B: { id: 'B', continues: 'A', worktree: { baseCommit: 'b0' } }, C: { id: 'C', continues: 'B', worktree: { baseCommit: 'c0', firstBase: 'a0' } }, X: { id: 'X', continues: 'Y' }, Y: { id: 'Y', continues: 'X' }, Z: { id: 'Z', continues: 'gone' } }
  const store = { get: (id) => runs[id] }
  assert.equal(firstBaseOf(store, { id: 'new', continues: 'B' }), 'a0') // two phases back: the root's base
  assert.equal(firstBaseOf(store, { id: 'new', continues: 'C' }), 'a0') // an earlier phase recorded it
  assert.equal(firstBaseOf(store, { id: 'new' }), undefined) // continues nothing
  assert.equal(firstBaseOf(store, { id: 'new', continues: 'X' }), undefined) // a loop ends
  assert.equal(firstBaseOf(store, { id: 'new', continues: 'Z' }), undefined) // the chain's end has no worktree
})

test('a third phase adds a third block and never replaces the second; a shipped phase (worktree already removed) is continued too', async () => {
  const { t, a, next } = await firstPhase()
  const bId = next(2)
  const b = await t.engine.execute(bId, {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  const preview = await t.engine.shipPreview(bId)
  assert.equal((await t.engine.ship(bId, { head: preview.head, preview: preview.id, quote: 'ship it' }, { reviewer: 'rev' })).stage, 'done')
  assert.equal(t.store.get(bId).worktree.removed, undefined) // ship keeps the main worktree while the MR is open
  assert.equal(await t.engine.removeWorktree(bId), true) // removed by hand: nothing to free for the next phase
  assert.equal(t.store.get(bId).worktree.removed, true)
  const blockB = blockOf(t.fake.desc, bId)
  assert.ok(blockB.includes('## Tests')) // ship wrote the full body into this phase's block
  const c = await t.engine.execute(next(3, bId), {})
  assert.equal(c.stage, 'ready', JSON.stringify(c.blocked ?? c.notes))
  assert.equal(c.worktree.branch, a.worktree.branch)
  assert.equal(c.mr.adopted.iid, 7)
  assert.deepEqual(keyedBlocks(t.fake.desc), [bId, c.id])
  assert.ok(t.fake.desc.includes(blockB), 'the second phase\'s block is kept as it was')
  assert.ok(t.fake.desc.startsWith(HUMAN))
  assert.equal(t.fake.calls.filter((x) => x.includes('create')).length, 1)
})

test('a continued run is refused, with no worktree made, while the earlier run runs or its tree is dirty, and for a Base or another Branch line', async () => {
  const { t, a, next } = await firstPhase()
  // 1. the earlier run is running: engine.active, or a live executor with no endedAt
  t.engine.active.set(a.id, new AbortController())
  await refused(t, next(2), new RegExp(`run ${a.id} is still running`))
  t.engine.active.delete(a.id)
  t.store.update(a.id, (x) => { x.executor = { pid: process.pid, at: Date.now() } })
  await refused(t, next(2), new RegExp(`continues ${a.id}, whose worktree .* holds branch ${a.worktree.branch}: run ${a.id} is still running`))
  t.store.update(a.id, (x) => { x.executor = { pid: process.pid, at: Date.now(), endedAt: Date.now() } }) // an ended executor does not count
  // 2. the earlier tree is dirty
  writeFileSync(join(a.worktree.path, 'dirty.txt'), 'x\n')
  await refused(t, next(2), new RegExp(`run .* continues ${a.id}.* uncommitted changes \\(1 path`))
  rmSync(join(a.worktree.path, 'dirty.txt'))
  // 3. a continued run has no base and no other branch
  await refused(t, next(2, a.id, '- Base: develop'), /but its spec sets Base: develop/)
  await refused(t, next(2, a.id, '- Branch: other-branch'), /but its spec sets Branch: other-branch/)
  assert.equal(t.store.get(a.id).worktree.removed, undefined) // nothing was removed by any refusal
  assert.ok(existsSync(a.worktree.path))
  // the same Branch line as the earlier run's is no conflict
  const ok = await t.engine.execute(next(2, a.id, `- Branch: ${a.worktree.branch}`), {})
  assert.equal(ok.stage, 'ready', JSON.stringify(ok.blocked ?? ok.notes))
})

test('a clean earlier worktree with local commits origin lacks: adoption refuses, the commits stay on the branch, no worktree is made', async () => {
  const { t, a, next } = await firstPhase()
  await git(real, a.worktree.path, ['-c', 'user.name=Me', '-c', 'user.email=m@m', 'commit', '--allow-empty', '-q', '-m', 'local only'])
  const local = (await git(real, a.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim()
  const out = await refused(t, next(2), new RegExp(`local branch ${a.worktree.branch} has commits that origin/${a.worktree.branch} lacks`))
  assert.equal(t.store.get(a.id).worktree.removed, undefined) // refused before anything of the earlier run was removed
  assert.ok(existsSync(a.worktree.path))
  assert.equal((await git(real, t.dir, ['rev-parse', `refs/heads/${a.worktree.branch}`])).stdout.trim(), local) // nothing is lost
  assert.equal(out.mr, undefined)
})

/** A team run's task worktree on the earlier run (a stopped team run keeps its task trees). */
async function withTaskTree(t, a) {
  const path = `${a.worktree.path}-t1`
  const branch = `${a.worktree.branch}-t1`
  assert.equal((await git(real, t.dir, ['worktree', 'add', '-q', '-b', branch, path, 'HEAD'])).code, 0)
  t.store.update(a.id, (x) => { x.tasks = [{ id: 'T1', worktree: { path, branch, baseCommit: a.worktree.baseCommit } }] })
  return path
}

test('a stopped team run\'s dirty task worktree stops the continuation; a clean one is left alone (only the branch worktree goes, no force)', async () => {
  const { t, a, next } = await firstPhase()
  const task = await withTaskTree(t, a)
  writeFileSync(join(task, 'partial.js'), 'export const wip = 1\n') // the stopped round's partial work
  await refused(t, next(2), new RegExp(`continues ${a.id}.*${task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} has uncommitted changes \\(1 path`))
  assert.equal(t.store.get(a.id).worktree.removed, undefined)
  assert.ok(existsSync(a.worktree.path) && existsSync(join(task, 'partial.js'))) // nothing was deleted
  rmSync(join(task, 'partial.js'))
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(t.store.get(a.id).worktree.removed, true)
  assert.ok(existsSync(task), 'the task worktree is not removed with --force') // it holds a task branch, not the run branch
  assert.equal(t.store.get(a.id).tasks[0].worktree.removed, undefined)
})

test('a status that cannot be read counts as dirty: the continuation is refused and nothing is removed', async () => {
  const { t, a, next } = await firstPhase()
  const run = t.engine.d.run
  t.engine.d.run = (argv, opts) => (argv.includes('status') && opts?.cwd === a.worktree.path ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: index file corrupt' }) : run(argv, opts))
  await refused(t, next(2), /could not check .* for uncommitted changes \(fatal: index file corrupt\), so nothing was removed/)
  assert.ok(existsSync(a.worktree.path))
  assert.equal(t.store.get(a.id).worktree.removed, undefined)
})

test('removeWorktree safe: a tree that changed after the check is kept, not forced away', async () => {
  const { t, a } = await firstPhase()
  writeFileSync(join(a.worktree.path, 'late.txt'), 'x\n')
  assert.equal(await t.engine.removeWorktree(a.id, { safe: true }), false)
  assert.ok(existsSync(join(a.worktree.path, 'late.txt')))
  assert.equal(t.store.get(a.id).worktree.removed, undefined)
})

test('the earlier run is locked from before its worktree is removed until the new one holds the branch; a locked earlier run refuses', async () => {
  const { t, a, next } = await firstPhase()
  const events = []
  t.engine.d.lockRun = (id) => { events.push(`lock ${id}`); return () => events.push(`release ${id} after ${existsSync(a.worktree.path) ? 'old tree kept' : 'old tree removed'}`) }
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.deepEqual(events, [`lock ${a.id}`, `release ${a.id} after old tree removed`])
  assert.ok(existsSync(b.worktree.path)) // the new worktree existed when the lock was let go: it was released after adoption
  t.store.update(a.id, (x) => { delete x.worktree.removed })
  t.engine.d.lockRun = () => { throw new Error(`run ${a.id} is already running (pid 1)`) }
  await refused(t, next(3, b.id), new RegExp(`continues ${b.id}: run ${a.id} is already running \\(pid 1\\)`))
})

test('a continued run is refused when the MR number no longer reads as the earlier run\'s MR (other project or other branch): nothing is removed or made', async () => {
  const { t, a, next } = await firstPhase()
  const read = t.engine.d.run
  const answers = (patch) => (argv, opts) => (argv[1] === 'api' ? read(argv, opts).then((r) => ({ ...r, stdout: JSON.stringify({ ...JSON.parse(r.stdout), ...patch }) })) : read(argv, opts))
  t.engine.d.run = answers({ web_url: 'https://gitlab.example.com/other/project/-/merge_requests/7' })
  await refused(t, next(2), /now reads as https:\/\/gitlab\.example\.com\/other\/project\/-\/merge_requests\/7/)
  t.engine.d.run = answers({ source_branch: 'someone-elses-branch' })
  await refused(t, next(2), /now reads as .* \(branch someone-elses-branch\)\. Nothing was removed or made/)
  assert.ok(existsSync(a.worktree.path))
  assert.equal(t.store.get(a.id).worktree.removed, undefined)
})

test('an adopted MR\'s description is read and written by its number; an MR whose url changed is not written; a continued block is cut to fit the limit', async () => {
  const { t, next } = await firstPhase()
  const seen = t.fake.calls.length
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  const adoptedCalls = t.fake.calls.slice(seen).filter((c) => c[1] === 'mr' && ['view', 'update'].includes(c[2]))
  assert.ok(adoptedCalls.length > 0 && adoptedCalls.every((c) => c[3] === '7'), JSON.stringify(adoptedCalls)) // `glab mr view 7`, never `glab mr view <branch>`
  // a huge earlier description: this phase's block shrinks so the whole stays within BODY_MAX
  t.fake.desc = `${HUMAN}${'x'.repeat(BODY_MAX - 5_000)}\n`
  t.store.update(b.id, (x) => { delete x.mr.bodyHash })
  const res = await t.engine.writeBody(b.id, 'gitlab', { cwd: b.worktree.path, branch: b.worktree.branch, body: `${'y'.repeat(20_000)}` })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.ok(t.fake.desc.length <= BODY_MAX, t.fake.desc.length)
  assert.match(t.fake.desc, /\[cut: the description is full\]\n<!-- ardhan:end /)
  // no room at all: nothing is written
  t.fake.desc = `${'x'.repeat(BODY_MAX)}\n`
  const before = t.fake.desc
  assert.match((await t.engine.writeBody(b.id, 'gitlab', { cwd: b.worktree.path, branch: b.worktree.branch, body: 'z'.repeat(5_000) })).error, /leaves no room for this phase/)
  assert.equal(t.fake.desc, before)
  // the host answers with another MR's url for that number: not written
  const view = t.engine.d.run
  t.engine.d.run = (argv, opts) => (argv[1] === 'mr' && argv[2] === 'view' ? Promise.resolve({ code: 0, stderr: '', stdout: JSON.stringify({ web_url: 'https://gitlab.example.com/other/-/merge_requests/7', description: '' }) }) : view(argv, opts))
  assert.match((await t.engine.writeBody(b.id, 'gitlab', { cwd: b.worktree.path, branch: b.worktree.branch, body: 'w' })).error, /now reads as https:\/\/gitlab\.example\.com\/other\/-\/merge_requests\/7, not /)
})

// ---------------------------------------------------------------- `- Branch:` frees the worktree of the Ardhan run that holds the branch

/** A run on `- Branch: !7` (not a continuation) whose branch is the one phase 1 left in its worktree. */
const branchRun = (t, next, n = 2) => {
  const id = next(n, undefined, '- Branch: !7')
  t.store.update(id, (x) => { delete x.continues })
  return id
}
const spyRemoves = (t) => {
  const removes = []
  const run = t.engine.d.run
  t.engine.d.run = (argv, opts) => { if (argv.includes('worktree') && argv.includes('remove')) removes.push(argv); return run(argv, opts) }
  return removes
}
/** The marker file Ardhan wrote in the run's worktree git folder. */
const markerOf = async (run) => join((await git(real, run.worktree.path, ['rev-parse', '--path-format=absolute', '--git-dir'])).stdout.trim(), 'ardhan-run')

test('Branch: !N frees the clean worktree an earlier Ardhan run left on that branch, without --force', async () => {
  const { t, a, next } = await firstPhase()
  const removes = spyRemoves(t)
  const b = await t.engine.execute(branchRun(t, next), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(b.worktree.branch, a.worktree.branch)
  assert.equal(t.store.get(a.id).worktree.removed, true)
  assert.ok(!existsSync(a.worktree.path))
  const mine = removes.filter((r) => r.includes(a.worktree.path)) // the baseline worktree is removed too, with force: not this one
  assert.equal(mine.length, 1, JSON.stringify(removes))
  assert.ok(!mine[0].includes('--force'), mine[0].join(' '))
})

test('Branch: !N is refused, with no worktree made and nothing removed, while the holder runs, is locked, is dirty (own or task tree) or has an unreadable status', async () => {
  const { t, a, next } = await firstPhase()
  const keep = () => { assert.ok(existsSync(a.worktree.path)); assert.equal(t.store.get(a.id).worktree.removed, undefined) }
  const held = `worktree .* of run ${a.id} holds branch ${a.worktree.branch}`
  t.engine.active.set(a.id, new AbortController())
  await refused(t, branchRun(t, next), new RegExp(`${held}: run ${a.id} is still running. Stop it \\(ardhan stop ${a.id}\\)`))
  t.engine.active.delete(a.id)
  t.store.update(a.id, (x) => { x.executor = { pid: process.pid, at: Date.now() } })
  await refused(t, branchRun(t, next), new RegExp(`${held}: run ${a.id} is still running`))
  t.store.update(a.id, (x) => { x.executor = { pid: process.pid, at: Date.now(), endedAt: Date.now() } })
  t.engine.d.lockRun = () => { throw new Error(`run ${a.id} is already running (pid 1)`) }
  await refused(t, branchRun(t, next), new RegExp(`${held}: run ${a.id} is already running \\(pid 1\\). Wait or stop it \\(ardhan stop ${a.id}\\)`))
  delete t.engine.d.lockRun
  writeFileSync(join(a.worktree.path, 'dirty.txt'), 'x\n')
  await refused(t, branchRun(t, next), new RegExp(`${held}, and it has uncommitted changes \\(1 path.*ardhan stop ${a.id}`))
  rmSync(join(a.worktree.path, 'dirty.txt'))
  const task = await withTaskTree(t, a)
  writeFileSync(join(task, 'partial.js'), 'export const wip = 1\n')
  await refused(t, branchRun(t, next), new RegExp(`${held}, and ${task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} has uncommitted changes`))
  rmSync(join(task, 'partial.js'))
  const run = t.engine.d.run
  t.engine.d.run = (argv, opts) => (argv.includes('status') && opts?.cwd === a.worktree.path ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: index file corrupt' }) : run(argv, opts))
  await refused(t, branchRun(t, next), /could not check .* for uncommitted changes \(fatal: index file corrupt\), so nothing was removed/)
  keep()
  t.engine.d.run = run
  const ok = await t.engine.execute(branchRun(t, next), {}) // every cause gone: the same run now frees the holder
  assert.equal(ok.stage, 'ready', JSON.stringify(ok.blocked ?? ok.notes))
  assert.equal(t.store.get(a.id).worktree.removed, true)
})

test('a continued run frees the run that holds the branch now (A, B continues A, C continues A: B is freed), not only the run it continues', async () => {
  const { t, a, next } = await firstPhase()
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(t.store.get(a.id).worktree.removed, true) // A freed by B
  assert.ok(existsSync(b.worktree.path))
  const c = await t.engine.execute(next(3, a.id), {})
  assert.equal(c.stage, 'ready', JSON.stringify(c.blocked ?? c.notes))
  assert.equal(c.worktree.branch, a.worktree.branch)
  assert.equal(t.store.get(b.id).worktree.removed, true)
  assert.ok(!existsSync(b.worktree.path))
})

test('Branch: a branch held by a worktree that is no Ardhan run\'s is never touched; git\'s error comes back', async () => {
  const t = await setup({ spec: specWith('- Branch: feature-x'), desc: HUMAN, mr: mrOf() })
  await originBranch(t.bare, 'feature-x')
  await git(real, t.dir, ['fetch', '-q', 'origin', 'feature-x'])
  await git(real, t.dir, ['branch', 'feature-x', 'origin/feature-x'])
  const mine = join(mkdtempSync(join(tmpdir(), 'ardhan-user-wt-')), 'wt')
  assert.equal((await git(real, t.dir, ['worktree', 'add', '-q', mine, 'feature-x'])).code, 0)
  await blockedWith(t, /git worktree add failed: .*feature-x/s)
  assert.ok(existsSync(join(mine, 'feature.js')))
  assert.equal((await git(real, mine, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(), 'feature-x')
})

test('Branch: !N started from another linked checkout of the same clone still frees the holder recorded from the first checkout', async () => {
  const { t, a, next } = await firstPhase()
  const linked = join(mkdtempSync(join(tmpdir(), 'ardhan-linked-')), 'second')
  assert.equal((await git(real, t.dir, ['worktree', 'add', '-q', '-b', 'second-checkout', linked, 'main'])).code, 0)
  const id = branchRun(t, next)
  t.store.update(id, (x) => { x.repo = linked })
  const b = await t.engine.execute(id, {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(b.worktree.branch, a.worktree.branch)
  assert.equal(t.store.get(a.id).worktree.removed, true)
  assert.ok(!existsSync(a.worktree.path))
})

test('Branch: a stale run record does not authorize removing a checkout that carries another run\'s marker', async () => {
  const { t, a, next } = await firstPhase()
  assert.equal((await git(real, t.dir, ['worktree', 'remove', '--force', a.worktree.path])).code, 0) // removed outside Ardhan: the record stays
  assert.equal((await git(real, t.dir, ['worktree', 'add', '-q', a.worktree.path, a.worktree.branch])).code, 0) // made later at the recorded path
  writeFileSync(await markerOf(a), 'A-other')
  await refused(t, branchRun(t, next), new RegExp(`of run ${a.id} holds branch ${a.worktree.branch}, but the worktree at .* carries the marker of run A-other, not ${a.id}.*git worktree remove`, 's'))
  assert.ok(existsSync(a.worktree.path))
  assert.equal(t.store.get(a.id).worktree.removed, undefined)
})

test('Branch: !N frees a holder that has no marker (made before markers), without --force', async () => {
  const { t, a, next } = await firstPhase()
  rmSync(await markerOf(a))
  const removes = spyRemoves(t)
  const b = await t.engine.execute(branchRun(t, next), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(t.store.get(a.id).worktree.removed, true)
  assert.ok(!existsSync(a.worktree.path))
  const mine = removes.filter((r) => r.includes(a.worktree.path))
  assert.equal(mine.length, 1, JSON.stringify(removes))
  assert.ok(!mine[0].includes('--force'), mine[0].join(' '))
})

test('a continued run frees a holder that has no marker (made before markers)', async () => {
  const { t, a, next } = await firstPhase()
  rmSync(await markerOf(a))
  const b = await t.engine.execute(next(2), {})
  assert.equal(b.stage, 'ready', JSON.stringify(b.blocked ?? b.notes))
  assert.equal(t.store.get(a.id).worktree.removed, true)
  assert.ok(!existsSync(a.worktree.path))
})

test('Branch: a holder whose folder is gone is locked before its record is pruned: a locked holder refuses and is not pruned', async () => {
  const { t, a, next } = await firstPhase()
  rmSync(a.worktree.path, { recursive: true, force: true })
  t.engine.d.lockRun = () => { throw new Error(`run ${a.id} is already running (pid 1)`) }
  await refused(t, branchRun(t, next), new RegExp(`run ${a.id} is already running \\(pid 1\\). Wait or stop it \\(ardhan stop ${a.id}\\)`))
  assert.match((await git(real, t.dir, ['worktree', 'list', '--porcelain'])).stdout, new RegExp(a.worktree.branch)) // still listed: not pruned
  t.engine.active.set(a.id, new AbortController())
  await refused(t, branchRun(t, next), /is still running/)
  assert.match((await git(real, t.dir, ['worktree', 'list', '--porcelain'])).stdout, new RegExp(a.worktree.branch))
  t.engine.active.delete(a.id)
  delete t.engine.d.lockRun
  const ok = await t.engine.execute(branchRun(t, next), {}) // unlocked: the missing folder is pruned and the branch adopted
  assert.equal(ok.stage, 'ready', JSON.stringify(ok.blocked ?? ok.notes))
})

test('Branch: a commit the holder makes after the ahead check (before its lock is taken) is never dropped: refused, holder kept', async () => {
  const { t, a, next } = await firstPhase()
  await pushOther(t.bare, a.worktree.branch) // origin is ahead: the local branch is behind and would be moved to origin's tip
  t.engine.d.lockRun = () => { // the lock is taken after the ahead check: the holder commits now
    writeFileSync(join(a.worktree.path, 'late.js'), 'export const late = 1\n')
    execFileSync('git', ['add', '-A'], { cwd: a.worktree.path })
    execFileSync('git', ['commit', '-q', '-m', 'late work'], { cwd: a.worktree.path })
    return () => {}
  }
  await refused(t, branchRun(t, next), /the branch moved from \w+ to \w+ while checking, so nothing was removed/)
  assert.ok(existsSync(a.worktree.path))
  assert.equal(t.store.get(a.id).worktree.removed, undefined)
  const held = (await git(real, a.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim()
  assert.equal((await git(real, t.dir, ['rev-parse', `refs/heads/${a.worktree.branch}`])).stdout.trim(), held)
})

test('a trailing ## Real test section changes no parse result; the sha hashes the full text and the draft MR body carries it', async () => {
  const { parseCriteria } = await import('../src/store.js')
  const { parseTasks } = await import('../src/team.js')
  const { mrBody } = await import('../src/forge.js')
  const { sha256 } = await import('../src/engine.js')
  const real = '## Real test\n### Set a\n- AC1 · HTTP · input: PUT /a 2 · expected: 200 and a is 2\n'
  const tasks = '## Tasks\n### T1: Set a\n- Files: app.js\n- Done when: a is 2\n'
  for (const tail of [tasks, '']) {
    const plain = `${specWith('- Base: feature-x')}${tail}`
    const full = `${plain}${real}`
    assert.deepEqual(parseCriteria(full), parseCriteria(plain))
    assert.deepEqual(parseTasks(full), parseTasks(plain))
    assert.equal(parseBase(full), 'feature-x')
    assert.equal(parseBranch(full), parseBranch(plain))
    assert.notEqual(sha256(full), sha256(plain))
    assert.equal(sha256(full), createHash('sha256').update(full).digest('hex'))
    const body = mrBody({ id: 'A-x', goal: 'g', stage: 'approve', spec: { title: 'Set a', text: full, sha256: sha256(full) } })
    assert.doesNotMatch(body, /Full spec|## Real test|AC1 · HTTP/) // the draft carries no spec text: the Real test block never reaches the MR
  }
  assert.equal(parseTasks(`${specWith()}${tasks}${real}`).length, 1)
})

// --- a bad Base or Branch is refused where the spec is made, before the user is asked ---

const BAD_REFS = ['#27', '-x', 'a..b', 'x.lock', 'feat/', 'feat//x', '.hidden', '`feat/x', '!', '!abc']
const GOOD_REFS = ['feature-x', 'feat/x', '!7', '`!12`', 'release/1.0.1', 'a.lockb']

/** An Engine whose planner answers `text`, over a fresh repo and home. */
async function planner(text) {
  const { dir } = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const store = new Store()
  const subagents = { async startActivation() { return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] }), dispose: async () => {} } } }
  const engine = new Engine({ run: real, store, subagents, roles: () => resolveRoles(catalog) })
  return { dir, store, engine, id: store.save(newRun(store, { sessionId: 's', repo: dir, goal: 'set a' })).id }
}

test('checkSpecRefs table', () => {
  for (const key of ['Base', 'Branch']) {
    for (const bad of BAD_REFS) {
      const shown = JSON.stringify(bad)
      assert.throws(() => checkSpecRefs(specWith(`- ${key}: ${bad}`)), (e) => e.message.includes(`${key} ${shown}`) && e.message.includes('!N'), `${key}: ${bad}`)
    }
    for (const good of GOOD_REFS) assert.doesNotThrow(() => checkSpecRefs(specWith(`- ${key}: ${good}`)), `${key}: ${good}`)
  }
  assert.doesNotThrow(() => checkSpecRefs(specWith('- Base: origin/develop')))
  assert.doesNotThrow(() => checkSpecRefs(specWith()))
  assert.doesNotThrow(() => checkSpecRefs('## Approach\n- Branch: #27\n')) // outside ## Scope it is not a ref line
  assert.doesNotThrow(() => checkSpecRefs(undefined))
  assert.throws(() => checkSpecRefs(specWith('- Base: #1', '- Branch: a..b')), /Base "#1"[^]*Branch "a\.\.b"/) // one error lists every bad line
  assert.throws(() => checkSpecRefs(specWith('- Branch: #27')), /write !27, not #27/)
})

test('isBranchName: git ref rules inside the safe characters', () => {
  for (const ok of ['main', 'feat/x', 'a.b', 'release/1.0', 'a_b-c']) assert.equal(isBranchName(ok), true, ok)
  for (const bad of ['', '/x', 'x/', 'x.', '.', 'a/.b', 'a.lock/b', 'a b', 'a:b', undefined, 7]) assert.equal(isBranchName(bad), false, String(bad))
})

test('plan refuses a Branch or Base value that is not a git ref', async () => {
  for (const key of ['Branch', 'Base']) {
    const t = await planner(specWith(`- ${key}: #27`))
    await assert.rejects(t.engine.plan(t.id, null, undefined), (e) => e.message.includes(`${key} "#27"`) && e.message.includes('a branch name as it is on origin, or !N') && e.message.includes('!27 also for a GitHub PR'))
    const r = t.store.get(t.id)
    assert.equal(r.stage, 'cancelled') // a failed plan ends the run
    assert.ok(!r.spec && !r.worktree)
  }
})

test('plan accepts branch names, !N, a backticked !N, origin/develop and a spec with no Base or Branch', async () => {
  for (const scope of [['- Branch: feature-x'], ['- Branch: feat/x'], ['- Branch: !7'], ['- Branch: `!12`'], ['- Base: origin/develop'], ['- Base: !7'], []]) {
    const t = await planner(specWith(...scope))
    const out = await t.engine.plan(t.id, null, undefined)
    assert.equal(out.stage, 'approve', scope.join())
  }
})

test('the --spec-file path refuses a bad Branch or Base and does not reach approve; a good one does', async () => {
  const { dir } = await makeRepo()
  clearHostEnv()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-clihome-'))
  writeFileSync(join(process.env.ARDHAN_HOME, 'config.json'), JSON.stringify({ host: 'terminal', catalog, exe: { hermes: NO_HERMES } }))
  const file = join(mkdtempSync(join(tmpdir(), 'ardhan-spec-')), 'spec.md')
  const stages = () => new Store().list(Infinity).map((r) => r.stage)
  writeFileSync(file, specWith('- Branch: #27'))
  await assert.rejects(main(['plan', '--repo', dir, '--spec-file', file, 'x'], () => {}), (e) => e.message.includes('Branch "#27"') && e.message.includes('!27'))
  assert.ok(!stages().includes('approve'))
  writeFileSync(file, specWith('- Base: feat/x..y'))
  await assert.rejects(main(['plan', '--repo', dir, '--spec-file', file, 'x'], () => {}), /Base "feat\/x\.\.y"/)
  assert.deepEqual(stages(), []) // a refused file makes no run
  writeFileSync(file, specWith('- Branch: !27'))
  assert.equal(await main(['plan', '--repo', dir, '--spec-file', file, 'x'], () => {}), 0)
  assert.ok(stages().includes('approve'))
})

// --- `## Regression test`: read from the spec, refused at plan time when it cannot be run ---

const reg = (...lines) => `${specWith()}## Regression test\n${lines.map((l) => `${l}\n`).join('')}## Risks\nnone\n`
const SUM = ['- Files: test/sum.test.mjs', '- Command: node --test test/sum.test.mjs']

test('regressionTest reads Files and Command; null without the section; fences and other headings do not count', () => {
  assert.deepEqual(regressionTest(reg(...SUM)), { files: ['test/sum.test.mjs'], command: 'node --test test/sum.test.mjs' })
  assert.deepEqual(regressionTest(reg('- Files: `a.test.js`, b/c.test.js ,d.test.js', '- Command: `npm test -- a`')), { files: ['a.test.js', 'b/c.test.js', 'd.test.js'], command: 'npm test -- a' })
  assert.deepEqual(regressionTest(reg('- Command: x')), { files: [], command: 'x' })
  assert.equal(regressionTest(specWith()), null)
  assert.equal(regressionTest(undefined), null)
  assert.equal(regressionTest(`${specWith()}## Regression test examples\n${SUM.join('\n')}\n`), null)
  assert.equal(regressionTest(`${specWith()}\`\`\`\n## Regression test\n${SUM.join('\n')}\n\`\`\`\n`), null)
  assert.equal(regressionTest(`${specWith()}## Regression test\n## Risks\n${SUM.join('\n')}\n`).command, '') // the lines after the next heading are not its own
})

test('checkRegressionSection: a bad section is refused and the error names the bad line', () => {
  const bad = [
    [reg('- Files: test/a.test.mjs'), /no "- Command:/],
    [reg('- Command: node --test'), /no "- Files:/],
    [reg(), /no "- Command:[^]*no "- Files:/],
    [reg('- Files: /etc/x.test.mjs', '- Command: x'), /"- Files: \/etc\/x\.test\.mjs": "\/etc\/x\.test\.mjs" is not a file path inside the repo/],
    [reg('- Files: ../x.test.mjs', '- Command: x'), /"\.\.\/x\.test\.mjs" is not a file path/],
    [reg('- Files: test/../../x.test.mjs', '- Command: x'), /not a file path/],
    [reg('- Files: ok.test.mjs, C:\\x.test.mjs', '- Command: x'), /"C:\\\\x\.test\.mjs" is not a file path/],
    [reg('- Files: test/', '- Command: x'), /"test\/" is not a file path/],
    [reg('- Files: ok.test.mjs, ~/x.test.mjs', '- Command: x'), /"~\/x\.test\.mjs" is not a file path/],
  ]
  for (const [spec, re] of bad) assert.throws(() => checkRegressionSection(spec), re, spec)
  for (const ok of [reg(...SUM), specWith(), undefined, reg('- Files: `a.test.js`, src/b.test.js', '- Command: pytest a.test.js')]) assert.doesNotThrow(() => checkRegressionSection(ok))
})

test('regressionText: the words of the reviewer line and the MR line', () => {
  const r = { base: 'a'.repeat(40), head: 'b'.repeat(40) }
  assert.equal(regressionText({ ...r, ok: true }), 'fails on base aaaaaaaaaa, passes on head bbbbbbbbbb')
  assert.equal(regressionText({ ...r, ok: false, reason: 'fails on head bbbbbbbbbb' }), 'fails on head bbbbbbbbbb')
  assert.equal(regressionText({ ...r, ok: null, reason: 'git worktree add failed' }), 'not checked on base (git worktree add failed)')
})

test('plan refuses a Regression test section with no command, no file or a path outside the repo, and accepts a good one', async () => {
  for (const spec of [reg('- Files: test/a.test.mjs'), reg('- Command: x'), reg('- Files: /abs/a.test.mjs', '- Command: x'), reg('- Files: ../a.test.mjs', '- Command: x')]) {
    const t = await planner(spec)
    await assert.rejects(t.engine.plan(t.id, null, undefined), /"## Regression test" section is not usable/)
    const r = t.store.get(t.id)
    assert.equal(r.stage, 'cancelled') // a failed plan ends the run
    assert.ok(!r.spec)
  }
  const t = await planner(reg(...SUM))
  assert.equal((await t.engine.plan(t.id, null, undefined)).stage, 'approve')
})

test('regressionTest: a line "```js" inside a fenced block is text, not a closing fence; a longer or other fence is not closed by a shorter one', () => {
  const tail = ['## Regression test', ...SUM, ''].join('\n')
  for (const fenced of [
    `\`\`\`md\n\`\`\`js\n${tail}\`\`\`\n`, // the inner "```js" does not close the block
    `\`\`\`\n\`\`\`text\n${tail}\`\`\` \n`, // a closing marker may be followed by blanks
    `\`\`\`\`\n\`\`\`\n${tail}\`\`\`\`\n`, // a shorter marker does not close a longer one
    `~~~\n\`\`\`\n${tail}~~~\n`, // another character does not close
  ]) assert.equal(regressionTest(`${specWith()}${fenced}`), null, fenced)
  // a real closing fence (marker only) ends the block: the section after it counts
  assert.deepEqual(regressionTest(`${specWith()}\`\`\`js\ncode\n\`\`\`\n${tail}`), { files: ['test/sum.test.mjs'], command: 'node --test test/sum.test.mjs' })
  // the Real test section reads fences the same way
  const real = '## Real test\n- AC1 · node · input: x · expected: y\n'
  assert.equal(realTestCases(`${specWith()}\`\`\`\n\`\`\`js\n${real}\`\`\`\n`).length, 0)
  assert.equal(realTestCases(`${specWith()}${real}`).length, 1)
})

test('checkRegressionSection: an empty command, even a blank one in backticks, and a .git path are refused with the line named', () => {
  for (const cmd of ['- Command:', '- Command:   ', '- Command: ` `', '- Command: `   `']) {
    assert.throws(() => checkRegressionSection(reg('- Files: a.test.js', cmd)), (e) => e.message.includes('the command is empty') && e.message.includes(JSON.stringify(cmd.trim())), cmd)
    assert.equal(regressionTest(reg('- Files: a.test.js', cmd)).command, '')
  }
  assert.equal(regressionTest(reg('- Files: a.test.js', '- Command: ` x y `')).command, 'x y')
  assert.throws(() => checkRegressionSection(reg('- Files: .git/hooks/pre-commit', '- Command: x')), /"\.git\/hooks\/pre-commit" is not a file path[^]*\.git/)
  assert.throws(() => checkRegressionSection(reg('- Files: ok.test.js, sub/.GIT/config', '- Command: x')), /sub\/\.GIT\/config/)
  assert.doesNotThrow(() => checkRegressionSection(reg('- Files: .github/x.test.js', '- Command: x')))
})

test('checkSpec: the one check of a planner spec and an imported one', () => {
  assert.throws(() => checkSpec(reg('- Files: a.test.js')), /no "- Command:/)
  assert.throws(() => checkSpec(specWith('- Branch: #27')), /Branch "#27"/)
  assert.doesNotThrow(() => checkSpec(reg(...SUM)))
})

test('the --spec-file path refuses a Regression test section with no or a blank command, a bad path, and does not reach approve', async () => {
  const { dir } = await makeRepo()
  clearHostEnv()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-clihome-'))
  writeFileSync(join(process.env.ARDHAN_HOME, 'config.json'), JSON.stringify({ host: 'terminal', catalog, exe: { hermes: NO_HERMES } }))
  const file = join(mkdtempSync(join(tmpdir(), 'ardhan-spec-')), 'spec.md')
  const stages = () => new Store().list(Infinity).map((r) => r.stage)
  for (const [spec, re] of [[reg('- Files: test/a.test.mjs'), /no "- Command:/], [reg('- Files: test/a.test.mjs', '- Command: ` `'), /the command is empty/], [reg('- Files: ../a.test.mjs', '- Command: x'), /not a file path/]]) {
    writeFileSync(file, spec)
    await assert.rejects(main(['plan', '--repo', dir, '--spec-file', file, 'x'], () => {}), re)
    assert.ok(!stages().includes('approve'))
  }
  writeFileSync(file, reg(...SUM))
  assert.equal(await main(['plan', '--repo', dir, '--spec-file', file, 'x'], () => {}), 0)
  assert.ok(stages().includes('approve'))
})
