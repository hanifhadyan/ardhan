import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderMrSection } from '../src/proof-report.js'
import { securityRows } from '../src/security-checks.js'
import { BODY_MAX, tooLong, addAssignee, addReviewer, readBody, createDraft, createMr, currentUser, diffPosition, findPairedMrs, forgeOf, listMyOpenMrs, listOpenMrs, localMediaPaths, localOnlyWarning, markReady, mergeGuide, openMinors, recentReviewers, mrKey, mrBody, mrTitle, newLinesOf, parseMrRef, postReview, projectOf, readMrDiffs, reviewTooLong, spliceSection, NOTE_MAX, readCiStatus, readDiscussions, readMr, sameProject, updateBody } from '../src/forge.js'

// a runner that records its calls and answers with `reply`
const fake = (reply = { code: 0, stdout: '', stderr: '' }) => {
  const calls = []
  const run = async (argv, opts) => { calls.push({ argv, cwd: opts?.cwd }); return typeof reply === 'function' ? reply(argv) : reply }
  return { run, calls }
}
const OPTS = { cwd: '/wt', branch: 'feat/x-abcd', base: 'main', title: 'T', body: 'B' }

test('forgeOf: host of the origin url, null for no origin or another host', () => {
  assert.equal(forgeOf('git@gitlab.example.com:team/app.git'), 'gitlab')
  assert.equal(forgeOf('https://gitlab.com/team/app.git'), 'gitlab')
  assert.equal(forgeOf('git@github.com:me/app.git'), 'github')
  assert.equal(forgeOf('https://github.com/me/app'), 'github')
  assert.equal(forgeOf('https://bitbucket.org/me/app'), null)
  assert.equal(forgeOf('https://git.example.com/github-mirror/gitlab-tools'), null, 'the path does not count')
  assert.equal(forgeOf(''), null)
  assert.equal(forgeOf(undefined), null)
})

test('localOnlyWarning: one line for an origin on an unknown host with no forge setting, naming the file to edit; else null', () => {
  const file = '/h/projects/app.json'
  const w = localOnlyWarning('https://git.corp.example/team/app.git', undefined, file)
  assert.match(w, /^warning: origin \(git\.corp\.example\) is not on a known code host, so this run stays local-only/)
  assert.ok(w.includes(`{"forge": "gitlab"} in ${file}`) && !w.includes('\n'))
  assert.match(localOnlyWarning('git@git.corp.example:team/app.git', '', file), /\(git\.corp\.example\)/)
  assert.ok(!/@|team\/app/.test(w), 'no user or path from the url')
  for (const url of ['git@gitlab.example.com:team/app.git', 'https://gitlab.com/t/a.git', 'https://github.com/me/app', 'git@gitlab-self.corp.io:t/a.git']) assert.equal(localOnlyWarning(url, undefined, file), null, url)
  for (const setting of ['gitlab', 'github']) assert.equal(localOnlyWarning('https://git.corp.example/t/a.git', setting, file), null)
  for (const none of ['', '  ', undefined, null]) assert.equal(localOnlyWarning(none, undefined, file), null, 'no origin, no warning')
})

test('createDraft: glab and gh argv, the url comes back', async () => {
  const gl = fake({ code: 0, stdout: 'Creating draft merge request\nhttps://gitlab.com/t/a/-/merge_requests/7\n', stderr: '' })
  assert.deepEqual(await createDraft(gl.run, 'gitlab', OPTS), { ok: true, url: 'https://gitlab.com/t/a/-/merge_requests/7' })
  assert.deepEqual(gl.calls[0], { cwd: '/wt', argv: ['glab', 'mr', 'create', '--draft', '--source-branch', 'feat/x-abcd', '--target-branch', 'main', '--title', 'T', '--description', 'B', '--yes'] })
  const gh = fake({ code: 0, stdout: 'https://github.com/me/a/pull/3\n', stderr: '' })
  assert.deepEqual(await createDraft(gh.run, 'github', OPTS), { ok: true, url: 'https://github.com/me/a/pull/3' })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'pr', 'create', '--draft', '--head', 'feat/x-abcd', '--base', 'main', '--title', 'T', '--body', 'B'])
})

test('createMr with draft false leaves out --draft; a create that fails but names the MR still gives the url', async () => {
  const gh = fake({ code: 1, stdout: '', stderr: 'a pull request for branch "x" already exists:\nhttps://github.com/me/a/pull/3' })
  assert.deepEqual(await createMr(gh.run, 'github', { ...OPTS, draft: false }), { ok: true, url: 'https://github.com/me/a/pull/3', existing: true })
  assert.ok(!gh.calls[0].argv.includes('--draft'))
  const gl = fake()
  await createMr(gl.run, 'gitlab', { ...OPTS, draft: false })
  assert.ok(!gl.calls[0].argv.includes('--draft'))
})

test('a failed create is not ok just because its error text holds a url', async () => {
  const api = fake({ code: 1, stdout: '', stderr: 'HTTP 401 (https://api.github.com/graphql)' })
  assert.deepEqual(await createDraft(api.run, 'github', OPTS), { ok: false, error: 'HTTP 401 (https://api.github.com/graphql)' })
  // an MR-shaped url without "already exists" is still a failure
  const other = fake({ code: 1, stdout: '', stderr: 'see https://github.com/me/a/pull/3 for details' })
  assert.equal((await createDraft(other.run, 'github', OPTS)).ok, false)
})

test('updateBody and markReady: argv per host', async () => {
  const gl = fake()
  assert.deepEqual(await updateBody(gl.run, 'gitlab', { cwd: '/wt', branch: 'b', body: 'NEW' }), { ok: true })
  assert.deepEqual(await markReady(gl.run, 'gitlab', { cwd: '/wt', branch: 'b' }), { ok: true })
  assert.deepEqual(gl.calls.map((c) => c.argv), [['glab', 'mr', 'update', 'b', '--description', 'NEW'], ['glab', 'mr', 'update', 'b', '--ready']])
  const gh = fake()
  await updateBody(gh.run, 'github', { cwd: '/wt', branch: 'b', body: 'NEW' })
  await markReady(gh.run, 'github', { cwd: '/wt', branch: 'b' })
  assert.deepEqual(gh.calls.map((c) => c.argv), [['gh', 'pr', 'edit', 'b', '--body', 'NEW'], ['gh', 'pr', 'ready', 'b']])
})

test('a failing or throwing runner gives { ok: false, error } and never throws', async () => {
  const bad = fake({ code: 1, stdout: '', stderr: 'HTTP 401: bad token\n' })
  assert.deepEqual(await updateBody(bad.run, 'github', { cwd: '/wt', branch: 'b', body: 'x' }), { ok: false, error: 'HTTP 401: bad token' })
  assert.deepEqual(await createDraft(bad.run, 'gitlab', OPTS), { ok: false, error: 'HTTP 401: bad token' })
  const boom = async () => { throw new Error('spawn glab ENOENT') }
  assert.deepEqual(await markReady(boom, 'gitlab', { cwd: '/wt', branch: 'b' }), { ok: false, error: 'spawn glab ENOENT' })
  assert.deepEqual(await createDraft(boom, 'github', OPTS), { ok: false, error: 'spawn glab ENOENT' })
})

// ---------------------------------------------------------------- mrBody

const SPEC = `# Draft MR

## Goal
Make every run visible while it works.

A second paragraph that stays out of the summary.

## Acceptance criteria
- [ ] AC1: forge module
- [ ] AC2: body

## Tasks
### T1: Forge
- Files: src/forge.js
`
const run = (over = {}) => ({
  id: 'A-1', goal: 'g', stage: 'implement', spec: { title: 'Draft MR', text: SPEC },
  worktree: { branch: 'feat/draft-mr-abcd', path: '/wt', baseCommit: 'base' },
  steps: [{ key: 'implement', label: 'Implement', state: 'done' }, { key: 'implement', label: 'Implement', state: 'running' }],
  criteria: [{ id: 'AC1', text: 'forge module', status: 'done' }, { id: 'AC2', text: 'body', status: 'pending' }],
  tasks: [{ id: 'T1', title: 'Forge', state: 'merged', depends: [] }, { id: 'T2', title: 'Engine', state: 'pending', depends: ['T1', 'T3'] }, { id: 'T3', title: 'Texts', state: 'running', depends: [] }],
  verified: { head: 'abcdef0123456789' },
  checkCommands: [{ name: 'unit', command: 'npm run test' }],
  history: [], ...over,
})

test('Closes names the project of the ticket url, so a ticket of another project is not confused with this repo\'s issue', () => {
  const closes = (ticket, opts) => /^Closes .*$/m.exec(mrBody(run({ ticket, tasks: [] }), opts))?.[0]
  const gl = { kind: 'gitlab', number: 12, url: 'https://gitlab.example.com/team/sub/app/-/issues/12' }
  assert.equal(closes(gl), 'Closes team/sub/app#12')
  assert.equal(closes(gl, { final: true }), 'Closes team/sub/app#12')
  assert.equal(closes({ kind: 'github', number: 5, url: 'https://github.com/me/other/issues/5' }), 'Closes me/other#5')
  assert.equal(closes({ ...gl, closes: false }), undefined, 'a ticket of another forge than the MR: nothing')
  assert.equal(closes({ ...gl, url: 'https://evil.example.com/x' }), undefined, 'a url that is not an issue: nothing')
  assert.equal(closes({ kind: 'trello', ref: 'aBcD1234', url: 'https://trello.com/c/aBcD1234' }), undefined)
})


const SPEC_RICH = `${SPEC.replace('## Tasks', '## Approach\n- Build the body from the run record, not from the spec text.\n- A second bullet that stays out.\n\n## Tasks')}`

test('draft body: only Summary and To-do, in that order, no status, no continue block, no full spec', () => {
  const b = mrBody(run({ ticket: 42, spec: { title: 'Draft MR', text: SPEC_RICH } }))
  assert.ok(b.startsWith('## Summary\n\n'), b)
  assert.deepEqual(b.match(/^## .*$/gm), ['## Summary', '## To-do'])
  assert.ok(!/Status|How to continue|Full spec|<details>|Owner:|Acceptance criteria/.test(b), b)
  assert.match(b, /Make every run visible while it works\.\n\nCloses #42/)
  assert.ok(!b.includes('second paragraph') && !b.includes('Build the body') && !b.includes('A second bullet'), 'no Approach bullet, even when the spec has ## Approach')
})

test('draft summary: the goal paragraph is at most 3 lines, with or without an Approach (it never adds a bullet)', () => {
  const goal = 'l1\nl2\nl3\nl4'
  const withApproach = mrBody(run({ spec: { title: 't', text: `# t\n\n## Goal\n${goal}\n\n## Approach\n- first why\n- second\n` }, tasks: [], criteria: [] }))
  assert.equal(withApproach, '## Summary\n\nl1\nl2\nl3')
  const plain = mrBody(run({ spec: { title: 't', text: `# t\n\n## Goal\n${goal}\n` }, tasks: [], criteria: [] }))
  assert.equal(plain, '## Summary\n\nl1\nl2\nl3')
  // a run with no spec at all (skip_plan) falls back to the goal text
  assert.equal(mrBody(run({ spec: undefined, goal: 'just do it', tasks: [], criteria: [] })), '## Summary\n\njust do it')
})

test('draft summary: the ticket link comes before the Closes line, Related last', () => {
  const t = { kind: 'gitlab', number: 12, url: 'https://gitlab.example.com/team/app/-/issues/12' }
  const b = mrBody(run({ ticket: t, tasks: [], criteria: [] }), { related: ['https://gitlab.example.com/g/p/-/merge_requests/2'] })
  assert.match(b, /\n\nTicket: https:\/\/gitlab\.example\.com\/team\/app\/-\/issues\/12\n\nCloses team\/app#12\n\nRelated: https:\/\/gitlab\.example\.com\/g\/p\/-\/merge_requests\/2$/)
  assert.ok(!mrBody(run({ ticket: { title: 'x', url: 'javascript:alert(1)' }, tasks: [], criteria: [] })).includes('Ticket:'), 'an url that is not http(s) is no link')
})

test('draft body: To-do has one item per task, [x] when merged, each naming its changed files', () => {
  const tasks = [
    { id: 'T1', title: 'Forge', state: 'merged', files: { 'src/forge.js': { lines: 5 }, 'test/forge.test.mjs': { lines: 9 } } },
    { id: 'T2', title: 'Engine', state: 'running' },
  ]
  const b = mrBody(run({ tasks }))
  assert.match(b, /## To-do\n\n- \[x\] T1 Forge · `src\/forge\.js`, `test\/forge\.test\.mjs`\n- \[ \] T2 Engine$/)
  assert.ok(!b.includes('AC1'), 'tasks win over criteria')
})

test('draft body: a task that has not run yet (the spec\'s planned files as a list) names no files', () => {
  const b = mrBody(run({ tasks: [{ id: 'T1', title: 'Forge', state: 'pending', files: ['src/forge.js'] }] }))
  assert.match(b, /## To-do\n\n- \[ \] T1 Forge$/)
})

test('draft body: without tasks the To-do lists the criteria; a criterion names the changed files its evidence cites', () => {
  const criteria = [
    { id: 'AC1', text: 'forge module', status: 'done', evidence: 'src/forge.js:12 builds it; test/forge.test.mjs covers it' },
    { id: 'AC2', text: 'body', status: 'pending', evidence: 'src/other.js is not part of this change' },
    { id: 'AC3', text: 'tests only', status: 'done', evidence: 'test/x.test.mjs only' },
  ]
  const files = { 'src/forge.js': { lines: 3 }, 'test/forge.test.mjs': { lines: 4 } }
  const b = mrBody(run({ tasks: [], criteria, files }))
  assert.match(b, /## To-do\n\n- \[x\] AC1 forge module · `src\/forge\.js`, `test\/forge\.test\.mjs`\n- \[ \] AC2 body\n- \[x\] AC3 tests only$/)
})

test('draft body: no tasks and no criteria leaves the To-do out', () => {
  const b = mrBody(run({ tasks: [], criteria: [] }))
  assert.ok(!b.includes('## To-do'))
  assert.equal(mrBody(run({ tasks: undefined, criteria: undefined })).includes('## To-do'), false)
})

const todoLines = (b) => (b.split('## To-do\n\n')[1]?.split(/\n\n## /)[0] ?? '').split('\n').filter(Boolean)
const ALPHA = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'

test('To-do title: a long criterion is cut at the last space, with "…", in the draft and the final body; the first sentence only, no trailing "."', () => {
  const criteria = [{ id: 'AC1', text: `${ALPHA}. A second sentence stays out.`, status: 'pending' }, { id: 'AC2', text: 'short one.', status: 'done' }]
  for (const opts of [undefined, { final: true }]) {
    const lines = todoLines(mrBody(done({ tasks: [], criteria }), opts))
    assert.deepEqual(lines, ['- [ ] AC1 alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi…', '- [x] AC2 short one'])
    assert.ok(lines[0].length - '- [ ] '.length <= 90, 'the title, with its "…", is at most 90 characters')
  }
  // 'AC1 alpha … omicron pi rho' is 91 characters: one over, so "rho" goes
  assert.equal('AC1 alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho'.length, 91)
})

test('To-do title: a task title is cut the same way; trailing , ; : go; a cut never leaves an unclosed backtick', () => {
  const t = (title) => todoLines(mrBody(run({ tasks: [{ id: 'T1', title, state: 'pending' }] })))[0]
  const w = 'w'.repeat(40)
  const x = 'x'.repeat(40)
  for (const p of [',', ';', ':']) assert.equal(t(`${w} ${x}${p} ${'z'.repeat(20)}`), `- [ ] T1 ${w} ${x}…`, `a "${p}" before the cut is dropped`)
  assert.equal(t(`${'w'.repeat(80)} \`a b c\` d`), `- [ ] T1 ${'w'.repeat(80)}…`, 'the half-open code span is dropped whole')
  assert.equal(t('w'.repeat(200)), '- [ ] T1…', 'one huge word: only the id stays')
})

test('To-do title: a first sentence that ends with : ; or , loses it too when it is not cut', () => {
  const t = (text) => todoLines(mrBody(run({ criteria: [{ id: 'AC6', text, status: 'pending' }], tasks: [] })))[0]
  assert.equal(t('`recentReviewers` never counts:'), '- [ ] AC6 `recentReviewers` never counts')
  assert.equal(t('`recentReviewers` never counts:\n  - logins ending in bot'), '- [ ] AC6 `recentReviewers` never counts: - logins ending in bot', 'a ":" inside the sentence stays')
  assert.equal(t('Do the first;'), '- [ ] AC6 Do the first')
  assert.equal(t('Do the first,'), '- [ ] AC6 Do the first')
  assert.equal(t('Do the first:. Then more.'), '- [ ] AC6 Do the first')
  assert.equal(todoLines(mrBody(run({ tasks: [{ id: 'T1', title: 'Add the flag:', state: 'pending' }] })))[0], '- [ ] T1 Add the flag')
})

test('To-do title: a "." or "!" inside a code span does not end the sentence, and a cut never lands inside a code span (single or multi-backtick)', () => {
  const t = (text) => todoLines(mrBody(run({ criteria: [{ id: 'AC1', text, status: 'pending' }], tasks: [] })))[0]
  assert.equal(t('Show `Done. Retry now` in the UI. Keep the dialog open.'), '- [ ] AC1 Show `Done. Retry now` in the UI')
  assert.equal(t('Show ``a! b`` then stop. More.'), '- [ ] AC1 Show ``a! b`` then stop')
  // the cut would fall inside a two-backtick span that holds a single backtick: the whole span goes
  assert.equal(t(`${'w'.repeat(60)} \`\`code with \` tick and many more words here\`\` end`), `- [ ] AC1 ${'w'.repeat(60)}…`)
  // a closed span before the cut stays whole, even with an odd number of backticks inside it
  const kept = t(`\`\`a\`b\`\` ${'x '.repeat(60)}`)
  assert.ok(kept.startsWith('- [ ] AC1 ``a`b`` x x') && kept.endsWith('…') && kept.length - '- [ ] '.length <= 90, kept)
})

test('To-do title: id and text of 90 characters stay whole; 91 are cut, and the cut title with its "…" is at most 90', () => {
  const t = (n) => todoLines(mrBody(run({ tasks: [{ id: 'T1', title: `${'a'.repeat(40)} ${'b'.repeat(n)}`, state: 'pending' }] })))[0]
  assert.equal(t(46), `- [ ] T1 ${'a'.repeat(40)} ${'b'.repeat(46)}`) // 'T1 ' + 87 = 90
  assert.equal(t(47), `- [ ] T1 ${'a'.repeat(40)}…`)
  // the last word ends exactly at the 89th character: it stays, and the "…" is the 90th
  const edge = todoLines(mrBody(run({ tasks: [{ id: 'T1', title: `${'a'.repeat(40)} ${'b'.repeat(45)} cc`, state: 'pending' }] })))[0]
  assert.equal(edge, `- [ ] T1 ${'a'.repeat(40)} ${'b'.repeat(45)}…`)
  assert.equal(edge.length - '- [ ] '.length, 90)
})

test('To-do files: a " · " suffix after the title; no suffix and no ": `" without files', () => {
  const files = { 'a.js': { lines: 1 }, 'b.js': { lines: 2 } }
  const b = mrBody(run({ tasks: [{ id: 'T1', title: 'Forge', state: 'merged', files }, { id: 'T2', title: 'Engine', state: 'pending' }, { id: 'T3', title: 'Texts', state: 'running', files: {} }] }))
  assert.deepEqual(todoLines(b), ['- [x] T1 Forge · `a.js`, `b.js`', '- [ ] T2 Engine', '- [ ] T3 Texts'])
  assert.ok(!b.includes(': `'))
  assert.equal(todoLines(mrBody(run({ tasks: [{ id: 'T1', title: 'A task. Then more words.', state: 'pending', files }] })))[0], '- [ ] T1 A task · `a.js`, `b.js`')
})

test('draft body: no ticket number, no Closes', () => {
  assert.ok(!mrBody(run({ ticket: { title: 'no number' } })).includes('Closes'))
  assert.equal(mrBody(run({ ticket: '#7', tasks: [] })).includes('Closes #7'), true)
})

test('draft body is cut to 60000 chars; the spec text never enters it', () => {
  const huge = Array.from({ length: 4000 }, (_, i) => ({ id: `T${i}`, title: 'x'.repeat(20), state: 'pending' }))
  const b = mrBody(run({ tasks: huge }))
  assert.ok(b.length <= BODY_MAX && b.length > BODY_MAX - 200, `length ${b.length}`)
  assert.ok(!mrBody(run({ spec: { title: 't', text: `${SPEC}\n${'x'.repeat(70_000)}` } })).includes('xxxxx'))
})

const STAT = ` src/forge.js          | 120 ++++++++++
 src/engine.js         |  30 +--
 test/forge.test.mjs   |  80 +++++
 README.md             |   4 +-
 assets/logo.png       | Bin 0 -> 512 bytes
 5 files changed, 234 insertions(+), 6 deletions(-)
`
const done = (over = {}) => run({
  stage: 'ready', ready: { head: 'feedface99887766' }, verified: undefined,
  checks: { unit: { status: 'PASS' }, lint: { status: 'FAIL' }, build: { status: 'SKIP' } },
  baseFailures: { lint: { fp: 'x', names: [] } },
  history: [{ round: 1, review: 'Guard is sound; one edge left.', findings: [{ severity: 'MINOR', title: 'name is vague', file: 'src/a.js' }, { severity: 'MAJOR', title: 'old', file: 'b' }] }],
  shipPreview: { stat: STAT }, ...over,
})

const SPEC_FULL = `# Final
## Goal
Make every run visible while it works.

## Acceptance criteria
- [ ] AC1: forge module

## Scope
- In:
  - src/forge.js
- Out:
  - \`proof\` / \`proof-preview\`.
  - Uploading media from Ardhan.

## Approach
- Build the body from the run record.

## Risks
- Interpretation: the Approach bullet is the why.
- A config change: the home file now merges the mr block key by key.
- Needs a DB migration of the shipped table.
- Rollback: revert the commit.
- Style: nothing to see here.
`
const PROOF = '## Real test proof\n\nRun A-1 · MR <https://x.example/mr/1> · head abc · 2026-11-26\n\n![shot](\nhttps://cdn.example/shot.png\n)\n'

test('final body: summary, to-do, before merge, what changed, reviewer guide, tests, proof, risk, out of scope - in that order', () => {
  const b = mrBody(done({ ticket: 5, spec: { title: 'Final', text: SPEC_FULL } }), { final: true, proof: PROOF })
  assert.deepEqual(b.match(/^## .*$/gm), ['## Summary', '## To-do', '## Before merge', '## What changed', '## Reviewer guide', '## Tests', '## Real test proof', '## Risk and rollback', '## Out of scope'])
  assert.match(b, /Closes #5/)
  assert.match(b, /- \[ \] `lint` fails on the base commit too/)
  assert.match(b, /- `src\/`: 2 files, 150 lines changed\n- `test\/`: 1 file, 80 lines changed\n- `\(root\)`: 1 file, 4 lines changed\n- `assets\/`: 1 file, 0 lines changed/)
  assert.match(b, /\| Check \| Result \| Commit \| vs base \|\n\|---\|---\|---\|---\|\n\| unit \| pass \| `feedface` \|  \|\n\| lint \| fail \| `feedface` \| fails on base too \|\n\| build \| skipped \| `feedface` \|  \|/)
  assert.match(b, /## Reviewer guide\n\nGuard is sound; one edge left\.\n\n- name is vague \(`src\/a\.js`\)\n\n## Tests/)
  assert.ok(!b.includes('Full spec') && !b.includes('How to continue') && !b.includes('Owner:'), 'no draft-only parts')
  assert.ok(!/repair|round|implementer reported/i.test(b), 'no process voice')
})

test('final body: one Regression test line under ## Tests (passes, fails, not checked); none without run.regression; never in the draft', () => {
  const [a, b] = ['a'.repeat(40), 'feedface99887766'] // the run's head (done())
  const line = (regression) => mrBody(done({ regression }), { final: true, proof: PROOF })
  assert.match(line({ ok: true, base: a, head: b }), /\| build \| skipped \| `feedface` \|  \|\n\nRegression test: fails on base aaaaaaaaaa, passes on head feedface99\n\n## Real test proof/)
  assert.match(line({ ok: false, base: a, head: b, reason: 'fails on head feedface99' }), /\nRegression test: fails on head feedface99\n/)
  assert.match(line({ ok: false, base: a, head: b, reason: `passes on base ${a.slice(0, 10)}: it does not reproduce the bug` }), /\nRegression test: passes on base aaaaaaaaaa: it does not reproduce the bug\n/)
  assert.match(line({ ok: null, base: a, head: b, reason: 'git worktree add failed' }), /\nRegression test: not checked on base \(git worktree add failed\)\n/)
  const withIt = line({ ok: true, base: a, head: b })
  assert.equal(withIt.match(/Regression test/g).length, 1)
  assert.equal(withIt.match(/^## Tests$/gm).length, 1)
  assert.ok(!mrBody(done(), { final: true, proof: PROOF }).includes('Regression test'))
  assert.ok(!mrBody(done({ regression: { ok: true, base: a, head: b } })).includes('Regression test'), 'the draft body has none')
  // no check at all: the section is the line alone
  const only = mrBody(done({ checks: {}, regression: { ok: true, base: a, head: b } }), { final: true, proof: PROOF })
  assert.match(only, /## Tests\nRegression test: fails on base aaaaaaaaaa, passes on head feedface99\n\n## Real test proof/)
  // a verdict about another commit than the one that ships is not vouched for
  assert.match(line({ ok: true, base: a, head: 'c'.repeat(40) }), /\nRegression test: not checked on this head feedface99: the test ran on cccccccccc\n/)
  assert.ok(!line({ ok: true, base: a, head: 'c'.repeat(40) }).includes('passes on head'))
  // a reason is one bounded line, and the setup output of a failed checkout is never in it
  const long = line({ ok: null, base: a, head: b, reason: `x\ny ${'z'.repeat(500)}` })
  assert.match(long, /\nRegression test: not checked on base \(x y z+\)\n/)
  assert.ok(long.split('\n').find((l) => l.startsWith('Regression test:')).length < 260)
})

test('mrBody: the Assumptions and Open questions sections never enter the description, draft or final', () => {
  const text = SPEC_FULL.replace('## Scope', '## Assumptions\n- ZEBRA-ASSUMPTION needs a migration and a rollback — source: src/zebra.js:3\n\n## Open questions\n- ZEBRA-QUESTION about env config?\n\n## Scope')
  assert.ok(text.includes('ZEBRA-ASSUMPTION') && text.includes('ZEBRA-QUESTION'))
  for (const b of [mrBody(done({ spec: { title: 'Final', text } })), mrBody(done({ spec: { title: 'Final', text } }), { final: true, proof: PROOF })]) {
    assert.ok(!/ZEBRA|Assumptions|Open questions/.test(b), b)
  }
})

test('final body: Real test proof is the mr-section text, or "Real test: not run" without a proof report', () => {
  const withProof = mrBody(done(), { final: true, proof: PROOF })
  assert.ok(withProof.includes(PROOF.trim()), 'the text as it is')
  assert.equal((withProof.match(/## Real test proof/g) ?? []).length, 1)
  const none = mrBody(done(), { final: true })
  assert.match(none, /## Real test proof\n\nReal test: not run/)
  assert.match(mrBody(done(), { final: true, proof: '  \n' }), /Real test: not run/, 'a blank file is no report')
})

const SECURED = securityRows([], ['dependency check: not checked (a|`b\nc: no answer)'], { 'SEC-SECRET': 2 })
const secured = (head, over = {}) => done({ security: { head, base: 'b'.repeat(40), checks: SECURED, reviewer: { head, result: 'not-needed' } }, ...over })
const securityPart = (b) => b.split('## Security checks\n\n')[1]?.split('\n<!-- /ardhan-security -->')[0]

test('final body: the security table follows the tests, one whole line per row, with the line that it proves no security', () => {
  const b = mrBody(secured('feedface99887766'), { final: true, proof: PROOF })
  const headings = b.match(/^## .*$/gm)
  assert.deepEqual(headings.slice(headings.indexOf('## Tests'), headings.indexOf('## Tests') + 3), ['## Tests', '## Security checks', '## Real test proof'])
  const lines = securityPart(b).split('\n')
  assert.deepEqual(lines.slice(0, 3), ['| Check | Result | Proof |', '| --- | --- | --- |', '| No secret in the code (SEC-SECRET) | passed | read the added lines of 2 files since bbbbbbbb, at feedface |'])
  const table = lines.filter((l) => l.startsWith('|'))
  assert.equal(table.length, 8)
  for (const l of table) assert.equal(l.match(/(?<!\\)\|/g).length, 4, l)
  assert.match(table[6], /^\| Safe dependencies \(SEC-DEP\) \| not checked \| a\\\|\\`b c: no answer; since bbbbbbbb, at feedface \|$/)
  assert.equal(lines.at(-1), 'These checks cover known mistakes only and do not prove that the change is secure.')
})

test('final body: a security record of an older commit reads as not checked for the shipped one', () => {
  const rows = securityPart(mrBody(secured('1111111122222222', { ready: { head: 'feedface99887766' } }), { final: true })).split('\n').slice(2, 8)
  assert.equal(rows.length, 6)
  for (const row of rows) assert.match(row, /\| not checked \| last (read|recorded) at 11111111, not at feedface \|$/)
})

test('a later phase of a continued MR replaces the security table and keeps the earlier phase\'s other text', () => {
  const first = `${mrBody(secured('1111111122222222', { ready: { head: '1111111122222222' } }), { final: true, proof: PROOF })}\n\nA human note`
  const next = mrBody(secured('feedface99887766'), { final: true })
  for (const current of [first, first.replaceAll('\n', '\r\n')]) {
    const body = spliceSection(current, next, 'A-2')
    assert.equal(body.match(/## Security checks/g).length, 1)
    assert.ok(!body.includes('at 11111111 |'), body)
    assert.ok(body.includes('at feedface |') && body.includes('A human note') && body.includes('## Real test proof'))
  }
  // a block with no table (a draft checkpoint) takes nothing out
  assert.equal(spliceSection(first, 'phase 2 draft', 'A-2').match(/## Security checks/g).length, 1)
})

test('a run with no security record has the same body as before, and the draft never shows the table', () => {
  const b = mrBody(done(), { final: true, proof: PROOF })
  assert.ok(!b.includes('Security checks'))
  assert.equal(mrBody(done({ security: { head: 'feedface99887766' } }), { final: true, proof: PROOF }), b)
  assert.ok(!mrBody(secured('feedface99887766')).includes('Security checks'))
})

test('final body: Risk and rollback keeps only the Risks bullets about migration, config, env, deploy or rollback', () => {
  const b = mrBody(done({ spec: { title: 'Final', text: SPEC_FULL } }), { final: true })
  const risk = b.split('## Risk and rollback\n\n')[1].split('\n\n## ')[0]
  assert.equal(risk, '- A config change: the home file now merges the mr block key by key.\n- Needs a DB migration of the shipped table.\n- Rollback: revert the commit.')
  // no Risks section, or none that matches: no section
  assert.ok(!mrBody(done({ spec: { title: 't', text: '# t\n## Goal\ng\n' } }), { final: true }).includes('## Risk and rollback'))
  assert.ok(!mrBody(done({ spec: { title: 't', text: '# t\n## Goal\ng\n## Risks\n- Style only.\n- It prevents nothing.\n' } }), { final: true }).includes('## Risk and rollback'))
})

test('final body: Out of scope comes from the spec\'s "- Out:" line and its nested bullets', () => {
  const b = mrBody(done({ spec: { title: 'Final', text: SPEC_FULL } }), { final: true })
  assert.match(b, /## Out of scope\n\n- `proof` \/ `proof-preview`\.\n- Uploading media from Ardhan\.$/)
  const inline = mrBody(done({ spec: { title: 't', text: '# t\n## Goal\ng\n## Scope\n- In: a.js\n- Out: the CLI, the docs\n\n## Approach\n- x\n' } }), { final: true })
  assert.match(inline, /## Out of scope\n\nthe CLI, the docs$/)
  assert.ok(!mrBody(done(), { final: true }).includes('## Out of scope'))
})

test('final body: To-do from tasks or criteria, as in the draft', () => {
  const b = mrBody(done({ tasks: [{ id: 'T1', title: 'Forge', state: 'merged', files: { 'src/forge.js': { lines: 1 } } }] }), { final: true })
  assert.match(b, /## To-do\n\n- \[x\] T1 Forge · `src\/forge\.js`\n\n## Before merge/)
})

// the review text of run A-agent-ardhan-29, as its reviewer stored it
const REVIEW_29 = "Reviewed only this change (a219ed8..HEAD). The diff from 9c75945 also includes merged PR #59. I found no CRITICAL or MAJOR problems. GitLab now waits for the first commit like GitHub, and the first draft carries --draft and the user's login as assignee. The draft body has only Summary and To-do. Ship refuses before any push or write when there is no reviewer or the proof has a local path, then writes the body, adds the reviewer, marks ready, moves the ticket, saves the home config and removes only the task worktrees. Clean checks the MR state before removing a shipped run's worktree. Docs and hosts are updated. I checked every changed function against its test and the callers of currentBody, removeWorktree, publish, ship and the hosts. I could not check the stub real test (CLI with gh/glab stubs) because this review is read-only. Six minor findings: mostly extra scope, plus edge cases in bot filtering, config saving, an edited description, a half-finished ship, and the clean lock."
const guide = (b) => b.split('## Reviewer guide\n\n')[1]?.split(/\n\n## /)[0]

test('Reviewer guide: drops "Reviewed only", "also includes merged PR/MR" and what the reviewer could not run or check; keeps the rest and the MINOR bullets', () => {
  const b = mrBody(done({ history: [{ round: 1, review: REVIEW_29, findings: [{ severity: 'MINOR', title: 'name is vague', file: 'src/a.js' }] }] }), { final: true })
  const kept = REVIEW_29.split('. ').filter((x) => !/^Reviewed only|also includes merged|could not check/.test(x)).join('. ')
  assert.equal(guide(b), `${kept}\n\n- name is vague (\`src/a.js\`)`)
  assert.ok(!/Reviewed only|includes merged|read-only|could not|I ran/.test(guide(b)), guide(b))
  assert.ok(guide(b).startsWith('I found no CRITICAL or MAJOR problems. GitLab now waits'))
  assert.ok(guide(b).includes('Docs and hosts are updated.') && guide(b).includes('Six minor findings'))
})

test('Reviewer guide: lists the open MINORs the engine recorded (reviewedMinor), not the last round\'s findings; a fixed one is absent; an old record falls back', () => {
  const h = (findings) => [{ round: 1, review: 'Fine.', findings: [{ severity: 'MINOR', title: 'open nit', file: 'src/a.js' }, { severity: 'MINOR', title: 'fixed nit', file: 'src/b.js' }] }, { round: 2, review: 'Fine.', findings }]
  const open = { title: 'open nit', file: 'src/a.js', text: '[MINOR] open nit (src/a.js:3). d' }
  // round 1 reported both; the repair fixed one; the follow-up round 2 reported nothing, so the last round alone would list neither
  const b = mrBody(done({ history: h([]), reviewedMinor: [open] }), { final: true })
  assert.equal(guide(b), 'Fine.\n\n- open nit (`src/a.js`)')
  assert.ok(!b.includes('fixed nit'))
  // reviewedMinor [] (all fixed): no bullet, and no fall back to the history
  assert.ok(!mrBody(done({ history: h([{ severity: 'MINOR', title: 'open nit', file: 'src/a.js' }]), reviewedMinor: [] }), { final: true }).includes('open nit'))
  // a record written before reviewedMinor: the last round's MINORs, as before
  assert.equal(guide(mrBody(done({ history: h([{ severity: 'MINOR', title: 'late nit', file: 'src/c.js' }]) }), { final: true })), 'Fine.\n\n- late nit (`src/c.js`)')
  // run and task lists together: once per file|title, at most 8
  const m = (n) => ({ title: `Nit ${n}`, file: `src/f${n}.js`, text: `[MINOR] Nit ${n}` })
  const many = mrBody(done({ history: [], reviewedMinor: [m(1), m(2), m(3)], tasks: [{ id: 'T1', state: 'merged', files: {}, reviewedMinor: [3, 4, 5, 6, 7, 8, 9].map(m) }] }), { final: true })
  assert.deepEqual(guide(many).split('\n').filter((l) => l.startsWith('- ')), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `- Nit ${n} (\`src/f${n}.js\`)`))
})

test('Reviewer guide: after a repair round it describes the change from the first whole-branch review, never the follow-up log', () => {
  const FOLLOW = 'Follow-up review of 3f24d36..ba7c732. Open items: 1. Fixed: the header leak. The repair is sound.'
  const history = [
    { round: 1, review: 'The proof report now judges whole secret values. Look at checkManifest in src/proof-report.js.', cross: 'Cross-check agrees.', findings: [] },
    { round: 2, review: FOLLOW, cross: 'Follow-up cross-check of 3f24d36..ba7c732 agrees.', findings: [] },
  ]
  const b = mrBody(done({ history, crossChecked: true, reviewedMinor: [{ title: 'open nit', file: 'src/a.js', text: '[MINOR] open nit' }] }), { final: true })
  assert.equal(guide(b), 'The proof report now judges whole secret values. Look at checkManifest in src/proof-report.js.\n\nCross-check agrees.\n\n- open nit (`src/a.js`)')
  assert.ok(!/Follow-up|3f24d36|Open items|Fixed/.test(b), b)
  // a run whose only review is the follow-up-free round 1, and one with no review at all, are as before
  assert.equal(guide(mrBody(done({ history: history.slice(0, 1) }), { final: true })), 'The proof report now judges whole secret values. Look at checkManifest in src/proof-report.js.')
  assert.ok(!mrBody(done({ history: [{ round: 1, noop: true }] }), { final: true }).includes('## Reviewer guide'))
})

test('Reviewer guide: an empty first summary does not let the follow-up log in; the open MINORs stay', () => {
  const FOLLOW = 'Follow-up review of 3f24d36..ba7c732. Open items: 1. Fixed: the header leak.'
  const history = [
    { round: 1, review: '', cross: '', findings: [{ severity: 'MAJOR', title: 'leak', file: 'src/a.js' }] },
    { round: 2, review: FOLLOW, cross: FOLLOW, findings: [] },
  ]
  const b = mrBody(done({ history, crossChecked: true, reviewedMinor: [{ title: 'open nit', file: 'src/a.js', text: '[MINOR] open nit' }] }), { final: true })
  assert.equal(guide(b), '- open nit (`src/a.js`)')
  assert.ok(!/Follow-up|3f24d36|Open items|Fixed/.test(b), b)
  assert.ok(!mrBody(done({ history, reviewedMinor: [] }), { final: true }).includes('## Reviewer guide'))
})

test('Reviewer guide: the cross summary is filtered the same way; a summary with nothing left leaves no empty paragraph; other phrasings of the same notes go too', () => {
  const history = [{ round: 1, review: 'I ran the tests. Reviewed only the last commit. The MR also includes merged MR !4.', cross: 'The diff also includes merged PR #5. Cross-check agrees. I could not run the CLI.', findings: [] }]
  assert.equal(guide(mrBody(done({ history, crossChecked: true }), { final: true })), 'Cross-check agrees.')
  assert.ok(!mrBody(done({ history }), { final: true }).includes('## Reviewer guide'), 'every sentence dropped and no MINOR: no section')
  assert.equal(guide(mrBody(done({ history: [{ round: 1, review: 'Fine.\nSecond line, this review is read-only. Kept here.' }] }), { final: true })), 'Fine.\nKept here.', 'line breaks stay')
})

test('Reviewer guide: a note wrapped over two lines goes whole; "read-only" about the change stays, about the review goes', () => {
  const g = (review) => guide(mrBody(done({ history: [{ round: 1, review }] }), { final: true }))
  assert.equal(g('I could not run the CLI\nbecause credentials were unavailable. Cross-check agrees.'), 'Cross-check agrees.')
  assert.equal(g('The diff also includes\nmerged PR #5. Reviewed only\nthe last commit. Fine.'), 'Fine.')
  assert.equal(g('The endpoint is read-only. This review is read-only.'), 'The endpoint is read-only.')
  assert.equal(g('Kept one.\n\nI ran the CLI.\n\nKept two.'), 'Kept one.\n\nKept two.', 'paragraphs stay')
})

test('mergeGuide: a file reviewed again is replaced where it stands, a new one goes last; malformed items are dropped', () => {
  const r1 = mergeGuide([], [{ file: 'a.js', check: 'one' }, { file: 'b.js', check: 'two' }])
  assert.deepEqual(mergeGuide(r1, [{ file: 'b.js', check: 'two again' }, { file: './c.js', check: 'three\n  lines' }]), [{ file: 'a.js', check: 'one' }, { file: 'b.js', check: 'two again' }, { file: 'c.js', check: 'three lines' }])
  assert.deepEqual(mergeGuide(undefined, [null, {}, { file: 'a.js' }, { file: '', check: 'x' }, { file: 'a.js', check: 7 }]), [])
  assert.deepEqual(mergeGuide([{ file: 'a.js', check: 'one' }], 'nonsense'), [{ file: 'a.js', check: 'one' }])
  assert.equal(r1[0].check, 'one', 'the earlier list is not changed')
})

test('Reviewer guide: one line per file in order of first appearance, a later round replaces a file, files out of the diff go, the MINORs follow', () => {
  const reviewGuide = mergeGuide(mergeGuide([], [{ file: 'a.js', check: 'round one a' }, { file: 'b.js', check: 'round one b' }, { file: 'gone.js', check: 'removed later' }]), [{ file: 'b.js', check: 'round two b' }, { file: 'c.js', check: 'round two c' }])
  const files = ['a.js', 'b.js', 'c.js']
  const r = done({ reviewGuide, reviewedMinor: [{ title: 'open nit', file: 'a.js', text: '[MINOR] open nit' }], history: [{ round: 1, review: 'The summary that is no longer used.', findings: [] }] })
  assert.equal(guide(mrBody(r, { final: true, files })), '- `a.js`: round one a\n- `b.js`: round two b\n- `c.js`: round two c\n\n- open nit (`a.js`)')
  // a folder in the guide covers the files under it; no file list: nothing is dropped
  assert.equal(guide(mrBody(done({ reviewGuide: [{ file: 'src/ui', check: 'the screens' }, { file: 'src/uix', check: 'no' }], history: [] }), { final: true, files: ['src/ui/a.js'] })), '- `src/ui`: the screens')
  assert.match(guide(mrBody(done({ reviewGuide, history: [] }), { final: true })), /gone\.js/)
  // the preview's list is the default, as for the stat
  assert.ok(!guide(mrBody(done({ reviewGuide, shipPreview: { stat: STAT, files } }), { final: true })).includes('gone.js'))
})

test('Reviewer guide: task guides come before the run\'s, and the run replaces a file a task listed', () => {
  const tasks = [{ id: 'T1', state: 'merged', files: {}, reviewGuide: [{ file: 't.js', check: 'task' }, { file: 'x.js', check: 'from the task' }] }, { id: 'T2', state: 'merged', files: {}, reviewGuide: [{ file: 'u.js', check: 'task two' }] }]
  const b = mrBody(done({ tasks, reviewGuide: [{ file: 'x.js', check: 'from the run' }, { file: 'r.js', check: 'run' }] }), { final: true, files: ['t.js', 'x.js', 'u.js', 'r.js'] })
  assert.ok(guide(b).startsWith('- `t.js`: task\n- `x.js`: from the run\n- `u.js`: task two\n- `r.js`: run'), guide(b))
})

test('Reviewer guide: no guide, or none left in the diff, shows today\'s text; an empty first summary and the repair log stay out', () => {
  const FOLLOW = 'Follow-up review of 3f24d36..ba7c732. Open items: 1. Fixed: the header leak.'
  const history = [{ round: 1, review: 'The whole-branch summary.', findings: [] }, { round: 2, review: FOLLOW, findings: [] }]
  const files = ['a.js']
  assert.equal(guide(mrBody(done({ history }), { final: true, files })), 'The whole-branch summary.')
  assert.equal(guide(mrBody(done({ history, reviewGuide: [{ file: 'gone.js', check: 'x' }] }), { final: true, files })), 'The whole-branch summary.', 'nothing of the guide is in the diff')
  assert.equal(guide(mrBody(done({ history, reviewGuide: [] }), { final: true, files })), 'The whole-branch summary.')
  const empty = [{ round: 1, review: '', findings: [] }, { round: 2, review: FOLLOW, findings: [] }]
  assert.equal(guide(mrBody(done({ history: empty, reviewedMinor: [{ title: 'open nit', file: 'a.js', text: 't' }] }), { final: true, files })), '- open nit (`a.js`)')
  assert.ok(!/Follow-up|3f24d36|Open items/.test(mrBody(done({ history, reviewGuide: [{ file: 'a.js', check: 'look' }] }), { final: true, files })))
  // a corrupt guide field is no guide
  assert.equal(guide(mrBody(done({ history, reviewGuide: 'oops' }), { final: true, files })), 'The whole-branch summary.')
})

test('Reviewer guide: an entry naming an area, not a path, stays after the file entries in first-seen order', () => {
  const reviewGuide = [{ file: 'the ship preview', check: 'area one' }, { file: 'a.js', check: 'file a' }, { file: 'gone.js', check: 'not in diff' }, { file: 'the tester brief', check: 'area two' }, { file: 'b.js', check: 'file b' }]
  assert.equal(guide(mrBody(done({ reviewGuide, history: [] }), { final: true, files: ['a.js', 'b.js'] })), '- `a.js`: file a\n- `b.js`: file b\n- `the ship preview`: area one\n- `the tester brief`: area two')
})

test('Reviewer guide: at most 30 entries of 200 characters, and one last line says how many were left out', () => {
  const many = Array.from({ length: 33 }, (_, i) => ({ file: `f${i}.js`, check: i === 0 ? 'x'.repeat(500) : `check ${i}` }))
  const g = guide(mrBody(done({ reviewGuide: many, history: [] }), { final: true, files: many.map((m) => m.file) })).split('\n')
  assert.equal(g.length, 31)
  assert.equal(g[0].length, 200)
  assert.ok(g[0].startsWith('- `f0.js`: xxx') && g[0].endsWith('…'))
  assert.equal(g[29], '- `f29.js`: check 29')
  assert.equal(g[30], '- 3 more files not shown')
  const few = many.slice(0, 31).map((m, i) => ({ ...m, check: `c${i}` }))
  assert.equal(guide(mrBody(done({ reviewGuide: few, history: [] }), { final: true, files: few.map((m) => m.file) })).split('\n')[30], '- 1 more file not shown')
})

test('open MINORs: one list across units; a leading "Still open:" is dropped and the same file with the same nit is one entry, the run\'s kept', () => {
  const tasks = [{ id: 'T1', state: 'merged', files: {}, reviewedMinor: [{ title: 'Guide entries that name an area, not a path, are dropped', file: 'src/forge.js', text: 't' }, { title: 'other nit', file: 'src/forge.js', text: 't' }] }]
  const reviewedMinor = [{ title: 'Still open: guide entries for an area, not a path, are dropped when one word', file: 'src/forge.js', text: 't' }]
  const b = guide(mrBody(done({ tasks, reviewedMinor, reviewGuide: [{ file: 'src/forge.js', check: 'look' }], history: [] }), { final: true, files: ['src/forge.js'] }))
  assert.equal(b, '- `src/forge.js`: look\n\n- guide entries for an area, not a path, are dropped when one word (`src/forge.js`)\n\n- other nit (`src/forge.js`)')
  const other = guide(mrBody(done({ tasks, reviewedMinor: [{ title: 'Guide entries that name an area', file: 'src/other.js', text: 't' }], history: [] }), { final: true, files: ['src/forge.js'] }))
  assert.ok(other.includes('(`src/other.js`)') && other.includes('(`src/forge.js`)'), 'a different file is not a duplicate')
})

test('Reviewer guide: a one-word area stays; a dotted or slashed entry not in the diff goes', () => {
  const reviewGuide = [{ file: 'Sessions', check: 'area' }, { file: 'a.js', check: 'file a' }, { file: 'lib/x', check: 'not in diff' }, { file: 'Makefile', check: 'in diff' }]
  assert.equal(guide(mrBody(done({ reviewGuide, history: [] }), { final: true, files: ['a.js', 'Makefile'] })), '- `a.js`: file a\n- `Makefile`: in diff\n- `Sessions`: area')
})

test('Out of scope: an entry naming a file or folder of the final diff says it changed; others and an old record (no file list) are as written', () => {
  const text = (out) => `# t\n## Goal\ng\n\n## Scope\n- In: a.js\n${out}\n\n## Approach\n- x\n`
  const out = (out, files) => mrBody(done({ spec: { title: 't', text: text(out) } }), { final: true, files }).split('## Out of scope\n\n')[1]
  const MARK = ' (changed in this MR: see What changed)'
  assert.equal(out('- Out: proof report; `src/proof-report.js`', ['src/proof-report.js']), `proof report; \`src/proof-report.js\`${MARK}`)
  assert.equal(out('- Out:\n  - `src/proof-report.js`\n  - `ui/`: the UI\n  - `src/proof` as a word\n  - the CLI', ['src/proof-report.js', 'ui/App.vue']), `- \`src/proof-report.js\`${MARK}\n- \`ui/\`: the UI${MARK}\n- \`src/proof\` as a word\n- the CLI`)
  assert.equal(out('- Out: `src/proof-report.js`', undefined), '`src/proof-report.js`', 'no list: nothing marked')
  assert.equal(out('- Out: `src/proof-report.js`', []), '`src/proof-report.js`')
  assert.equal(out('- Out: `src/*.js`; `./src/a.js`', ['src/a.js', 'src/b.js']), `\`src/*.js\`; \`./src/a.js\`${MARK}`, 'no globs; ./ is not part of a path')
  // the ship preview's list is the default
  const viaPreview = mrBody(done({ spec: { title: 't', text: text('- Out: `a.js`') }, shipPreview: { stat: STAT, files: ['a.js'] } }), { final: true })
  assert.ok(viaPreview.includes(`\`a.js\`${MARK}`))
})

test('Out of scope: a path with a semicolon in backticks is matched whole; a wrapped or nested bullet is one entry, marked once', () => {
  const text = (out) => `# t\n## Goal\ng\n\n## Scope\n- In: a.js\n${out}\n\n## Approach\n- x\n`
  const out = (out, files) => mrBody(done({ spec: { title: 't', text: text(out) } }), { final: true, files }).split('## Out of scope\n\n')[1]
  const MARK = ' (changed in this MR: see What changed)'
  assert.equal(out('- Out: `src/semi;colon.js`; other', ['src/semi;colon.js']), `\`src/semi;colon.js\`${MARK}; other`)
  assert.equal(out('- Out: `src/semi;colon.js`', ['src/semi.js']), '`src/semi;colon.js`', 'the split halves are not paths of the diff')
  const wrapped = out('- Out:\n  - the proof code in `src/a.js` and\n    `src/b.js`, left alone\n  - `src/c.js`', ['src/a.js', 'src/b.js', 'src/c.js'])
  assert.equal(wrapped, `- the proof code in \`src/a.js\` and\n  \`src/b.js\`, left alone${MARK}\n- \`src/c.js\`${MARK}`)
  assert.equal(out('- Out:\n  - the tools\n    - `src/a.js`\n  - word', ['src/a.js']), `- the tools\n  - \`src/a.js\`${MARK}\n- word`, 'a deeper bullet belongs to its parent entry')
})

test('Reviewer guide: UI and UX MINOR findings join the polish list, which holds 8; a MAJOR or a repeat does not', () => {
  const f = (severity, title, file = 'ui/Button.tsx') => ({ severity, title, file })
  const findings = [f('MINOR', 'cramped button'), f('MINOR', 'label says Submit'), f('MAJOR', 'blocking'), f('MINOR', 'cramped button'), ...Array.from({ length: 8 }, (_, i) => f('MINOR', `polish ${i}`))]
  const g = guide(mrBody(done({ history: [{ round: 1, review: 'Fine.', findings }] }), { final: true }))
  const bullets = g.split('\n\n').filter((l) => l.startsWith('- '))
  assert.deepEqual(bullets.slice(0, 2), ['- cramped button (`ui/Button.tsx`)', '- label says Submit (`ui/Button.tsx`)'])
  assert.equal(bullets.length, 8, 'the cap is 8, not 5')
  assert.ok(!g.includes('blocking'))
})

const sp = (findings) => ({ head: 'abc', open: [], findings })
const nit = (title, file) => ({ severity: 'MINOR', title, file })

test('openMinors: the real sr-only pair from run A-agent-ardhan-37 merges into the UI entry; a different nit on the same file stays', () => {
  const ui = nit('sr-only style is incomplete', 'src/ui/Label.tsx')
  const ux = nit('sr-only span is absolutely positioned and has no clipping ancestor', 'src/ui/Label.tsx')
  const price = nit('Total renders $NaN when the cart is empty', 'src/ui/Label.tsx')
  const list = openMinors({ reviewedMinor: [], specialists: { ui: sp([ui]), ux: sp([ux, price]) } })
  assert.deepEqual(list.map((m) => m.title), ['sr-only style is incomplete', 'Total renders $NaN when the cart is empty'])
  // the UI one is kept whichever key comes first
  assert.deepEqual(openMinors({ specialists: { ux: sp([ux]), ui: sp([ui]) } }).map((m) => m.title), ['sr-only style is incomplete'])
})

test('openMinors: a merge needs the same file, and half the words of the shorter title when no code-like token is shared', () => {
  const titles = (specialists) => openMinors({ reviewedMinor: [], specialists }).map((m) => m.title)
  const half = [nit('button label is cramped', 'a.tsx'), nit('cramped button spacing', 'a.tsx')] // shared: button, cramped = 2 of 3
  assert.deepEqual(titles({ ui: sp([half[0]]), ux: sp([half[1]]) }), ['button label is cramped'])
  assert.equal(titles({ ui: sp([half[0]]), ux: sp([{ ...half[1], file: 'b.tsx' }]) }).length, 2, 'another file')
  assert.equal(titles({ ui: sp([half[0]]), ux: sp([nit('icon missing alt text', 'a.tsx')]) }).length, 2, 'no shared words')
  assert.equal(titles({ ui: sp([nit('the is a', 'a.tsx')]), ux: sp([nit('a the', 'a.tsx')]) }).length, 2, 'stop words only never merge')
  assert.equal(titles({ ui: sp([nit('x', '')]), ux: sp([nit('x', '')]) }).length, 2, 'no file: a merge is by file, so none')
})

test('openMinors: never merges within one reviewer, nor security, nor the code reviewer', () => {
  const a = nit('sr-only style is incomplete', 'a.tsx')
  const b = nit('sr-only span has no clipping ancestor', 'a.tsx')
  assert.equal(openMinors({ specialists: { ui: sp([a, b]) } }).length, 2)
  assert.equal(openMinors({ specialists: { ui: sp([a]), security: sp([b]) } }).length, 2)
  assert.equal(openMinors({ reviewedMinor: [b], specialists: { ux: sp([a]) } }).length, 2)
  assert.equal(openMinors({ reviewedMinor: [b], specialists: { ui: sp([a]) } }).length, 2)
})

test('openMinors: code reviewer record, else the last round; MAJORs out; reviewer kept as `from`; empty unit', () => {
  assert.deepEqual(openMinors({ reviewedMinor: [{ title: 't', file: 'f' }] }), [{ title: 't', file: 'f', from: 'code' }])
  assert.deepEqual(openMinors({ history: [{ findings: [nit('old', 'x')] }, { findings: [nit('late', 'y'), { severity: 'MAJOR', title: 'big', file: 'y' }] }] }).map((m) => m.title), ['late'])
  assert.deepEqual(openMinors({}), [])
})

test('openMinors: an equal file and title from the code reviewer, security and UI stay three entries, each with its reviewer', () => {
  const list = openMinors({ reviewedMinor: [{ title: 'same', file: 'f', text: 'code detail' }], specialists: { security: sp([nit('same', 'f')]), ui: sp([nit('same', 'f')]) } })
  assert.deepEqual(list.map((m) => m.from), ['code', 'security', 'ui'])
})

test('Reviewer guide: an equal file and title from the code reviewer and security are two bullets; one reviewer across run and task is one', () => {
  const unit = { reviewedMinor: [{ title: 'same', file: 'f' }], specialists: { security: { findings: [nit('same', 'f')] } } }
  const g = guide(mrBody(done({ history: [{ round: 1, review: 'Fine.' }], ...unit, tasks: [{ id: 'T1', ...unit }] }), { final: true }))
  assert.equal(g.split('\n\n').filter((l) => l.startsWith('- same')).length, 2)
})

test('Reviewer guide: the sr-only pair is one bullet', () => {
  const unit = { specialists: { ui: sp([nit('sr-only style is incomplete', 'src/L.tsx')]), ux: sp([nit('sr-only span has no clipping ancestor', 'src/L.tsx')]) } }
  const g = guide(mrBody(done({ history: [{ round: 1, review: 'Fine.' }], ...unit }), { final: true }))
  assert.equal(g.split('\n\n').filter((l) => l.startsWith('- ')).length, 1)
})

test('localMediaPaths: every link or image destination that is not https or a GitLab /uploads/ path, on its own line or inline', () => {
  const text = [
    '## Real test proof', '', '![Preview](', 'video/a.gif', ')', '', '[Video](', '<video/my clip.mp4>', ')', '',
    '![up](', 'https://cdn.example/x.png', ')', '', '![also up](', 'HTTP://cdn.example/y.png', ')', '',
    'inline ![i](shots/b.png) and [l](https://ok.example/z) and [m](/uploads/abc/c.png)',
  ].join('\n')
  assert.deepEqual(localMediaPaths(text), ['video/a.gif', 'video/my clip.mp4', 'shots/b.png'], 'the GitLab upload answer is not a local path')
  assert.deepEqual(localMediaPaths('![a](\nhttps://x.example/a.png\n)'), [])
  assert.deepEqual(localMediaPaths('![a](\n/uploads/0123abcd0123abcd/shot_1.png\n)'), [])
  assert.deepEqual(localMediaPaths('![a](/uploads/abc/../../etc/x.png) ![b](/uploads/abc) ![c](//evil.example/x.png)'), ['/uploads/abc/../../etc/x.png', '/uploads/abc', '//evil.example/x.png'], 'only the exact upload form')
  assert.deepEqual(localMediaPaths(''), [])
  assert.deepEqual(localMediaPaths(undefined), [])
  assert.deepEqual(localMediaPaths('![a](\nvideo/a.gif\n)\n![b](\nvideo/a.gif\n)'), ['video/a.gif'], 'each path once')
})

test('localMediaPaths: escaped markup, <pre> and code are text, not attachments; real destinations in a section that has them still count', () => {
  const m = { flows: [{ name: 'API', steps: [], cases: [{ criterion: 'AC1 [docs](guide.md)', status: 'pass', mr: true, surface: 'CLI', input: 'x', expected: 'a', actual: 'see [docs](guide.md) and ![i](pic.png)', media: [
    { kind: 'json', rel: 'resp.json', json: JSON.stringify({ note: '[docs](guide.md)', img: '![i](pic.png)' }) },
    { kind: 'image', rel: 'screens/s.png', caption: 'shot' },
  ] }] }] }
  const section = renderMrSection(m, [], { id: 'A-1', mrUrl: 'https://git.example.com/g/p/-/merge_requests/7', head: 'abc', date: '2026-01-01' })
  assert.ok(section.includes('guide.md') && section.includes('<pre>'), 'the generated section holds the literal text')
  assert.deepEqual(localMediaPaths(section), ['screens/s.png'], 'only the real image destination')
  assert.deepEqual(localMediaPaths('```\n![a](x.png)\n```\n`[b](y.md)` and \\[c\\](z.md) and <pre>[d](w.md)</pre>'), [])
  assert.deepEqual(localMediaPaths('<img src="shots/a.png"> <a href="https://ok.example">ok</a> <img src="https://ok.example/i.png">'), ['shots/a.png'])
  assert.deepEqual(localMediaPaths('[ref]: shots/r.png\n[ok]: https://ok.example'), ['shots/r.png'])
})

// ---------------------------------------------------------------- team conventions

const FLY = { mr: { title: '{area} · {tag} · {sentence} (#{iid})', labels: ['be', 'fe'] } }
const titled = (ticket, spec = 'Add login') => ({ spec: { title: spec }, goal: 'g', ticket })

test('mrTitle: no mr.title gives the spec title as before', () => {
  assert.equal(mrTitle(titled(5), {}), 'Add login')
  assert.equal(mrTitle(titled(5), undefined), 'Add login')
  assert.equal(mrTitle({ goal: 'first line\nsecond' }, { mr: { labels: ['be'] } }), 'first line')
})

test('mrTitle: shop-app template, area from the ticket labels, tag from milestone or title', () => {
  assert.equal(mrTitle(titled({ number: 12, labels: ['fe', 'bug'], milestone: 'E3 Payments', title: 'x' }), FLY), 'FE · E3 · Add login (#12)')
  assert.equal(mrTitle(titled({ number: 12, labels: ['fe', 'be'], milestone: 'E10: more' }), FLY), 'BE · E10 · Add login (#12)', 'first of mr.labels that the ticket has')
  assert.equal(mrTitle(titled({ number: 7, labels: [], milestone: null, title: 'NFR: faster build' }), FLY), 'BE · NFR · Add login (#7)', 'no label match: mr.labels[0]')
  assert.equal(mrTitle(titled({ number: 8, labels: ['FE'], title: 'cms page broken, see E4' }), FLY), 'FE · E4 · Add login (#8)', 'tag from the title; match is case-sensitive')
  assert.equal(mrTitle(titled({ number: 9, labels: ['be'], title: 'crash on save' }), FLY), 'BE · BUG · Add login (#9)')
})

test('mrTitle: without a ticket, ` (#)` and doubled separators go; 200 chars at most; values are not placeholders', () => {
  assert.equal(mrTitle(titled(undefined), FLY), 'BE · BUG · Add login')
  assert.equal(mrTitle(titled(undefined), { mr: { title: '{area} · {tag} · {sentence} (#{iid})' } }), 'BUG · Add login', 'no labels: empty area, no doubled separator')
  assert.equal(mrTitle(titled(undefined, 'x'.repeat(300)), FLY).length, 200)
  assert.equal(mrTitle(titled(3, 'fix $& {iid}'), FLY), 'BE · BUG · fix $& {iid} (#3)')
})

const MR = { ...OPTS, labels: ['be', 'fe'], reviewer: 'rev', assignee: 'me', milestone: 'E3 Payments' }

test('createMr: labels, reviewer, assignee and milestone as exact argv', async () => {
  const gl = fake()
  await createDraft(gl.run, 'gitlab', MR)
  assert.deepEqual(gl.calls[0].argv, ['glab', 'mr', 'create', '--draft', '--source-branch', 'feat/x-abcd', '--target-branch', 'main', '--title', 'T', '--description', 'B',
    '--label', 'be', '--label', 'fe', '--reviewer', 'rev', '--assignee', 'me', '--milestone', 'E3 Payments', '--yes'])
  const gh = fake()
  await createMr(gh.run, 'github', { ...MR, draft: false })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'pr', 'create', '--head', 'feat/x-abcd', '--base', 'main', '--title', 'T', '--body', 'B',
    '--label', 'be', '--label', 'fe', '--reviewer', 'rev', '--assignee', 'me', '--milestone', 'E3 Payments'])
})

test('createMr: a host error about a field retries without the fields that error names, and keeps the others', async () => {
  const ok = { code: 0, stdout: 'https://gitlab.com/t/a/-/merge_requests/9', stderr: '' }
  const gl = fake((argv) => argv.includes('--reviewer') ? { code: 1, stdout: '', stderr: 'user not found: rev' } : ok)
  assert.deepEqual(await createDraft(gl.run, 'gitlab', MR), { ok: true, url: 'https://gitlab.com/t/a/-/merge_requests/9', dropped: ['reviewer', 'assignee'] })
  assert.equal(gl.calls.length, 2)
  assert.ok(['--label', '--milestone'].every((f) => gl.calls[1].argv.includes(f)) && !['--reviewer', '--assignee'].some((f) => gl.calls[1].argv.includes(f)))
  // a refused label must not cost the assignee (AC1: the draft keeps its assignee)
  const lab = fake((argv) => argv.includes('--label') ? { code: 1, stdout: '', stderr: "could not find label 'be'" } : ok)
  assert.deepEqual(await createDraft(lab.run, 'github', { ...OPTS, labels: ['be'], assignee: 'me' }), { ok: true, url: 'https://gitlab.com/t/a/-/merge_requests/9', dropped: ['labels'] })
  assert.ok(lab.calls[1].argv.includes('--assignee') && lab.calls[1].argv.includes('me') && !lab.calls[1].argv.includes('--label'))
  // an error that names none of the fields is not retried; a retry that fails too gives its error
  const other = fake({ code: 1, stdout: '', stderr: 'HTTP 401: bad token' })
  assert.deepEqual(await createDraft(other.run, 'github', MR), { ok: false, error: 'HTTP 401: bad token' })
  assert.equal(other.calls.length, 1)
  const both = fake({ code: 1, stdout: '', stderr: "could not find label 'be'" })
  assert.equal((await createDraft(both.run, 'github', MR)).ok, false)
  assert.equal(both.calls.length, 2)
})

test('createMr without --draft keeps its reviewer when the host refuses another field (ship opens a draft instead, and marks it ready after the reviewer)', async () => {
  const gl = fake((argv) => argv.includes('--label') ? { code: 1, stdout: '', stderr: 'invalid label' } : { code: 0, stdout: 'https://gitlab.com/t/a/-/merge_requests/9', stderr: '' })
  const r = await createMr(gl.run, 'gitlab', { ...OPTS, labels: ['x'], reviewer: 'rev', draft: false })
  assert.deepEqual(r.dropped, ['labels'])
  assert.ok(gl.calls[1].argv.includes('--reviewer'))
})

test('mrBody final: never cut; tooLong names the limit and says nothing was cut or written; the draft is still capped', () => {
  const big = '| x |\n'.repeat(20_000)
  const body = mrBody(done(), { final: true, proof: `## Real test proof\n\n${big}` })
  assert.ok(body.length > BODY_MAX && body.includes(big.trimEnd()), 'the whole proof is there')
  assert.match(tooLong(body), /over the 60000 .*Shorten the real-test proof.*Nothing was cut or written/)
  assert.equal(tooLong(mrBody(done(), { final: true })), '')
  assert.ok(mrBody(run({ goal: 'x'.repeat(BODY_MAX * 2) })).length <= BODY_MAX)
})

test('mrBody: a Related line with the linked MR urls, draft and final, only once there is one', () => {
  const urls = ['https://gitlab.com/t/story/-/merge_requests/4']
  assert.match(mrBody(run({ ticket: 5, tasks: [] }), { related: urls }), /## Summary\n\nMake every run visible while it works\.\n\nCloses #5\n\nRelated: https:\/\/gitlab\.com\/t\/story\/-\/merge_requests\/4\n\n## To-do/)
  assert.match(mrBody(done({ ticket: 5 }), { final: true, related: urls }), /Closes #5\n\nRelated: https:\/\/gitlab\.com\/t\/story\/-\/merge_requests\/4\n\n## To-do/)
  assert.ok(!mrBody(run(), { related: [undefined] }).includes('Related'))
  assert.ok(!mrBody(done(), { final: true }).includes('Related'))
})

// ---------------------------------------------------------------- reading MRs

test('parseMrRef: bare forms, GitLab and GitHub urls, refusals', () => {
  for (const ref of ['!20', '20', '#20', ' !20 ']) assert.deepEqual(parseMrRef(ref), { iid: 20 })
  assert.deepEqual(parseMrRef('https://gitlab.example.com/team/sub/app/-/merge_requests/20'), { iid: 20, forge: 'gitlab', host: 'gitlab.example.com', project: 'team/sub/app' })
  assert.deepEqual(parseMrRef('https://gitlab.com/team/app/-/merge_requests/7/diffs?x=1#note_3'), { iid: 7, forge: 'gitlab', host: 'gitlab.com', project: 'team/app' })
  assert.deepEqual(parseMrRef('https://git.example.com/team/app/merge_requests/9'), { iid: 9, forge: 'gitlab', host: 'git.example.com', project: 'team/app' })
  assert.deepEqual(parseMrRef('https://GitHub.com/me/app/pull/3/files'), { iid: 3, forge: 'github', host: 'github.com', project: 'me/app' })
  for (const bad of ['', 'abc', '0', '!0', 'https://github.com/me/app/issues/3', 'https://gitlab.com/a/b/-/merge_requests/x', 'https://gitlab.com/a/../b/-/merge_requests/2', 'file:///x/pull/2', undefined]) {
    assert.ok(parseMrRef(bad).error, `refused: ${bad}`)
  }
})

test('mrKey: host, project and number of an MR url, whatever follows the number; self-hosted, nested groups, GitHub; null otherwise', () => {
  assert.equal(mrKey('https://gitlab.com/Team/App/-/merge_requests/20'), 'gitlab.com/team/app!20')
  assert.equal(mrKey('https://gitlab.com/team/app/-/merge_requests/20/diffs#note_3'), 'gitlab.com/team/app!20')
  assert.equal(mrKey('https://git.corp.example/a/b/c/-/merge_requests/9'), 'git.corp.example/a/b/c!9')
  assert.equal(mrKey('https://git.corp.example/a/b/merge_requests/9'), 'git.corp.example/a/b!9')
  assert.equal(mrKey('https://github.com/me/app/pull/3/files'), 'github.com/me/app!3')
  assert.notEqual(mrKey('https://gitlab.com/team/app/-/merge_requests/20'), mrKey('https://gitlab.com/team/app/-/merge_requests/21'))
  assert.notEqual(mrKey('https://gitlab.com/team/app/-/merge_requests/20'), mrKey('https://gitlab.com/team/other/-/merge_requests/20'))
  for (const bad of [undefined, '', '!20', 'https://gitlab.com/team/app/-/issues/20']) assert.equal(mrKey(bad), null)
})

const GL_MR = {
  iid: 20, title: 'Draft: PROJ-12 add login', description: 'Closes #5', state: 'opened', draft: true, author: { username: 'dev' },
  source_branch: 'feat/proj-12-login', target_branch: 'main', sha: 'headsha', web_url: 'https://gitlab.com/t/a/-/merge_requests/20',
  diff_refs: { base_sha: 'basesha', head_sha: 'headsha', start_sha: 'startsha' },
}

test('readMr: GitLab api argv and fields; the old work_in_progress flag; no diff_refs falls back to sha', async () => {
  const gl = fake({ code: 0, stdout: JSON.stringify(GL_MR), stderr: '' })
  assert.deepEqual(await readMr(gl.run, 'gitlab', { cwd: '/repo', iid: 20 }), {
    ok: true, iid: 20, title: 'Draft: PROJ-12 add login', description: 'Closes #5', state: 'opened', draft: true, author: 'dev',
    sourceBranch: 'feat/proj-12-login', targetBranch: 'main', headSha: 'headsha', baseSha: 'basesha', startSha: 'startsha', webUrl: 'https://gitlab.com/t/a/-/merge_requests/20',
  })
  assert.deepEqual(gl.calls[0], { cwd: '/repo', argv: ['glab', 'api', 'projects/:id/merge_requests/20'] })
  const old = fake({ code: 0, stdout: JSON.stringify({ ...GL_MR, draft: undefined, work_in_progress: true, diff_refs: null, description: null }), stderr: '' })
  const r = await readMr(old.run, 'gitlab', { cwd: '/repo', iid: 20 })
  assert.deepEqual([r.draft, r.headSha, r.baseSha, r.description], [true, 'headsha', null, ''])
})

test('readMr: GitHub api argv, merged and open states', async () => {
  const pr = { number: 3, title: 'T', body: 'B', state: 'open', draft: false, user: { login: 'me' }, head: { ref: 'feat', sha: 'h1' }, base: { ref: 'main', sha: 'b1' }, html_url: 'https://github.com/me/a/pull/3', merged_at: null }
  const gh = fake({ code: 0, stdout: JSON.stringify(pr), stderr: '' })
  assert.deepEqual(await readMr(gh.run, 'github', { cwd: '/repo', iid: 3 }), {
    ok: true, iid: 3, title: 'T', description: 'B', state: 'opened', draft: false, author: 'me', sourceBranch: 'feat', targetBranch: 'main',
    headSha: 'h1', baseSha: 'b1', startSha: 'b1', webUrl: 'https://github.com/me/a/pull/3',
  })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', 'repos/{owner}/{repo}/pulls/3'])
  const merged = fake({ code: 0, stdout: JSON.stringify({ ...pr, state: 'closed', merged_at: '2026-01-01T00:00:00Z' }), stderr: '' })
  assert.equal((await readMr(merged.run, 'github', { cwd: '/repo', iid: 3 })).state, 'merged')
})

test('readMr: the GitLab pipeline status is head_pipeline.status, else pipeline.status; none without a pipeline', async () => {
  const read = (extra) => readMr(fake({ code: 0, stdout: JSON.stringify({ ...GL_MR, ...extra }), stderr: '' }).run, 'gitlab', { cwd: '/r', iid: 20 })
  assert.equal((await read({ head_pipeline: { status: 'failed' }, pipeline: { status: 'success' } })).pipelineStatus, 'failed')
  assert.equal((await read({ head_pipeline: null, pipeline: { status: 'running' } })).pipelineStatus, 'running')
  assert.equal((await read({})).pipelineStatus, undefined)
})

test('readCiStatus: GitLab from the MR read, GitHub the combined check runs of the head commit; none, unknown, never a throw', async () => {
  const sha = 'a'.repeat(40)
  assert.equal(await readCiStatus(fake().run, 'gitlab', { cwd: '/r', mr: { pipelineStatus: 'success' } }), 'success')
  assert.equal(await readCiStatus(fake().run, 'gitlab', { cwd: '/r', mr: {} }), 'none')
  const runs = (...cs) => fake({ code: 0, stdout: JSON.stringify({ total_count: cs.length, check_runs: cs }), stderr: '' })
  const ok = { status: 'completed', conclusion: 'success' }
  const gh = runs(ok, { status: 'completed', conclusion: 'skipped' })
  assert.equal(await readCiStatus(gh.run, 'github', { cwd: '/r', mr: { headSha: sha } }), 'success')
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', '--paginate', `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`])
  assert.equal(await readCiStatus(runs(ok, { status: 'in_progress', conclusion: null }).run, 'github', { cwd: '/r', mr: { headSha: sha } }), 'pending')
  assert.equal(await readCiStatus(runs(ok, { status: 'queued' }, { status: 'completed', conclusion: 'failure' }).run, 'github', { cwd: '/r', mr: { headSha: sha } }), 'failure')
  assert.equal(await readCiStatus(runs().run, 'github', { cwd: '/r', mr: { headSha: sha } }), 'none')
  const pages = fake({ code: 0, stdout: JSON.stringify({ check_runs: [ok] }) + JSON.stringify({ check_runs: [{ status: 'completed', conclusion: 'timed_out' }] }), stderr: '' })
  assert.equal(await readCiStatus(pages.run, 'github', { cwd: '/r', mr: { headSha: sha } }), 'failure', 'all pages')
  assert.equal(await readCiStatus(fake({ code: 1, stdout: '', stderr: 'HTTP 403' }).run, 'github', { cwd: '/r', mr: { headSha: sha } }), 'unknown')
  assert.equal(await readCiStatus(async () => { throw new Error('boom') }, 'github', { cwd: '/r', mr: { headSha: sha } }), 'unknown')
  assert.equal(await readCiStatus(fake().run, 'github', { cwd: '/r', mr: { headSha: '--x' } }), 'unknown', 'a head that is not a sha is never put in a path')
})

test('readMr and readDiscussions: a failing, throwing or garbled runner gives { ok: false, error }', async () => {
  const bad = fake({ code: 1, stdout: '', stderr: 'HTTP 404: Not Found\n' })
  assert.deepEqual(await readMr(bad.run, 'gitlab', { cwd: '/r', iid: 1 }), { ok: false, error: 'HTTP 404: Not Found' })
  assert.deepEqual(await readDiscussions(bad.run, 'gitlab', { cwd: '/r', iid: 1 }), { ok: false, error: 'HTTP 404: Not Found' })
  assert.equal((await readMr(async () => { throw new Error('spawn glab ENOENT') }, 'gitlab', { cwd: '/r', iid: 1 })).error, 'spawn glab ENOENT')
  assert.equal((await readMr(fake({ code: 0, stdout: 'not json', stderr: '' }).run, 'gitlab', { cwd: '/r', iid: 1 })).ok, false)
  assert.equal((await readMr(fake({ code: 0, stdout: '{}', stderr: '' }).run, 'github', { cwd: '/r', iid: 1 })).ok, false)
  assert.match((await readDiscussions(fake({ code: 0, stdout: '[{"id":"a","notes":[', stderr: '' }).run, 'gitlab', { cwd: '/r', iid: 1 })).error, /truncated/)
})

const note = (id, body, over = {}) => ({ id, body, author: { username: 'rev' }, created_at: `2026-01-0${id}T10:00:00Z`, system: false, resolvable: false, resolved: false, ...over })

test('readDiscussions GitLab: --paginate pages printed back to back, system notes dropped, position and resolved kept', async () => {
  const page1 = [
    { id: 'd1', individual_note: false, notes: [note(1, '### H1 — guard missing\n"quoted" ] [ text', { resolvable: true, resolved: true, position: { new_path: 'src/a.js', new_line: 12, old_path: 'src/a.js', old_line: null } }), note(2, 'fixed in abc', { author: { username: 'dev' } })] },
    { id: 'd2', individual_note: true, notes: [note(3, 'assigned to dev', { system: true })] },
  ]
  const page2 = [{ id: 'd3', individual_note: true, notes: [note(4, 'general remark'), note(5, 'on a removed line', { resolvable: true, position: { old_path: 'b.js', new_path: null, old_line: 4, new_line: null } })] }]
  const gl = fake({ code: 0, stdout: `${JSON.stringify(page1)}${JSON.stringify(page2)}\n`, stderr: '' })
  const r = await readDiscussions(gl.run, 'gitlab', { cwd: '/repo', iid: 20 })
  assert.deepEqual(gl.calls[0], { cwd: '/repo', argv: ['glab', 'api', '--paginate', 'projects/:id/merge_requests/20/discussions?per_page=100'] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.notes.map((n) => n.id), [1, 2, 4, 5])
  assert.deepEqual(r.notes[0], { id: 1, discussionId: 'd1', author: 'rev', time: '2026-01-01T10:00:00Z', body: '### H1 — guard missing\n"quoted" ] [ text', file: 'src/a.js', line: 12, resolvable: true, resolved: true })
  assert.deepEqual([r.notes[1].author, r.notes[1].discussionId, r.notes[1].file, r.notes[1].resolvable], ['dev', 'd1', null, false])
  assert.deepEqual([r.notes[3].file, r.notes[3].line], ['b.js', 4])
})

test('readDiscussions GitHub: inline comments, issue comments and review bodies, oldest first, empty review bodies dropped', async () => {
  const answers = {
    '/pulls/3/comments': [{ id: 11, body: 'inline', user: { login: 'rev' }, created_at: '2026-01-02T00:00:00Z', path: 'src/a.js', line: 7 }, { id: 12, in_reply_to_id: 11, body: 'reply', user: { login: 'dev' }, created_at: '2026-01-03T00:00:00Z', path: 'src/a.js', line: null, original_line: 7 }],
    '/issues/3/comments': [{ id: 21, body: 'general', user: { login: 'rev' }, created_at: '2026-01-01T00:00:00Z' }],
    '/pulls/3/reviews': [{ id: 31, body: 'review body', user: { login: 'rev' }, submitted_at: '2026-01-04T00:00:00Z' }, { id: 32, body: '', user: { login: 'rev' }, submitted_at: '2026-01-05T00:00:00Z' }],
  }
  // the resolved state of a thread is GraphQL only: one object per page, back to back, keyed by the thread's first comment
  const thread = (id, isResolved) => ({ isResolved, comments: { nodes: [{ databaseId: id }] } })
  const page = (nodes) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } })
  const graphql = `${JSON.stringify(page([thread(11, true)]))}${JSON.stringify(page([thread(99, false)]))}`
  const gh = fake((argv) => (argv[2] === 'graphql' ? { code: 0, stdout: graphql, stderr: '' } : { code: 0, stdout: JSON.stringify(answers[Object.keys(answers).find((k) => argv.at(-1).includes(k))]), stderr: '' }))
  const r = await readDiscussions(gh.run, 'github', { cwd: '/repo', iid: 3 })
  assert.deepEqual(r.notes.map((n) => n.id), [21, 11, 12, 31])
  assert.deepEqual([r.notes[1].file, r.notes[1].line, r.notes[1].resolvable, r.notes[1].resolved, r.notes[1].discussionId], ['src/a.js', 7, true, true, 11])
  assert.deepEqual([r.notes[2].line, r.notes[2].discussionId, r.notes[2].resolved], [7, 11, true]) // a reply has its thread's state
  assert.equal(r.notes[0].resolved, false) // not a thread
  const gq = gh.calls.find((c) => c.argv[2] === 'graphql').argv
  assert.deepEqual(gq.slice(0, 11), ['gh', 'api', 'graphql', '--paginate', '-F', 'owner={owner}', '-F', 'repo={repo}', '-F', 'number=3', '-f'])
  assert.match(gq[11], /^query=query\(.*reviewThreads\(first:100,after:\$endCursor\).*isResolved/)
  assert.ok(gh.calls.filter((c) => c.argv[2] !== 'graphql').every((c) => c.argv.slice(0, 3).join(' ') === 'gh api --paginate'))
  const bad = fake((argv) => argv.at(-1).includes('/reviews') ? { code: 1, stdout: '', stderr: 'HTTP 502' } : { code: 0, stdout: '[]', stderr: '' })
  assert.deepEqual(await readDiscussions(bad.run, 'github', { cwd: '/repo', iid: 3 }), { ok: false, error: 'HTTP 502' })
  // a thread the answer does not list is unknown (null), never claimed open; a GraphQL failure fails the read
  const noThread = fake((argv) => (argv[2] === 'graphql' ? { code: 0, stdout: JSON.stringify(page([])), stderr: '' } : { code: 0, stdout: JSON.stringify(answers[Object.keys(answers).find((k) => argv.at(-1).includes(k))]), stderr: '' }))
  assert.equal((await readDiscussions(noThread.run, 'github', { cwd: '/repo', iid: 3 })).notes[1].resolved, null)
  const gqlErr = fake((argv) => (argv[2] === 'graphql' ? { code: 0, stdout: JSON.stringify({ errors: [{ message: 'Could not resolve to a PullRequest' }] }), stderr: '' } : { code: 0, stdout: '[]', stderr: '' }))
  assert.match((await readDiscussions(gqlErr.run, 'github', { cwd: '/repo', iid: 3 })).error, /GraphQL: Could not resolve/)
})

test('listOpenMrs: open MRs of the project of cwd, all pages, both forges', async () => {
  const gl = fake({ code: 0, stdout: JSON.stringify([GL_MR]) + JSON.stringify([{ ...GL_MR, iid: 21, title: 'two' }]), stderr: '' })
  const r = await listOpenMrs(gl.run, 'gitlab', { cwd: '/repo' })
  assert.deepEqual(gl.calls[0].argv, ['glab', 'api', '--paginate', 'projects/:id/merge_requests?state=opened&per_page=100'])
  assert.deepEqual(r.mrs.map((m) => [m.iid, m.title, m.sourceBranch, m.headSha]), [[20, 'Draft: PROJ-12 add login', 'feat/proj-12-login', 'headsha'], [21, 'two', 'feat/proj-12-login', 'headsha']])
  const gh = fake({ code: 0, stdout: JSON.stringify([{ number: 3, title: 'T', head: { ref: 'feat', sha: 'h' }, base: { ref: 'main', sha: 'b' }, html_url: 'u' }]), stderr: '' })
  assert.deepEqual((await listOpenMrs(gh.run, 'github', { cwd: '/repo' })).mrs, [{ iid: 3, title: 'T', sourceBranch: 'feat', headSha: 'h', webUrl: 'u' }])
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', '--paginate', 'repos/{owner}/{repo}/pulls?state=open&per_page=100'])
  assert.deepEqual(await listOpenMrs(fake({ code: 1, stdout: '', stderr: 'nope' }).run, 'gitlab', { cwd: '/r' }), { ok: false, error: 'nope' })
})

// ---------------------------------------------------------------- paired MRs

/** A parent folder with git-looking folders; `origins` maps folder name → origin url, `mrs` folder name → its open MRs. */
function siblings(origins, mrs) {
  const parent = mkdtempSync(join(tmpdir(), 'ardhan-pairs-'))
  for (const name of [...Object.keys(origins), 'not-git']) mkdirSync(join(parent, name, ...(name === 'not-git' ? [] : ['.git'])), { recursive: true })
  const run = async (argv, { cwd }) => {
    const name = cwd.split('/').at(-1)
    if (argv.includes('get-url')) return { code: 0, stdout: `${origins[name] ?? ''}\n`, stderr: '' }
    if (argv.includes('glab') || argv[0] === 'glab') return { code: 0, stdout: JSON.stringify(mrs[name] ?? []), stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  return { parent, run, dir: (n) => join(parent, n) }
}
const glMr = (iid, title, source_branch) => ({ iid, title, source_branch, target_branch: 'main', sha: `h${iid}`, web_url: `https://gitlab.com/t/x/-/merge_requests/${iid}` })

test('findPairedMrs: sibling folders on the same host whose open MR holds the same key', async () => {
  const s = siblings(
    { api: 'git@gitlab.com:t/api.git', web: 'https://gitlab.com/t/web.git', docs: 'git@gitlab.com:t/docs.git', other: 'git@gitlab.example.org:t/other.git' },
    {
      web: [glMr(8, 'PROJ-12: login screen', 'feat/login'), glMr(9, 'unrelated', 'feat/other-PROJ-120'), glMr(10, 'later', 'feature/proj-12-footer')],
      docs: [glMr(3, 'docs for #5', 'docs/x')],
      other: [glMr(1, 'PROJ-12 elsewhere', 'x')],
    })
  try {
    const mr = { title: 'PROJ-12 add login', sourceBranch: 'feat/proj-12-login' }
    const pairs = await findPairedMrs(s.run, { repo: s.dir('api'), mr })
    assert.deepEqual(pairs.map((p) => [p.dir, p.iid]), [[s.dir('web'), 8], [s.dir('web'), 10]], 'same key, key in a lower-case branch counts; PROJ-120 and the other host do not')
    assert.equal(pairs[0].sourceBranch, 'feat/login')
    assert.equal(pairs[0].headSha, 'h8')
    assert.deepEqual((await findPairedMrs(s.run, { repo: s.dir('api'), mr: { title: 'fix (#5)', sourceBranch: 'b' } })).map((p) => p.dir), [s.dir('docs')], '#N key')
    assert.deepEqual(await findPairedMrs(s.run, { repo: s.dir('api'), mr: { title: 'no key here', sourceBranch: 'feat/x' } }), [])
  } finally { rmSync(s.parent, { recursive: true, force: true }) }
})

test('findPairedMrs: a sibling clone of the reviewed project is never its own pair', async () => {
  const s = siblings(
    { api: 'git@gitlab.com:t/api.git', 'api-copy': 'https://gitlab.com/T/api.git', web: 'git@gitlab.com:t/web.git' },
    { 'api-copy': [glMr(20, 'PROJ-12 add login', 'feat/proj-12-login')], web: [glMr(8, 'PROJ-12 login', 'x')] })
  try {
    const pairs = await findPairedMrs(s.run, { repo: s.dir('api'), mr: { iid: 20, title: 'PROJ-12 add login', sourceBranch: 'feat/proj-12-login' } })
    assert.deepEqual(pairs.map((p) => [p.dir, p.iid]), [[s.dir('web'), 8]])
  } finally { rmSync(s.parent, { recursive: true, force: true }) }
})

test('findPairedMrs: nothing without a known forge, nothing for a sibling that fails; `forge` names a self-hosted one', async () => {
  const s = siblings({ api: 'git@git.corp.example:t/api.git', web: 'git@git.corp.example:t/web.git' }, { web: [glMr(8, 'PROJ-12 login', 'x')] })
  try {
    const mr = { title: 'PROJ-12', sourceBranch: 'x' }
    assert.deepEqual(await findPairedMrs(s.run, { repo: s.dir('api'), mr }), [], 'host name says no forge')
    assert.equal((await findPairedMrs(s.run, { repo: s.dir('api'), mr, forge: 'gitlab' })).length, 1)
    const broken = async (argv, o) => (argv[0] === 'glab' ? { code: 1, stdout: '', stderr: 'HTTP 500' } : s.run(argv, o))
    assert.deepEqual(await findPairedMrs(broken, { repo: s.dir('api'), mr, forge: 'gitlab' }), [])
  } finally { rmSync(s.parent, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- clone lookup and posting a review

test('projectOf and sameProject: https, ssh and scp-like origins; a local path has no project', () => {
  assert.deepEqual(projectOf('git@gitlab.example.com:team/sub/app.git'), { host: 'gitlab.example.com', project: 'team/sub/app' })
  assert.deepEqual(projectOf('https://GitLab.com/team/app'), { host: 'gitlab.com', project: 'team/app' })
  assert.deepEqual(projectOf('ssh://git@git.corp.example:2222/team/app.git/'), { host: 'git.corp.example', project: 'team/app' })
  assert.equal(projectOf('/tmp/x/origin.git'), null)
  assert.equal(projectOf(''), null)
  assert.equal(projectOf('https://gitlab.com/a/../b'), null)
  const want = { host: 'GitLab.com', project: 'Team/App' }
  assert.equal(sameProject('git@gitlab.com:team/app.git', want), true)
  assert.equal(sameProject('git@gitlab.com:team/other.git', want), false)
  assert.equal(sameProject('git@github.com:team/app.git', want), false)
  assert.equal(sameProject('/tmp/x', want), false)
})

test('newLinesOf: added and context lines of the new side, not removed lines; several hunks', () => {
  const patch = '@@ -1,3 +1,4 @@\n a\n-b\n+b2\n+b3\n c\n@@ -10,2 +11,2 @@\n x\n-y\n+z\n\\ No newline at end of file\n'
  assert.deepEqual([...newLinesOf(patch)], [1, 2, 3, 4, 11, 12])
  assert.deepEqual([...newLinesOf('')], [])
  assert.deepEqual([...newLinesOf(undefined)], [])
  assert.deepEqual([...newLinesOf(patch, true)], [2, 3, 12]) // only the added lines
})

test('readMrDiffs: GitLab diffs and GitHub files, all pages; a GitHub file without a patch is left out', async () => {
  const gl = fake({ code: 0, stdout: JSON.stringify([{ old_path: 'o.js', new_path: 'a.js', diff: '@@ -1 +1,2 @@\n x\n+y\n' }]) + JSON.stringify([{ new_path: 'b.js', diff: '' }]), stderr: '' })
  const r = await readMrDiffs(gl.run, 'gitlab', { cwd: '/r', iid: 7 })
  assert.deepEqual(gl.calls[0].argv, ['glab', 'api', '--paginate', 'projects/:id/merge_requests/7/diffs?per_page=100'])
  assert.deepEqual([r.files.get('a.js').oldPath, [...newLinesOf(r.files.get('a.js').diff)], r.files.get('b.js').diff], ['o.js', [1, 2], ''])
  const gh = fake({ code: 0, stdout: JSON.stringify([{ filename: 'a.js', previous_filename: 'o.js', patch: '@@ -0,0 +1 @@\n+x' }, { filename: 'img.png' }]), stderr: '' })
  const g = await readMrDiffs(gh.run, 'github', { cwd: '/r', iid: 3 })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', '--paginate', 'repos/{owner}/{repo}/pulls/3/files?per_page=100'])
  assert.deepEqual([g.files.get('a.js'), g.files.has('img.png')], [{ oldPath: 'o.js', diff: '@@ -0,0 +1 @@\n+x' }, false])
  assert.equal((await readMrDiffs(fake({ code: 1, stdout: '', stderr: 'nope' }).run, 'gitlab', { cwd: '/r', iid: 7 })).ok, false)
})

test('diffPosition: an added line has new_line only, a kept line has old_line too (from the hunk headers), a removed or outside line has none', () => {
  // hunk 1: b is removed, B1 and B2 are added; hunk 2: d2 is removed; hunk 3: y becomes z
  const patch = '@@ -1,3 +1,4 @@\n a\n-b\n+B1\n+B2\n c\n@@ -5,3 +6,2 @@\n e\n-d2\n f\n\\ No newline at end of file\n@@ -20,2 +30,2 @@\n x\n-y\n+z\n'
  assert.deepEqual(diffPosition(patch, 1), { old_line: 1, new_line: 1 }) // kept
  assert.deepEqual(diffPosition(patch, 2), { new_line: 2 }) // added
  assert.deepEqual(diffPosition(patch, 3), { new_line: 3 })
  assert.deepEqual(diffPosition(patch, 4), { old_line: 3, new_line: 4 }) // kept after a removal and two additions: old 3, new 4
  assert.deepEqual(diffPosition(patch, 6), { old_line: 5, new_line: 6 }) // second hunk starts at old 5, new 6
  assert.deepEqual(diffPosition(patch, 7), { old_line: 7, new_line: 7 }) // after the removed old line 6
  assert.deepEqual(diffPosition(patch, 30), { old_line: 20, new_line: 30 })
  assert.deepEqual(diffPosition(patch, 31), { new_line: 31 })
  for (const outside of [5, 8, 29, 99]) assert.equal(diffPosition(patch, outside), null, `line ${outside} is outside every hunk`)
  assert.equal(diffPosition('', 1), null)
  assert.equal(diffPosition(undefined, 1), null)
})

/** The reply to a read of the MR itself (postReview checks that its head is the reviewed one); null for any other call. */
const mrReply = (argv, head = 'head1') => /\/(merge_requests|pulls)\/\d+$/.test(argv.at(-1))
  ? { code: 0, stdout: JSON.stringify(argv[0] === 'glab' ? { iid: 7, diff_refs: { head_sha: head } } : { number: 3, head: { sha: head } }), stderr: '' }
  : null

test('postReview GitLab: an unchanged line inside a hunk gets old_line and new_line, a renamed file its old_path; a line outside every hunk moves to the nearest added line, a file without a diff is a general thread', async () => {
  const diffs = [
    { old_path: 'src/old.js', new_path: 'src/new.js', renamed_file: true, diff: '@@ -4,3 +4,4 @@\n keep\n+added\n keep2\n keep3\n' },
    { old_path: 'big.js', new_path: 'big.js', diff: '' }, // too large: the API left the diff out
  ]
  const posts = []
  const run = async (argv, opts) => {
    if (!argv.includes('POST')) return mrReply(argv) ?? { code: 0, stdout: JSON.stringify(diffs), stderr: '' }
    posts.push(JSON.parse(opts.stdin))
    return { code: 0, stdout: JSON.stringify({ id: posts.length }), stderr: '' }
  }
  const t = (id, file, line) => ({ id, file, line, body: `### ${id}\n\n<!-- ardhan-review:A-1:${id} -->` })
  const rendered = { summary: 'S', threads: [t('H1', 'src/new.js', 4), t('H2', 'src/new.js', 5), t('H3', 'src/new.js', 6), t('H4', 'src/new.js', 40), t('H5', 'big.js', 3)] }
  const r = await postReview(run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered })
  assert.equal(r.ok, true)
  const pos = (id) => posts.find((p) => p.body.includes(`### ${id}`)).position
  const base = { position_type: 'text', base_sha: 'base1', start_sha: 'start1', head_sha: 'head1', old_path: 'src/old.js', new_path: 'src/new.js' }
  assert.deepEqual(pos('H1'), { ...base, old_line: 4, new_line: 4 })
  assert.deepEqual(pos('H2'), { ...base, new_line: 5 })
  assert.deepEqual(pos('H3'), { ...base, old_line: 5, new_line: 6 })
  assert.deepEqual(pos('H4'), { ...base, new_line: 5 }) // line 40 is outside the hunk: the only added line is 5
  assert.match(posts.find((p) => p.body.includes('### H4')).body, /Anchored to the nearest changed line `src\/new\.js:5`; the finding is at `src\/new\.js:40`\._\n\n<!-- ardhan-review:A-1:H4 -->$/)
  assert.equal(pos('H5'), undefined, 'a file without a diff is general')
  assert.match(posts.find((p) => p.body.includes('### H5')).body, /Not attached to `big\.js:3` \(the file has no added line in the diff\); posted as a general thread/)
  assert.equal(r.posted.H4.inline, true)
  assert.deepEqual(r.posted.H1, { id: 1, inline: true })
  const files = (await readMrDiffs(run, 'gitlab', { cwd: '/repo', iid: 7 })).files
  assert.deepEqual([files.get('src/new.js').oldPath, files.get('big.js').diff], ['src/old.js', ''])
})

const RENDERED = {
  summary: '## Ardhan review\n\nVerdict: local only',
  threads: [
    { id: 'B1', file: 'src/a.js', line: 2, body: '### B1 — in the diff\n\n<!-- ardhan-review:A-1:B1 -->' },
    { id: 'H1', file: 'src/a.js', line: 99, body: '### H1 — not in the diff\n\n<!-- ardhan-review:A-1:H1 -->' },
    { id: 'M1', file: 'src/other.js', line: 4, body: '### M1 — file not in the diff\n\n<!-- ardhan-review:A-1:M1 -->' },
    { id: 'Q1', file: '', body: '### Q1 — no file\n\n<!-- ardhan-review:A-1:Q1 -->' },
  ],
}
const MR_SHAS = { headSha: 'head1', baseSha: 'base1', startSha: 'start1' }

/** A fake host: diffs are read, posts are recorded with their stdin; `failInline` refuses every position. */
function host(forge, { failInline = false, failAt, head = 'head1', diffFails = false } = {}) {
  const posts = []
  const f = fake((argv) => {
    const path = argv.find((a) => /^(projects|repos)\//.test(a))
    if (!argv.includes('POST')) return mrReply(argv, head) ?? (diffFails ? { code: 1, stdout: '', stderr: 'HTTP 500' } : { code: 0, stdout: JSON.stringify(forge === 'gitlab' ? [{ new_path: 'src/a.js', diff: '@@ -1 +1,3 @@\n a\n+b\n+c\n' }] : [{ filename: 'src/a.js', patch: '@@ -1 +1,3 @@\n a\n+b\n+c' }]), stderr: '' })
    return { code: 0, stdout: '', stderr: '', path }
  })
  const run = async (argv, opts) => {
    const r = await f.run(argv, opts)
    if (!argv.includes('POST')) return r
    const body = JSON.parse(opts.stdin)
    posts.push({ argv, path: argv.find((a) => /^(projects|repos)\//.test(a)), body, cwd: opts.cwd })
    if ((failInline && body.position) || posts.length === failAt) return { code: 1, stdout: '', stderr: 'HTTP 400 position invalid' }
    return { code: 0, stdout: JSON.stringify(forge === 'github' ? { id: 55 } : posts.at(-1).path.endsWith('/notes') ? { id: posts.length } : { id: `d${posts.length}`, notes: [{ id: posts.length }] }), stderr: '' }
  }
  return { run, posts, calls: f.calls }
}

test('postReview GitLab: no summary note; each thread a discussion, inline with the three shas when the line is in the diff or moved to the nearest added line', async () => {
  const h = host('gitlab')
  const seen = []
  const r = await postReview(h.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: RENDERED, onPosted: (k, v) => seen.push([k, v]) })
  assert.equal(r.ok, true)
  const disc = 'projects/:id/merge_requests/7/discussions'
  assert.deepEqual(h.posts.map((p) => p.path), [disc, disc, disc, disc]) // no note: the summary stays local
  assert.ok(h.posts.every((p) => !p.body.body.includes('Verdict: local only')))
  assert.deepEqual(h.posts[0].argv, ['glab', 'api', '-X', 'POST', disc, '-H', 'Content-Type: application/json', '--input', '-'])
  const base = { position_type: 'text', base_sha: 'base1', start_sha: 'start1', head_sha: 'head1', old_path: 'src/a.js', new_path: 'src/a.js' }
  assert.deepEqual(h.posts[0].body.position, { ...base, new_line: 2 })
  assert.equal(h.posts[0].body.body, RENDERED.threads[0].body, 'a thread on its own line is untouched')
  assert.deepEqual(h.posts[1].body.position, { ...base, new_line: 3 }) // line 99 → the nearest added line
  assert.match(h.posts[1].body.body, /Anchored to the nearest changed line `src\/a\.js:3`; the finding is at `src\/a\.js:99`\._\n\n<!-- ardhan-review:A-1:H1 -->$/) // said in the thread, marker last
  assert.equal(h.posts[2].body.position, undefined, 'src/other.js has no diff')
  assert.match(h.posts[2].body.body, /Not attached to `src\/other\.js:4` \(the file has no added line in the diff\); posted as a general thread\._\n\n<!-- ardhan-review:A-1:M1 -->$/)
  assert.equal(h.posts[3].body.position, undefined)
  assert.match(h.posts[3].body.body, /Not attached to a file \(the finding names no file\); posted as a general thread\._\n\n<!-- ardhan-review:A-1:Q1 -->$/, 'a thread with no file says why')
  assert.deepEqual(r.posted, { B1: { id: 'd1', inline: true }, H1: { id: 'd2', inline: true }, M1: { id: 'd3', inline: false }, Q1: { id: 'd4', inline: false } })
  assert.deepEqual(seen.map(([k]) => k), ['B1', 'H1', 'M1', 'Q1'])
  assert.ok(h.posts.every((p) => p.body.body.trimEnd().endsWith('-->')))
})

test('postReview: the nearest added line wins, the lower one on a tie, a file without a line gets the first; a deleted-only file is general', async () => {
  const patch = '@@ -1,2 +1,3 @@\n a\n+b\n c\n@@ -20,2 +21,3 @@\n x\n+y\n z\n@@ -40,2 +42,1 @@\n-gone\n k\n'
  const hostWith = (forge) => {
    const posts = []
    const run = async (argv, opts) => {
      if (!argv.includes('POST')) return mrReply(argv) ?? { code: 0, stdout: JSON.stringify(forge === 'gitlab' ? [{ new_path: 'f.js', diff: patch }, { new_path: 'del.js', diff: '@@ -1,2 +1 @@\n-x\n y\n' }] : [{ filename: 'f.js', patch }, { filename: 'del.js', patch: '@@ -1,2 +1 @@\n-x\n y' }]), stderr: '' }
      posts.push(JSON.parse(opts.stdin))
      return { code: 0, stdout: JSON.stringify({ id: posts.length }), stderr: '' }
    }
    return { run, posts }
  }
  const t = (id, file, line) => ({ id, file, line, body: `### ${id}\n\n<!-- ardhan-review:A-1:${id} -->` })
  const rendered = { summary: '', threads: [t('H1', 'f.js', 12), t('H2', 'f.js', 40), t('H3', 'f.js'), t('H4', 'f.js', 21), t('H5', 'del.js', 5)] }
  // added lines are 2 and 22; 12 is 10 from 2 and 10 from 22: the tie goes to the lower one
  const gl = hostWith('gitlab')
  assert.equal((await postReview(gl.run, 'gitlab', { cwd: '/r', iid: 7, mr: MR_SHAS, rendered })).ok, true)
  assert.deepEqual(gl.posts.map((p) => p.position?.new_line), [2, 22, 2, 21, undefined])
  assert.equal(gl.posts[3].body.includes('Anchored'), false) // line 21 is in the diff (context): untouched
  const gh = hostWith('github')
  const r = await postReview(gh.run, 'github', { cwd: '/r', iid: 3, mr: MR_SHAS, rendered })
  assert.deepEqual(gh.posts[0].comments.map((c) => [c.path, c.line]), [['f.js', 2], ['f.js', 22], ['f.js', 2], ['f.js', 21]])
  assert.match(gh.posts[0].body, /^### H5[\s\S]*Not attached to `del\.js:5` \(the file has no added line in the diff\)/)
  assert.deepEqual(r.posted, { review: { id: 1, inline: ['H1', 'H2', 'H3', 'H4'] } })
})

test('postReview GitLab: a refused inline position is an error, not a general thread; a failure stops and a retry posts only the rest', async () => {
  const h = host('gitlab', { failInline: true })
  const r = await postReview(h.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: RENDERED })
  assert.equal(r.ok, false)
  assert.match(r.error, /^thread B1: HTTP 400 position invalid/)
  assert.deepEqual([h.posts.length, r.posted], [1, {}], 'one attempt, no second discussion without a position')
  const bad = host('gitlab', { failAt: 3 }) // the third thread fails
  const first = await postReview(bad.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: RENDERED })
  assert.equal(first.ok, false)
  assert.match(first.error, /^thread M1: HTTP 400/)
  assert.deepEqual(Object.keys(first.posted), ['B1', 'H1'])
  assert.equal(bad.posts.length, 3)
  const again = host('gitlab')
  const second = await postReview(again.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: RENDERED, done: first.posted })
  assert.equal(second.ok, true)
  assert.deepEqual(again.posts.map((p) => p.body.body.match(/ardhan-review:A-1:(\w+)/)[1]), ['M1', 'Q1']) // no second B1 or H1
  const none = await postReview(host('gitlab', { failAt: 1 }).run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: { summary: 'S', threads: [RENDERED.threads[3]] } })
  assert.match(none.error, /^thread Q1: /)
  const clean = host('gitlab')
  assert.deepEqual(await postReview(clean.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: { summary: 'S', threads: [] } }), { ok: true, posted: {} })
  assert.equal(clean.calls.length, 0, 'a review without findings makes no call at all')
  const all = host('gitlab')
  assert.deepEqual(await postReview(all.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: RENDERED, done: second.posted }), { ok: true, posted: second.posted })
})

test('postReview: a draft of an older head is refused before any call writes; so are missing commit ids and an unreadable diff', async () => {
  for (const forge of ['gitlab', 'github']) {
    const moved = host(forge, { head: 'head2' }) // a push after the review
    const r = await postReview(moved.run, forge, { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: RENDERED })
    assert.equal(r.ok, false)
    assert.match(r.error, /MR head moved from head1 to head2 since the review[\s\S]*review again\. Nothing was posted/)
    assert.deepEqual([moved.posts.length, r.posted], [0, {}])
    assert.equal(moved.calls.some((c) => c.argv.some((a) => /\/(diffs|files)/.test(a))), false, 'the diff of another head is never read')
    const bare = host(forge)
    assert.match((await postReview(bare.run, forge, { cwd: '/repo', iid: 3, mr: {}, rendered: RENDERED })).error, /no MR commit ids/)
    assert.equal(bare.calls.length, 0)
    const blind = host(forge, { diffFails: true })
    assert.match((await postReview(blind.run, forge, { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: RENDERED })).error, /^could not read the MR diff: /)
    assert.equal(blind.posts.length, 0)
  }
  const resume = host('gitlab', { head: 'head2' }) // a retry after a push: the rest is not posted either
  assert.equal((await postReview(resume.run, 'gitlab', { cwd: '/repo', iid: 7, mr: MR_SHAS, rendered: RENDERED, done: { B1: { id: 'd1', inline: true } } })).ok, false)
})

test('a review whose notes do not fit is refused whole: nothing is posted, nothing is cut', async () => {
  const long = { summary: 'S', threads: [{ id: 'B1', file: 'src/a.js', line: 2, body: `### B1 — big\n\n${'x'.repeat(NOTE_MAX)}\n\n<!-- ardhan-review:A-1:B1 -->` }] }
  for (const forge of ['gitlab', 'github']) {
    const h = host(forge)
    const r = await postReview(h.run, forge, { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: long })
    assert.equal(r.ok, false)
    assert.match(r.error, /too long to post as it is: thread B1 \(\d+ characters\)/)
    assert.match(r.error, /nothing was posted/)
    assert.equal(h.posts.length, 0)
  }
  assert.match(reviewTooLong('gitlab', long), /thread B1/)
  assert.equal(reviewTooLong('gitlab', RENDERED), '')
  assert.equal(reviewTooLong('github', RENDERED), '')
  // the summary is not posted: its length does not count
  assert.equal(reviewTooLong('gitlab', { summary: 's'.repeat(NOTE_MAX * 2), threads: [] }), '')
  // GitHub: threads that are each small enough can still not fit together in the review body, GitLab posts them as separate notes
  const many = { summary: 's', threads: Array.from({ length: 4 }, (_, i) => ({ id: `H${i + 1}`, file: '', body: 'y'.repeat(NOTE_MAX / 2) })) }
  assert.equal(reviewTooLong('gitlab', many), '')
  assert.match(reviewTooLong('github', many), /the review body, every thread that is not inline, together/)
})

test('postReview GitHub: one review, no summary, inline threads as line comments (moved to the nearest added line), the rest in the body', async () => {
  const h = host('github')
  const r = await postReview(h.run, 'github', { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: RENDERED })
  assert.equal(r.ok, true)
  assert.equal(h.posts.length, 1)
  assert.deepEqual(h.posts[0].argv, ['gh', 'api', '-X', 'POST', 'repos/{owner}/{repo}/pulls/3/reviews', '--input', '-'])
  const b = h.posts[0].body
  assert.deepEqual([b.event, b.commit_id], ['COMMENT', 'head1'])
  assert.deepEqual(b.comments.map((c) => [c.path, c.line, c.side]), [['src/a.js', 2, 'RIGHT'], ['src/a.js', 3, 'RIGHT']])
  assert.equal(b.comments[0].body, RENDERED.threads[0].body)
  assert.match(b.comments[1].body, /Anchored to the nearest changed line `src\/a\.js:3`; the finding is at `src\/a\.js:99`/)
  assert.ok(!b.body.includes('Verdict: local only'), 'the summary is not posted')
  assert.match(b.body, /^### M1 — file not in the diff[\s\S]*Not attached to `src\/other\.js:4` \(the file has no added line in the diff\)[\s\S]*---\n\n### Q1 — no file[\s\S]*Not attached to a file \(the finding names no file\)/)
  assert.ok(!b.body.includes('### H1') && !b.body.includes('### B1'))
  assert.deepEqual(r.posted, { review: { id: 55, inline: ['B1', 'H1'] } })
  assert.equal((await postReview(h.run, 'github', { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: RENDERED, done: r.posted })).ok, true)
  assert.equal(h.posts.length, 1, 'a review that went up is not posted twice')
  const failing = await postReview(host('github', { failAt: 1 }).run, 'github', { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: RENDERED })
  assert.match(failing.error, /^the review: HTTP 400/)
  const clean = host('github')
  assert.deepEqual(await postReview(clean.run, 'github', { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: { summary: 'S', threads: [] } }), { ok: true, posted: {} })
  assert.equal(clean.calls.length, 0, 'no threads: no call at all, not even the diff read')
  const sent = host('github')
  await postReview(sent.run, 'github', { cwd: '/repo', iid: 3, mr: MR_SHAS, rendered: RENDERED, done: r.posted })
  assert.equal(sent.calls.length, 0, 'a review that went up is not read or posted again')
})

// ---------------------------------------------------------------- the user, reviewers

test('currentUser: glab api user → username, gh api user → login; a failed read, bad JSON or no name is { ok: false }', async () => {
  const gl = fake({ code: 0, stdout: '{"id":1,"username":"ann"}', stderr: '' })
  assert.deepEqual(await currentUser(gl.run, 'gitlab', { cwd: '/wt' }), { ok: true, login: 'ann' })
  assert.deepEqual(gl.calls[0].argv, ['glab', 'api', 'user'])
  const gh = fake({ code: 0, stdout: '{"login":"bob"}', stderr: '' })
  assert.deepEqual(await currentUser(gh.run, 'github', { cwd: '/wt' }), { ok: true, login: 'bob' })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'api', 'user'])
  assert.equal((await currentUser(fake({ code: 1, stdout: '', stderr: '401 Unauthorized' }).run, 'gitlab', { cwd: '/wt' })).ok, false)
  assert.equal((await currentUser(fake({ code: 0, stdout: 'https://x.example/mr/1', stderr: '' }).run, 'gitlab', { cwd: '/wt' })).ok, false)
  assert.match((await currentUser(fake({ code: 0, stdout: '{}', stderr: '' }).run, 'github', { cwd: '/wt' })).error, /named no login/)
  assert.equal((await currentUser(async () => { throw new Error('spawn gh ENOENT') }, 'github', { cwd: '/wt' })).ok, false)
})

test('listMyOpenMrs on GitHub reads the login through currentUser and keeps only that author\'s PRs', async () => {
  const f = fake((argv) => (argv.includes('user')
    ? { code: 0, stdout: '{"login":"me"}', stderr: '' }
    : { code: 0, stdout: JSON.stringify([{ number: 1, user: { login: 'me' }, state: 'open', head: {}, base: {} }, { number: 2, user: { login: 'you' }, state: 'open', head: {}, base: {} }]), stderr: '' }))
  const r = await listMyOpenMrs(f.run, 'github', { cwd: '/wt' })
  assert.deepEqual(r.mrs.map((m) => m.iid), [1])
  assert.deepEqual(f.calls[0].argv, ['gh', 'api', 'user'])
  const down = await listMyOpenMrs(fake({ code: 1, stdout: '', stderr: 'no auth' }).run, 'github', { cwd: '/wt' })
  assert.equal(down.ok, false)
})

test('createDraft passes --assignee and no --reviewer when given an assignee only', async () => {
  const gl = fake()
  await createDraft(gl.run, 'gitlab', { ...OPTS, assignee: 'ann' })
  assert.ok(gl.calls[0].argv.join(' ').includes('--assignee ann') && !gl.calls[0].argv.includes('--reviewer'))
  const gh = fake()
  await createDraft(gh.run, 'github', { ...OPTS, assignee: 'bob' })
  assert.ok(gh.calls[0].argv.join(' ').includes('--assignee bob') && !gh.calls[0].argv.includes('--reviewer'))
})

test('addReviewer: glab adds with a + prefix and gh with --add-reviewer, so no reviewer is removed; a failure is { ok: false }', async () => {
  const gl = fake()
  assert.deepEqual(await addReviewer(gl.run, 'gitlab', { cwd: '/wt', branch: 'b', login: 'ann' }), { ok: true })
  assert.deepEqual(gl.calls[0].argv, ['glab', 'mr', 'update', 'b', '--reviewer', '+ann'])
  const gh = fake()
  await addReviewer(gh.run, 'github', { cwd: '/wt', branch: 'b', login: 'bob' })
  assert.deepEqual(gh.calls[0].argv, ['gh', 'pr', 'edit', 'b', '--add-reviewer', 'bob'])
  assert.deepEqual(await addReviewer(fake({ code: 1, stdout: '', stderr: 'user not found' }).run, 'github', { cwd: '/wt', branch: 'b', login: 'x' }), { ok: false, error: 'user not found' })
})

const lastMerged = (forge, rows) => fake({ code: 0, stdout: JSON.stringify(forge === 'gitlab' ? rows.map((r) => ({ iid: 1, reviewers: r.map((u) => (typeof u === 'string' ? { username: u } : u)) })) : rows.map((r) => ({ latestReviews: r.filter((u) => !u.req).map((u) => ({ author: typeof u === 'string' ? { login: u } : u })), reviewRequests: r.filter((u) => u.req).map((u) => ({ login: u.req })) }))), stderr: '' })

test('recentReviewers (GitLab): the reviewers of the last 30 merged MRs, most frequent first, each once per MR; self, bots and bot-flagged accounts left out', async () => {
  const f = lastMerged('gitlab', [
    ['alice', 'me'], ['alice', 'alice', 'bob'], ['bob', 'dependabot', { username: 'ci-svc', bot: true }, 'renovate[bot]'], ['carol'], ['alice', 'Me'],
    // every kind of bot: a flag the forge sets, a bot-like suffix, a service login with or without [bot], any case
    ['carol', { username: 'a1', is_bot: true }, { username: 'a2', isBot: true }, { username: 'a3', __typename: 'Bot' }, { username: 'a4', type: 'Bot' }, 'deploy-bot', 'Build-BOT', 'robot', 'a5[bot]'],
    ['renovate', 'Renovate', 'github-actions', 'GitHub-Actions[bot]', 'copilot', 'Copilot', 'coderabbitai', 'CodeRabbitAI[bot]', 'carol'],
  ])
  const r = await recentReviewers(f.run, 'gitlab', { cwd: '/wt', self: 'me' })
  assert.deepEqual(r, { ok: true, reviewers: [{ login: 'alice', count: 3 }, { login: 'carol', count: 3 }, { login: 'bob', count: 2 }] })
  assert.deepEqual(f.calls[0].argv, ['glab', 'api', 'projects/:id/merge_requests?state=merged&order_by=updated_at&per_page=30'])
})

test('recentReviewers (GitHub): latestReviews and reviewRequests of the last 30 merged PRs; self and bots left out; none found is an empty list', async () => {
  const f = lastMerged('github', [['alice', { req: 'bob' }], [{ login: 'bob' }, { login: 'github-actions[bot]', is_bot: true }, 'me'], [{ login: 'copilot-bot' }],
    [{ login: 'b1', isBot: true }, { login: 'b2', __typename: 'Bot' }, { login: 'b3', type: 'Bot' }, 'dependabot', 'renovate', 'Renovate[bot]', 'github-actions', 'copilot', 'Copilot', 'coderabbitai', 'coderabbitai[bot]', { req: 'copilot' }, { req: 'renovate' }]])
  const r = await recentReviewers(f.run, 'github', { cwd: '/wt', self: 'me' })
  assert.deepEqual(r, { ok: true, reviewers: [{ login: 'bob', count: 2 }, { login: 'alice', count: 1 }] })
  assert.deepEqual(f.calls[0].argv, ['gh', 'pr', 'list', '--state', 'merged', '--limit', '30', '--json', 'latestReviews,reviewRequests'])
  assert.deepEqual(await recentReviewers(fake({ code: 0, stdout: '[]', stderr: '' }).run, 'github', { cwd: '/wt' }), { ok: true, reviewers: [] })
})

test('recentReviewers: an account the forge flags as a bot is a bot in every entry, whatever the case or the entry kind (login-only request, plain GitLab name)', async () => {
  const gh = lastMerged('github', [[{ login: 'ci-service', __typename: 'Bot' }, { req: 'CI-Service' }, 'bob'], [{ req: 'ci-service' }], [{ req: 'ci-service' }, 'bob']])
  assert.deepEqual(await recentReviewers(gh.run, 'github', { cwd: '/wt', self: 'me' }), { ok: true, reviewers: [{ login: 'bob', count: 2 }] })
  const gl = lastMerged('gitlab', [[{ username: 'ci-svc', is_bot: true }], ['Ci-Svc'], ['ci-svc', 'amy']])
  assert.deepEqual(await recentReviewers(gl.run, 'gitlab', { cwd: '/wt', self: 'me' }), { ok: true, reviewers: [{ login: 'amy', count: 1 }] })
})

test('recentReviewers: a failed or unreadable list is { ok: false }, never a guess', async () => {
  assert.equal((await recentReviewers(fake({ code: 1, stdout: '', stderr: 'boom' }).run, 'gitlab', { cwd: '/wt' })).ok, false)
  assert.equal((await recentReviewers(fake({ code: 0, stdout: 'not json', stderr: '' }).run, 'github', { cwd: '/wt' })).ok, false)
})

test('addAssignee adds without replacing: glab uses the + prefix, gh uses --add-assignee', async () => {
  const lab = fake()
  await addAssignee(lab.run, 'gitlab', { cwd: '/wt', branch: '7', login: 'ann' })
  assert.deepEqual(lab.calls[0].argv, ['glab', 'mr', 'update', '7', '--assignee', '+ann'])
  const hub = fake()
  await addAssignee(hub.run, 'github', { cwd: '/wt', branch: 'b', login: 'ann' })
  assert.deepEqual(hub.calls[0].argv, ['gh', 'pr', 'edit', 'b', '--add-assignee', 'ann'])
})

test('readBody returns the assignee logins; a host answer with no list is undefined, never an empty list', async () => {
  const lab = fake({ code: 0, stdout: JSON.stringify({ web_url: 'u', description: 'd', assignees: [{ username: 'bob' }] }) })
  assert.deepEqual(await readBody(lab.run, 'gitlab', { cwd: '/wt', branch: 'b' }), { ok: true, url: 'u', body: 'd', assignees: ['bob'] })
  const hub = fake({ code: 0, stdout: JSON.stringify({ url: 'u', body: 'd', assignees: [] }) })
  assert.deepEqual((await readBody(hub.run, 'github', { cwd: '/wt', branch: 'b' })).assignees, [])
  assert.ok(hub.calls[0].argv.includes('body,url,assignees'))
  const none = fake({ code: 0, stdout: JSON.stringify({ web_url: 'u', description: 'd' }) })
  assert.equal((await readBody(none.run, 'gitlab', { cwd: '/wt', branch: 'b' })).assignees, undefined)
})
