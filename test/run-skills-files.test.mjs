// The bundled run skills: the 10 under skills/run/core, the 11 under skills/run/stack, the 5 under skills/run/design and the 3 under
// skills/run/review (shape, size,
// no repeated brief rules, a notices entry each), the phase-1 wording fixes, and the per-brief size limits on the real files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRIEF_MAX_CHARS, DESIGN_MAX_CHARS, MAX_CORE, MAX_DESIGN, MAX_REVIEW, MAX_STACK, REVIEW_MAX_CHARS, STACK_MAX_CHARS, runSkills } from '../src/run-skills.js'

const runDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'run')
const coreDir = join(runDir, 'core')
const NAMES = ['acceptance-criteria', 'search-first', 'tdd', 'minimal-implementation', 'surgical-patch', 'safe-refactor', 'debugging', 'review-lenses', 'security-review', 'resolve-conflicts']
const stackDir = join(runDir, 'stack')
const STACK = ['go', 'vue', 'python', 'react-native', 'react', 'sql-migrations', 'api', 'deploy', 'e2e', 'laravel', 'dotnet']
const designDir = join(runDir, 'design')
const DESIGN = ['craft-floor', 'expo-native-ui', 'shadcn', 'match-existing-ui'] // the names `skills.design` may pick
const UI = 'ui-principles' // loaded after the picked design skill
const LIMIT = 4000 // chars per core skill
// Rules src/briefs.js already states for every brief; a skill must not repeat them.
const REPEATED = [
  [/commit/i, 'commit rules'],
  [/amend/i, 'amend rule'],
  [/force/i, 'force rule'],
  [/--no-verify/, '--no-verify'],
  [/weaken/i, 'do not weaken tests'],
  [/AGENTS\.md|CLAUDE\.md|\.cursorrules/, 'read the repo rule files'],
  [/BLOCKED:/, 'BLOCKED:'],
  [/tests? that prove|focused test|ran and passed|fast checks/i, 'add tests and run checks'],
  [/\b(CRITICAL|MAJOR|MINOR)\b/, 'the reviewer severity scale (each brief sets its own)'],
]

test('skills/run/core holds exactly the 10 core files', () => {
  assert.deepEqual(readdirSync(coreDir).sort(), NAMES.map((n) => `${n}.md`).sort())
})

for (const name of NAMES) {
  test(`core/${name}: Sources line, size, no repeated brief rules`, () => {
    const text = readFileSync(join(coreDir, `${name}.md`), 'utf8')
    assert.match(text.split('\n')[0], /^Sources:/)
    assert.ok(text.length <= LIMIT, `${name} is ${text.length} chars, limit ${LIMIT}`)
    for (const [re, what] of REPEATED) assert.doesNotMatch(text, re, `${name} repeats a brief rule: ${what}`)
  })
}

test('THIRD_PARTY_NOTICES.md covers every core file with upstream, licence and notice', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  for (const name of NAMES) {
    const m = notices.match(new RegExp(`^### core/${name}\\.md\\n([\\s\\S]*?)(?=^#{2,3} |$(?![\\s\\S]))`, 'm'))
    assert.ok(m, `no notices entry for core/${name}.md`)
    const body = m[1]
    const upstream = body.match(/^- Upstream: (.+)$/m)?.[1]
    assert.ok(upstream, `${name}: no Upstream line`)
    assert.ok(/^new\b/.test(upstream) || /https:\/\/github\.com\/[\w.-]+\/[\w.-]+, path/.test(upstream), `${name}: upstream needs a repo URL and path, or "new"`)
    assert.match(body, /^- Licence: (MIT|Apache-2\.0)\b/m, `${name}: licence`)
    assert.match(body, /^- Notice: .+$/m, `${name}: notice`)
    if (name === 'debugging') assert.match(body, /NousResearch\/hermes-agent[\s\S]*Copyright \(c\) 2025 Nous Research/, 'debugging: Hermes upstream and copyright')
    if (!/^new\b/.test(upstream)) assert.match(body, /^- Notice: .*Copyright (\(c\) )?\d{4} \S/m, `${name}: upstream copyright`)
  }
})

test('skills/run/stack holds exactly the 11 stack files', () => {
  assert.deepEqual(readdirSync(stackDir).sort(), STACK.map((n) => `${n}.md`).sort())
})

for (const name of STACK) {
  test(`stack/${name}: Sources line with a commit, size, no repeated brief rules`, () => {
    const text = readFileSync(join(stackDir, `${name}.md`), 'utf8')
    assert.match(text.split('\n')[0], /^Sources:/)
    assert.match(text.split('\n')[0], /\b[0-9a-f]{7,40}\b/, `${name}: the Sources line cites no commit`)
    assert.ok(text.length <= STACK_MAX_CHARS, `${name} is ${text.length} chars, limit ${STACK_MAX_CHARS}`)
    for (const [re, what] of REPEATED) assert.doesNotMatch(text, re, `${name} repeats a brief rule: ${what}`)
  })
}

// Read-only briefs (cross-check, MR cross-check) forbid running tests, formatters, builds, migrations and databases: a stack skill
// that names such a check must say it applies only when the brief allows running commands.
const RUNS_CHECKS = ['go', 'python', 'react', 'react-native', 'sql-migrations', 'deploy', 'laravel', 'dotnet']

test('stack files: checks are conditional on the brief allowing commands; SQL profiling never executes writes unprotected', () => {
  for (const name of RUNS_CHECKS) {
    const text = readFileSync(join(stackDir, `${name}.md`), 'utf8')
    assert.match(text, /only when this brief lets you run commands\. In a read-only brief/, `${name}: unconditional checks`)
  }
  const sql = readFileSync(join(stackDir, 'sql-migrations.md'), 'utf8')
  assert.doesNotMatch(sql, /explain \(analyze/i, 'sql: explain analyze as the default profiling advice')
  assert.match(sql, /plain `explain` first[\s\S]*`explain analyze` executes the statement[\s\S]*disposable database/)
  assert.match(sql, /on a disposable database only/)
  assert.doesNotMatch(readFileSync(join(stackDir, 'go.md'), 'utf8'), /^- Run `go test/m)
})

// vercel-labs/agent-skills has no LICENSE file and no copyright line (checked upstream at the pinned commit); its SKILL.md files only
// say `license: MIT`. These two entries are the one named exception to the "upstream copyright" rule; no copyright is invented.
const NO_UPSTREAM_COPYRIGHT = new Set(['react', 'react-native'])

test('THIRD_PARTY_NOTICES.md covers every stack file with upstream URL, path, pinned commit, licence and notice', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  for (const name of STACK) {
    const m = notices.match(new RegExp(`^### stack/${name}\\.md\\n([\\s\\S]*?)(?=^#{2,3} |$(?![\\s\\S]))`, 'm'))
    assert.ok(m, `no notices entry for stack/${name}.md`)
    const body = m[1]
    const upstream = body.match(/^- Upstream: (.+)$/m)?.[1]
    assert.ok(upstream, `${name}: no Upstream line`)
    assert.match(upstream, /https:\/\/github\.com\/[\w.-]+\/[\w.-]+, paths? `[^`]+`.*, commit [0-9a-f]{40}\b/, `${name}: upstream needs a repo URL, path and pinned commit`)
    assert.match(body, /^- Licence: MIT\b/m, `${name}: licence`)
    assert.match(body, /^- Notice: .+$/m, `${name}: notice`)
    if (NO_UPSTREAM_COPYRIGHT.has(name)) assert.match(body, /^- Notice: none\b.*no copyright line/m, `${name}: the exception must say so`)
    else assert.match(body, /^- Notice: .*Copyright (\(c\) )?(\d{4}|\.NET Foundation) \S/m, `${name}: upstream copyright`)
  }
})

test('THIRD_PARTY_NOTICES.md has the verbatim licence texts for supabase and dotnet, and says vercel has none', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const section = (head) => notices.match(new RegExp(`^### ${head}[^\\n]*\\n([\\s\\S]*?)(?=^#{2,3} |$(?![\\s\\S]))`, 'm'))?.[1]
  const supabase = section('supabase')
  assert.match(supabase, /Copyright \(c\) 2026 Supabase\n/)
  assert.match(supabase, /Permission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\./)
  const dotnet = section('dotnet')
  assert.match(dotnet, /Copyright \(c\) \.NET Foundation and Contributors\n/)
  assert.match(dotnet, /Permission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\./)
  assert.match(section('vercel-labs/agent-skills'), /no LICENSE, NOTICE or COPYING file and no copyright line[\s\S]*`license: MIT`/)
})

test('core/debugging: the debugger names the repro command and varies inputs, it writes no test, harness or config cut', () => {
  const text = readFileSync(join(coreDir, 'debugging.md'), 'utf8')
  const step = (n) => text.match(new RegExp(`^${n}\\. (.+)$`, 'm'))?.[1]
  assert.match(step(2), /find or name the repro command for the repairer/i)
  assert.match(step(3), /vary the command's inputs, not files/i)
  for (const n of [2, 3]) {
    assert.doesNotMatch(step(n), /harness|write a test|build a|cut\b.*config|config.*one at a time/i, `step ${n} still has the phase-1 wording`)
  }
})

test('core/acceptance-criteria: assumptions and blocking decisions go to Risks', () => {
  const text = readFileSync(join(coreDir, 'acceptance-criteria.md'), 'utf8')
  assert.match(text, /Assumptions and blocking decisions go under Risks/)
  assert.doesNotMatch(text, /Out \([^)]*\); assumptions; blocking decisions/)
})

test('core/acceptance-criteria: criteria for state that changes under the user, and for a screen change', () => {
  const text = readFileSync(join(coreDir, 'acceptance-criteria.md'), 'utf8')
  const bullet = (re) => text.split('\n').find((l) => l.startsWith('- ') && re.test(l))
  const state = bullet(/state that can change under the user/)
  assert.ok(state, 'no state-change bullet')
  assert.match(state, /sign-in or sessions, deletes, once-per-period locks or async requests/)
  for (const x of ['another account or a sign-out while the view is open', 'a late response after a newer one', 'a retry that must not change mode', 'a storage write that fails', 'a remount after a delete']) assert.ok(state.includes(x), x)
  const screen = bullet(/For a screen change/)
  assert.ok(screen, 'no screen-change bullet')
  for (const x of ['main action', 'any destructive action', 'every state the screen has', 'real target width', 'Real test cases for those states']) assert.ok(screen.includes(x), x)
})

test('review/tester: per-case viewport, extension Chromium, judge each case against its expected text and AC', () => {
  const text = readFileSync(join(reviewDir, 'tester.md'), 'utf8')
  assert.match(text, /Screenshots: take a case's shots at its own viewport \(`<w>x<h>`[^\n]*\), else 1400x900\./)
  assert.match(text, /A case whose surface names a browser extension runs in Playwright's Chromium \(the repo's, or one under `~\/\.cache\/ms-playwright`\)[^\n]*`--disable-extensions-except=<dir>` and `--load-extension=<dir>`\. Never branded `google-chrome`/)
  assert.match(text, /Judge each case against what its expected text and its AC require, not a stricter rule: platform behaviour the case does not forbid is a pass[^\n]*native modal `<dialog>`/)
})

test('design files lose only the lines that ui-principles repeats', () => {
  const read = (n) => readFileSync(join(designDir, `${n}.md`), 'utf8')
  assert.doesNotMatch(read('match-existing-ui'), /Handle the states the neighbours handle/)
  assert.doesNotMatch(read('craft-floor'), /^- States: hover, disabled, loading, error, empty/m)
  assert.match(read('craft-floor'), /^- Controls: enabled controls show a hover state, and every control does what its label says/m) // the checks ui-principles does not repeat survive
  assert.doesNotMatch(read('expo-native-ui'), /four states: loading, error, empty and content/)
  assert.doesNotMatch(read('shadcn'), /Use built-in variants before custom styles/)
  assert.match(read('shadcn'), /^3\. Use semantic colors/m) // the list is renumbered, nothing else moved
})

test('core/resolve-conflicts: intent from history, MR and ticket; keep both; merge goal and trade-off; no new behaviour; no stage or abort step', () => {
  const text = readFileSync(join(coreDir, 'resolve-conflicts.md'), 'utf8')
  assert.match(text, /intent/i)
  assert.match(text, /git history/i)
  assert.match(text, /MR title and description/)
  assert.match(text, /ticket or issue the MR text or a log message names/)
  assert.match(text, /Keep both intents/)
  assert.match(text, /pick the side that matches the merge goal/)
  assert.match(text, /State the trade-off/)
  assert.match(text, /only when the merge goal clearly settles it/)
  assert.match(text, /does not settle which side wins[^]*do not guess[^]*decision only a person can make/)
  assert.match(text, /same behaviour in different code[^]*two locks for one file[^]*keep the target branch's version[^]*drop the MR's duplicate[^]*point the MR's callers at the target's version[^]*Never delete the target's code/)
  assert.match(text, /Invent no new behaviour/)
  assert.doesNotMatch(text, /\b(stage|staged|staging|abort|--abort|git add)\b/i)
})

test('bug-class lenses: TOCTOU, read-then-write, unbounded input, state machine, overflow in security-review and review-lenses', () => {
  for (const name of ['security-review', 'review-lenses']) {
    const text = readFileSync(join(coreDir, `${name}.md`), 'utf8')
    assert.match(text, /TOCTOU/, name)
    assert.match(text, /read-then-write without a lock, transaction or unique constraint/, name)
    assert.match(text, /[Uu]nbounded loops, queries, uploads and pagination/, name)
    assert.match(text, /state-machine violations/i, name)
    assert.match(text, /numeric overflow/i, name)
  }
})

test('debugging and tdd: a regression test only at a seam that reproduces the real bug; a missing seam is the finding', () => {
  for (const name of ['debugging', 'tdd']) {
    const text = readFileSync(join(coreDir, `${name}.md`), 'utf8')
    assert.match(text, /regression test goes only at a seam that reproduces the real bug/, name)
    assert.match(text, /report the missing seam as the finding/, name)
  }
})

test('core/debugging: perf baseline before bisecting, logs are not the tool, secrets shown as <REDACTED>', () => {
  const text = readFileSync(join(coreDir, 'debugging.md'), 'utf8')
  assert.match(text, /measure a baseline before you bisect: a timing harness, a profiler, or the query plan/)
  assert.match(text, /Logs are not the tool/)
  assert.match(text, /secret, token and auth header as `<REDACTED>`/)
})

test('THIRD_PARTY_NOTICES.md: mattpocock/skills and getsentry/skills pinned, with copyright and licence texts', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const header = notices.slice(0, notices.indexOf('## Files'))
  assert.match(header, /https:\/\/github\.com\/mattpocock\/skills, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e\b/)
  assert.match(header, /https:\/\/github\.com\/getsentry\/skills, commit a582c51ee29d0f35e6ac321340796f77d43da733\b/)
  const entry = (name) => notices.match(new RegExp(`^### core/${name}\\.md\\n([\\s\\S]*?)(?=^#{2,3} |$(?![\\s\\S]))`, 'm'))[1]
  const rc = entry('resolve-conflicts')
  assert.match(rc, /https:\/\/github\.com\/mattpocock\/skills, path `docs\/engineering\/resolving-merge-conflicts\.md`, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e/)
  assert.match(rc, /^- Licence: MIT\b/m)
  assert.match(rc, /^- Notice: Copyright \(c\) 2026 Matt Pocock$/m)
  for (const name of ['debugging', 'tdd']) assert.match(entry(name), /mattpocock\/skills, path `skills\/engineering\/diagnosing-bugs\/SKILL\.md`, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e[\s\S]*Copyright \(c\) 2026 Matt Pocock/, name)
  for (const name of ['security-review', 'review-lenses']) assert.match(entry(name), /getsentry\/skills, path `skills\/find-bugs\/SKILL\.md`, commit a582c51ee29d0f35e6ac321340796f77d43da733[\s\S]*Apache-2\.0[\s\S]*Copyright 2025 Functional Software, Inc\. dba Sentry/, name)
  const texts = notices.slice(notices.indexOf('## Licence texts'))
  const mp = sectionOf(texts, 'mattpocock/skills')
  assert.match(mp, /MIT License\n\nCopyright \(c\) 2026 Matt Pocock\n/)
  assert.match(mp, /Permission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\./)
  const sentry = sectionOf(texts, 'getsentry/skills')
  assert.match(sentry, /Apache License\n\s+Version 2\.0, January 2004/)
  assert.match(sentry, /END OF TERMS AND CONDITIONS\n\n\s+Copyright 2025 Functional Software, Inc\. dba Sentry\n/)
  assert.match(sentry, /no NOTICE file/)
})

// ---------------------------------------------------------------- design tier

test('skills/run/design holds exactly the 5 design files', () => {
  assert.deepEqual(readdirSync(designDir).sort(), [...DESIGN, UI].map((n) => `${n}.md`).sort())
})

// A design brief runs in a build worktree, but a read-only brief must not be told to run anything; no bundled text may drive the
// impeccable binary or its scripts, inject command output, or tell the agent to load another skill.
const RUNS_COMMANDS = /\b(npx|pnpm|bunx|npm|yarn)\b/
const ONLY_WHEN = /only when this brief lets you run commands\. In a read-only brief/

for (const name of [...DESIGN, UI]) {
  test(`design/${name}: Sources line, size, no repeated brief rules, no scripts, binary or other skills, commands conditional`, () => {
    const text = readFileSync(join(designDir, `${name}.md`), 'utf8')
    const [first, ...rest] = text.split('\n')
    const body = rest.join('\n')
    assert.match(first, /^Sources:/)
    if (name === 'match-existing-ui') assert.match(first, /\bnew\b/, 'match-existing-ui: Sources says new')
    else assert.match(first, /\b[0-9a-f]{40}\b/, `${name}: the Sources line cites no pinned commit`)
    assert.ok(text.length <= DESIGN_MAX_CHARS, `${name} is ${text.length} chars, limit ${DESIGN_MAX_CHARS}`)
    for (const [re, what] of REPEATED) assert.doesNotMatch(text, re, `${name} repeats a brief rule: ${what}`)
    assert.doesNotMatch(text, /scripts\//, `${name}: names scripts/`)
    assert.doesNotMatch(body, /impeccable/i, `${name}: names the impeccable binary or a command of it`)
    assert.doesNotMatch(text, /!`/, `${name}: command-output injection`)
    assert.doesNotMatch(text, /\{\{/, `${name}: an unresolved template variable`)
    assert.doesNotMatch(body, /\bskills?\b/i, `${name}: mentions another skill to load`)
    if (RUNS_COMMANDS.test(text)) {
      assert.match(text, ONLY_WHEN, `${name}: names a command without the read-only condition`)
      assert.ok(text.search(ONLY_WHEN) < text.search(RUNS_COMMANDS), `${name}: a command comes before the condition`)
    }
  })
}

test('design/expo-native-ui gates React and Expo APIs on installed packages; design/craft-floor yields to the brief', () => {
  const expo = readFileSync(join(designDir, 'expo-native-ui.md'), 'utf8')
  assert.match(expo, /bare React Native app[^\n]*keep their existing equivalents/)
  assert.match(expo, /On React 19 or later, `React\.use`[^\n]*React 18 keep `useContext`/)
  assert.match(expo, /When `expo-router` is installed, `Color`/)
  assert.doesNotMatch(expo, /^- `process\.env\.EXPO_OS`/m, 'EXPO_OS is gated on the SDK')
  const craft = readFileSync(join(designDir, 'craft-floor.md'), 'utf8')
  assert.doesNotMatch(craft, /This is a ban|no brief earns it back|except a line marked as a ban/)
  assert.match(craft, /keep it when an acceptance criterion or a supplied design asks for it/)
})

test('design files: match-existing-ui is about 1 KB, the shadcn CLI is conditional, the expo feedback command is cut', () => {
  const size = (n) => readFileSync(join(designDir, `${n}.md`), 'utf8').length
  assert.ok(size('match-existing-ui') >= 600 && size('match-existing-ui') <= 1500, `match-existing-ui is ${size('match-existing-ui')} chars`)
  const shadcn = readFileSync(join(designDir, 'shadcn.md'), 'utf8')
  assert.match(shadcn, ONLY_WHEN)
  assert.match(shadcn, /npx shadcn@latest/)
  assert.doesNotMatch(readFileSync(join(designDir, 'expo-native-ui.md'), 'utf8'), /agent-cli|feedback/i, 'the upstream feedback command is cut')
})

// Upstream URL, path, pinned commit, licence and notice per design file; match-existing-ui is new.
const DESIGN_UPSTREAM = {
  'craft-floor': { repo: 'pbakaus/impeccable', commit: 'b49177d32788f2dc585c42831d845dacf1ebed2c', licence: /^- Licence: Apache-2\.0\b/m, notice: /^- Notice: Copyright 2025 Paul Bakaus\b/m },
  'expo-native-ui': { repo: 'expo/skills', commit: '88d9bd79f3fa8452a778fbac65bae162c0b32ce4', licence: /^- Licence: MIT\b/m, notice: /^- Notice: Copyright \(c\) 2025-present 650 Industries, Inc\. \(aka Expo\)$/m },
  shadcn: { repo: 'shadcn-ui/ui', commit: '055aa6b7837b1808456a24beb4c97a677864aa82', licence: /^- Licence: MIT\b/m, notice: /^- Notice: Copyright \(c\) 2023 shadcn$/m },
}
const sectionOf = (notices, head) => notices.match(new RegExp(`^### ${head}[^\\n]*\\n([\\s\\S]*?)(?=^### |$(?![\\s\\S]))`, 'm'))?.[1]

test('THIRD_PARTY_NOTICES.md covers every design file with upstream URL, path, pinned commit, licence and notice', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  for (const name of DESIGN) {
    const body = sectionOf(notices, `design/${name}\\.md`)
    assert.ok(body, `no notices entry for design/${name}.md`)
    const upstream = body.match(/^- Upstream: (.+)$/m)?.[1]
    assert.ok(upstream, `${name}: no Upstream line`)
    assert.match(body, /^- Licence: .+$/m, `${name}: licence`)
    assert.match(body, /^- Notice: .+$/m, `${name}: notice`)
    if (name === 'match-existing-ui') { assert.match(upstream, /^new\b/); continue }
    const u = DESIGN_UPSTREAM[name]
    assert.match(upstream, new RegExp(`https://github\\.com/${u.repo}, paths? \`[^\`]+\`.*, commit ${u.commit}$`), `${name}: upstream needs the repo URL, path and the 40-character commit`)
    assert.match(body, u.licence, `${name}: licence`)
    assert.match(body, u.notice, `${name}: upstream copyright`)
  }
  assert.match(sectionOf(notices, 'design/craft-floor'), /skill\/reference\/craft-floor\.md[\s\S]*skill\/SKILL\.src\.md/)
  assert.match(sectionOf(notices, 'design/expo-native-ui'), /plugins\/expo\/skills\/expo-native-ui\/SKILL\.md/)
  assert.match(sectionOf(notices, 'design/shadcn'), /skills\/shadcn\/SKILL\.md/)
  assert.match(sectionOf(notices, 'design/match-existing-ui'), /^- Upstream: new\b/m)
})

test('THIRD_PARTY_NOTICES.md: design/ui-principles names its three upstreams with their 40-character commits, copyright and MIT texts', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const header = notices.slice(0, notices.indexOf('## Files'))
  const UPSTREAMS = [['jakubkrehel/skills', '672ae44ace6aaed65b86cbb1e2fd6fbea0e79578', 'Jakub Krehel'], ['ibelick/ui-skills', '49289efa4ce27c3c174f9c90731c6ce4013830eb', 'Julien Thibeaut'], ['dammyjay93/interface-design', '2f9be3206855bcb2d1d0af262c8bae25cba6658d', 'Damola Akinleye']]
  const body = sectionOf(notices, 'design/ui-principles\\.md')
  assert.ok(body, 'no notices entry for design/ui-principles.md')
  assert.match(body, /^- Licence: MIT$/m)
  assert.match(body, /^- Changes: .+$/m)
  const texts = notices.slice(notices.indexOf('## Licence texts'))
  for (const [repo, rev, who] of UPSTREAMS) {
    assert.match(header, new RegExp(`https://github\\.com/${repo}, commit ${rev}\\b`), `header: ${repo}`)
    assert.match(body.match(/^- Upstream: (.+)$/m)[1], new RegExp(`https://github\\.com/${repo}\\b.*commit ${rev}\\b`), `entry: ${repo}`)
    assert.match(body.match(/^- Notice: (.+)$/m)[1], new RegExp(`Copyright \\(c\\) 2026 ${who}\\b`), `notice: ${who}`)
    const text = sectionOf(texts, repo).trim()
    assert.match(text, new RegExp(`^MIT License\\n\\nCopyright \\(c\\) 2026 ${who}\\n\\nPermission is hereby granted, free of charge[\\s\\S]*DEALINGS IN THE\\nSOFTWARE\\.$`), `licence text: ${repo}`)
  }
})

test('design/ui-principles keeps every rule of the draft, with only the two file-rule rewordings', () => {
  const text = readFileSync(join(designDir, 'ui-principles.md'), 'utf8')
  for (const head of ['Hierarchy', 'Layout and spacing', 'Honest states', 'Components and consistency', 'Accessibility', 'Motion']) assert.match(text, new RegExp(`^${head}$`, 'm'), head)
  assert.match(text, /^Before you finish$/m)
  assert.match(text, /together with the stack's design guide\./)
  for (const rule of [/one filled style; peers stay neutral/, /More than 3 secondary actions go behind a menu/, /never sits above or looks stronger than the main action/, /Cancel that comes first and gets focus/, /one left and one right edge/, /at least the gap inside a group/, /max-width or min-height, never a fixed width or height/, /320 px popup/, /loading, empty, error, success, signed out, disabled, read-only/, /never a state that may be wrong/, /native `disabled`/, /Read-only must not look editable/, /keep what the user typed/, /says why it is empty and gives one next action/, /Do not restyle a shared component from a page/, /never colour alone/, /`showModal\(\)`/, /focus returns to the opener/, /visible `:focus-visible` ring with 3:1 contrast/, /Icon-only buttons have an accessible name/, /only `transform` and `opacity`/, /prefers-reduced-motion/, /Add no animation the task did not ask for/, /Shared element: one key flow at most/, /add no dependency for motion/, /screenshot at the real width/]) assert.match(text, rule)
})

test('THIRD_PARTY_NOTICES.md header lists the 3 pinned design commits; the licence texts for impeccable, expo and shadcn are there', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const header = notices.slice(0, notices.indexOf('## Files'))
  for (const { repo, commit } of Object.values(DESIGN_UPSTREAM)) assert.match(header, new RegExp(`https://github\\.com/${repo}, commit ${commit}\\b`), repo)
  const licenceTexts = notices.slice(notices.indexOf('## Licence texts'))
  const impeccable = sectionOf(licenceTexts, 'impeccable')
  assert.match(impeccable, /Apache License\n\s+Version 2\.0, January 2004/)
  assert.match(impeccable, /END OF TERMS AND CONDITIONS\n\n\s+Copyright 2025 Paul Bakaus\n/)
  assert.match(impeccable, /^# Third-Party Notices\n\nThis project includes content derived from third-party work, used under the terms of its original license\.$/m, 'the NOTICE.md text')
  assert.match(impeccable, /\*\*Original work:\*\* https:\/\/github\.com\/ehmo\/platform-design-skills\n/)
  assert.match(impeccable, /\*\*Copyright:\*\* DuckDuckGo, Inc\.\n/)
  const expo = sectionOf(licenceTexts, 'expo/skills')
  assert.match(expo, /Copyright \(c\) 2025-present 650 Industries, Inc\. \(aka Expo\)\n/)
  assert.match(expo, /Permission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\./)
  const shadcn = sectionOf(licenceTexts, 'shadcn-ui/ui')
  assert.match(shadcn, /Copyright \(c\) 2023 shadcn\n/)
  assert.match(shadcn, /Permission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\./)
})

// Every role, risky on and off, every pair of stack skills forced through config.add, on the real files.
const ROLES = ['planner', 'implementer', 'repairer', 'debugger', 'resolver', 'reviewer', 'cross-check', 'mr-reviewer']
const PAIRS = STACK.flatMap((a, i) => STACK.slice(i + 1).map((b) => [`stack/${a}`, `stack/${b}`]))

test('real files: every role, risky on and off, every stack pair and design skill stays within 3 core, 2 stack, 1 design (plus ui-principles) and 28000 chars', () => {
  assert.equal(PAIRS.length, 55)
  assert.deepEqual([MAX_CORE, MAX_STACK, MAX_DESIGN, STACK_MAX_CHARS, DESIGN_MAX_CHARS, BRIEF_MAX_CHARS], [3, 2, 1, 8000, 8000, 28000])
  let worst = 0
  for (const role of ROLES) {
    for (const risky of [false, true]) {
      for (const goal of ['', 'refactor the parser', 'build the landing page']) {
        for (const pair of PAIRS) {
          for (const design of [undefined, ...DESIGN.map((n) => `design/${n}`)]) {
            // a UI path (src/a.vue) gives every role a signal; only the implementer and the repairer act on it
            const skills = design ? { add: pair, design } : { add: pair }
            const got = runSkills(role, { risky, goal, paths: ['src/a.vue'], config: { skills } })
            const stack = got.filter((s) => s.name.startsWith('stack/'))
            const core = got.filter((s) => s.name.startsWith('core/'))
            const designs = got.filter((s) => s.name.startsWith('design/') && s.name !== `design/${UI}`)
            const principles = got.filter((s) => s.name === `design/${UI}`)
            const where = `${role} risky=${risky} goal=${JSON.stringify(goal)} ${pair} design=${design}`
            assert.ok(core.length <= MAX_CORE, `${where}: ${core.length} core skills`)
            assert.ok(stack.length <= MAX_STACK, `${where}: ${stack.length} stack skills`)
            assert.ok(designs.length <= MAX_DESIGN, `${where}: ${designs.length} design skills`)
            assert.deepEqual(stack.map((s) => s.name), role === 'planner' || role === 'resolver' ? [] : pair, `${where}: stack skills (a missing file is dropped)`)
            const wantDesign = role !== 'implementer' && role !== 'repairer' ? [] : [design ?? (/landing page/.test(goal) ? 'design/craft-floor' : 'design/match-existing-ui')]
            assert.deepEqual(designs.map((s) => s.name), wantDesign, `${where}: design skills`)
            assert.deepEqual(principles.map((s) => s.name), wantDesign.length ? [`design/${UI}`] : [], `${where}: ui-principles follows the picked design skill`)
            assert.equal(got.at(-1).name, wantDesign.length ? `design/${UI}` : got.at(-1).name, `${where}: ui-principles comes last`)
            for (const d of [...designs, ...principles]) assert.ok(d.text.length <= DESIGN_MAX_CHARS, `${where}: ${d.name} is ${d.text.length} chars`)
            const chars = got.reduce((n, s) => n + s.text.length, 0)
            worst = Math.max(worst, chars)
            assert.ok(chars <= BRIEF_MAX_CHARS, `${where}: ${chars} skill chars, limit ${BRIEF_MAX_CHARS}`)
          }
        }
      }
    }
  }
  assert.ok(worst > 0 && worst <= BRIEF_MAX_CHARS)
})

// ---------------------------------------------------------------- review tier

const reviewDir = join(runDir, 'review')
const REVIEW = ['ui', 'ux']
const REVIEW_FILES = [...REVIEW, 'tester']
const REVIEW_ROLES = ['ui-reviewer', 'ux-reviewer', 'security-reviewer']
// The review tier states the severity mapping, so it is the one tier allowed to name CRITICAL, MAJOR and MINOR.
const REVIEW_REPEATED = REPEATED.filter(([re]) => !/CRITICAL/.test(re.source))

test('skills/run/review holds exactly the 3 review files', () => {
  assert.deepEqual(readdirSync(reviewDir).sort(), REVIEW_FILES.map((n) => `${n}.md`).sort())
})

test('review/tester: Sources new, size, no repeated brief rules, no scripts or other skills; ports, throwaway data, stop by pid, 2 s wait, measured layout claims', () => {
  const text = readFileSync(join(reviewDir, 'tester.md'), 'utf8')
  const [first, ...rest] = text.split('\n')
  const body = rest.join('\n')
  assert.equal(first, 'Sources: new')
  assert.ok(text.length <= REVIEW_MAX_CHARS, `tester is ${text.length} chars, limit ${REVIEW_MAX_CHARS}`)
  for (const [re, what] of REPEATED) assert.doesNotMatch(text, re, `tester repeats a brief rule: ${what}`)
  assert.doesNotMatch(text, /scripts\//, 'names scripts/')
  assert.doesNotMatch(text, /!`/, 'command-output injection')
  assert.doesNotMatch(text, /\{\{/, 'an unresolved template variable')
  assert.doesNotMatch(body, /\bskills?\b/i, 'mentions another skill to load')
  assert.match(body, /127\.0\.0\.1/) // ports
  assert.match(body, /Never `0\.0\.0\.0`, never another port/)
  assert.match(body, /outside the worktree/) // throwaway data
  assert.match(body, /drop it at the end/)
  assert.match(body, /Never connect to a shared, dev, staging or production database/)
  assert.match(body, /Stop only those pids/) // stop by pid
  assert.match(body, /Never `pkill`, `killall` or `fuser -k`/)
  assert.match(body, /nothing listens on your port/)
  assert.match(body, /Wait about 2 seconds after the page loads/)
  assert.match(body, /1400x900/)
  assert.match(body, /measure computed values[^\n]*`getComputedStyle`/) // layout claims
  assert.match(body, /`not-run`[^\n]*needs the main chat/)
})

for (const name of REVIEW) {
  test(`review/${name}: Sources line with pinned commits, size, severity mapping, evidence rule, no repeated brief rules, no scripts or other skills`, () => {
    const text = readFileSync(join(reviewDir, `${name}.md`), 'utf8')
    const [first, ...rest] = text.split('\n')
    const body = rest.join('\n')
    assert.match(first, /^Sources:/)
    assert.match(first, /\b[0-9a-f]{40}\b/, `${name}: the Sources line cites no pinned commit`)
    assert.ok(text.length <= REVIEW_MAX_CHARS, `${name} is ${text.length} chars, limit ${REVIEW_MAX_CHARS}`)
    for (const [re, what] of REVIEW_REPEATED) assert.doesNotMatch(text, re, `${name} repeats a brief rule: ${what}`)
    // decision 5: P0 and P1 block, P2 and P3 are polish
    assert.match(body, /P0[^\n]*: CRITICAL\./, `${name}: P0 is CRITICAL`)
    assert.match(body, /P1[^\n]*: MAJOR\./, `${name}: P1 is MAJOR`)
    assert.match(body, /P2[^\n]*P3[^\n]*: MINOR\. MINOR findings never block\./, `${name}: P2 and P3 are MINOR and never block`)
    // the evidence rule of core/review-lenses: a blocking finding needs file and line and what breaks
    assert.match(body, /CRITICAL or MAJOR finding needs file and line, [^\n]*If you cannot show that/, `${name}: evidence rule`)
    assert.match(body, /cannot see the rendered app/, `${name}: says it reads code only`)
    assert.match(body, /List each one you could not do in the summary\. Never claim you did them\./, `${name}: lists the checks it could not do`)
    assert.doesNotMatch(text, /scripts\//, `${name}: names scripts/`)
    assert.doesNotMatch(body, /impeccable/i, `${name}: names the impeccable binary or a command of it`)
    assert.doesNotMatch(text, /\$\w+ \w+/, `${name}: a $command from upstream`)
    assert.doesNotMatch(text, /!`/, `${name}: command-output injection`)
    assert.doesNotMatch(text, /\{\{/, `${name}: an unresolved template variable`)
    assert.doesNotMatch(body, /\bskills?\b/i, `${name}: mentions another skill to load`)
    assert.doesNotMatch(text, RUNS_COMMANDS, `${name}: names a command; the reviewers are read-only`)
  })
}

test('review/ui and review/ux: ui is for visual and technical quality, ux walks the primary action and the edges', () => {
  const ui = readFileSync(join(reviewDir, 'ui.md'), 'utf8')
  assert.match(ui, /Icon-only buttons need `aria-label`/)
  assert.match(ui, /prefers-reduced-motion/)
  assert.match(ui, /Checks that need a screenshot or a running app/)
  const ux = readFileSync(join(reviewDir, 'ux.md'), 'utf8')
  assert.match(ux, /name the primary action of the change/)
  assert.match(ux, /Hardening/)
  assert.match(ux, /Checks that need the running app/)
})

// Upstream URL, path, pinned commit, licence and notice per review file.
const REVIEW_UPSTREAM = {
  vercel: { url: 'https://github.com/vercel-labs/web-interface-guidelines', path: 'command.md', commit: '434b7f91364665f2f733b310ec54809bf8f37937' },
  copilot: { url: 'https://github.com/github/awesome-copilot', path: 'skills/web-design-reviewer/references/visual-checklist.md', commit: '93fc8b9ee3ef56b9b5e7261e6ce92d314cb2c1cf' },
  impeccable: { url: 'https://github.com/pbakaus/impeccable', commit: 'b49177d32788f2dc585c42831d845dacf1ebed2c' },
}

test('THIRD_PARTY_NOTICES.md covers review/ui.md and review/ux.md with upstream URL, path, pinned commit, licence and notice', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const entry = (name) => sectionOf(notices, `review/${name}\\.md`)
  const ui = entry('ui')
  assert.ok(ui, 'no notices entry for review/ui.md')
  const uiUpstream = ui.match(/^- Upstream: (.+)$/m)?.[1] ?? ''
  for (const { url, path, commit } of [REVIEW_UPSTREAM.vercel, REVIEW_UPSTREAM.copilot]) assert.ok(uiUpstream.includes(`${url}, path \`${path}\`, commit ${commit}`), `ui: upstream ${url}`)
  assert.ok(uiUpstream.includes(`${REVIEW_UPSTREAM.impeccable.url}, path \`skill/reference/audit.md\`, commit ${REVIEW_UPSTREAM.impeccable.commit}`), 'ui: impeccable audit.md')
  assert.match(ui, /^- Licence: MIT .*Apache-2\.0/m)
  assert.match(ui, /^- Notice: .*Copyright \(c\) 2025 Vercel Labs; Copyright GitHub, Inc\.; Copyright 2025 Paul Bakaus/m)
  assert.match(ui, /^- Changes: .+$/m)
  const ux = entry('ux')
  assert.ok(ux, 'no notices entry for review/ux.md')
  assert.match(ux, new RegExp(`^- Upstream: ${REVIEW_UPSTREAM.impeccable.url}, paths \`skill/reference/critique\\.md\` and \`skill/reference/harden\\.md\`, commit ${REVIEW_UPSTREAM.impeccable.commit}$`, 'm'))
  assert.match(ux, /^- Licence: Apache-2\.0$/m)
  assert.match(ux, /^- Notice: Copyright 2025 Paul Bakaus\b/m)
  assert.match(ux, /^- Changes: .+$/m)
})

test('THIRD_PARTY_NOTICES.md: Upstream checked lists vercel and awesome-copilot; their MIT texts are verbatim', () => {
  const notices = readFileSync(join(runDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const header = notices.slice(0, notices.indexOf('## Files'))
  for (const { url, commit } of [REVIEW_UPSTREAM.vercel, REVIEW_UPSTREAM.copilot]) assert.match(header, new RegExp(`${url}, commit ${commit}\\b`), url)
  const texts = notices.slice(notices.indexOf('## Licence texts'))
  const vercel = sectionOf(texts, 'vercel-labs/web-interface-guidelines').trim()
  assert.match(vercel, /^MIT License\n\nCopyright \(c\) 2025 Vercel Labs\n\nPermission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\.$/)
  const copilot = sectionOf(texts, 'github/awesome-copilot').trim()
  assert.match(copilot, /^MIT License\n\nCopyright GitHub, Inc\.\n\nPermission is hereby granted, free of charge[\s\S]*DEALINGS IN THE\nSOFTWARE\.$/)
  // the texts as fetched at the pinned commits, when the local copies are there (a fresh clone has none)
  const local = join(process.env.HOME ?? '', '.ardhan', 'upstream', 'review-skills')
  for (const [file, text] of [['LICENSE-vercel-labs-web-interface-guidelines.txt', vercel], ['LICENSE-github-awesome-copilot.txt', copilot]]) {
    if (existsSync(join(local, file))) assert.equal(text, readFileSync(join(local, file), 'utf8').trim(), file)
  }
})

test('real files: every review-tier role, risky on and off, every stack pair and design skill stays within the caps and 28000 chars', () => {
  assert.deepEqual([MAX_REVIEW, REVIEW_MAX_CHARS], [1, 8000])
  const wantReview = { 'ui-reviewer': ['review/ui'], 'ux-reviewer': ['review/ux'], 'security-reviewer': [] }
  let worst = 0
  for (const role of REVIEW_ROLES) {
    for (const risky of [false, true]) {
      for (const goal of ['', 'build the landing page']) {
        for (const pair of PAIRS) {
          for (const design of [undefined, ...DESIGN.map((n) => `design/${n}`)]) {
            const skills = design ? { add: pair, design } : { add: pair }
            for (const paths of [['src/a.vue'], ['src/a.go']]) {
              const got = runSkills(role, { risky, goal, paths, config: { skills } })
              const where = `${role} risky=${risky} goal=${JSON.stringify(goal)} ${pair} design=${design} ${paths}`
              const review = got.filter((s) => s.name.startsWith('review/'))
              assert.deepEqual(review.map((s) => s.name), wantReview[role], `${where}: review skills`)
              for (const r of review) assert.ok(r.text.length <= REVIEW_MAX_CHARS, `${where}: ${r.name} is ${r.text.length} chars`)
              assert.deepEqual(got.filter((s) => s.name.startsWith('stack/')), [], `${where}: a specialist gets no stack skill`)
              assert.deepEqual(got.filter((s) => s.name.startsWith('core/')).map((s) => s.name), role === 'security-reviewer' ? ['core/security-review'] : [], `${where}: core skills`)
              const wantDesign = role === 'ui-reviewer' && paths[0].endsWith('.vue') ? [design ?? (/landing page/.test(goal) ? 'design/craft-floor' : 'design/match-existing-ui'), `design/${UI}`] : []
              assert.deepEqual(got.filter((s) => s.name.startsWith('design/')).map((s) => s.name), wantDesign, `${where}: design skills`)
              const chars = got.reduce((n, s) => n + s.text.length, 0)
              worst = Math.max(worst, chars)
              assert.ok(chars <= BRIEF_MAX_CHARS, `${where}: ${chars} skill chars, limit ${BRIEF_MAX_CHARS}`)
            }
          }
        }
      }
    }
  }
  assert.ok(worst > 0)
})

test('real files: the tester gets exactly review/tester, no stack, design or core skill, whatever risk, goal, paths or config', () => {
  for (const risky of [false, true]) {
    for (const goal of ['', 'build the landing page']) {
      for (const paths of [['src/a.vue'], ['src/a.go'], []]) {
        const got = runSkills('tester', { risky, goal, paths, images: true, config: { skills: { add: ['stack/go'], design: 'design/shadcn' } } })
        assert.deepEqual(got.map((s) => s.name), ['review/tester'])
        assert.ok(got[0].text.length <= REVIEW_MAX_CHARS && got[0].text.length <= BRIEF_MAX_CHARS)
      }
    }
  }
})

test('real files: the reviewer with risky off is core/review-lenses plus at most 2 stack skills; risky adds core/security-review for the task reviewer only', () => {
  for (const pair of PAIRS) {
    const got = runSkills('reviewer', { risky: false, paths: ['src/a.vue'], config: { skills: { add: pair } } })
    assert.deepEqual(got.map((s) => s.name), ['core/review-lenses', ...pair])
    assert.ok(got.reduce((n, s) => n + s.text.length, 0) <= BRIEF_MAX_CHARS, pair.join())
  }
})

test('core/minimal-implementation: risky constructs (the repo rule, the safer owner, once behind a helper), minimal comments, reuse, refactor may extract a shared helper', () => {
  const text = readFileSync(join(coreDir, 'minimal-implementation.md'), 'utf8')
  assert.match(text, /^Risky constructs\. Some constructs do damage when copied: [^\n]*`useEffect`[^\n]*This is a default: a criterion or the spec that asks for one wins\./m)
  assert.match(text, /^- \(a\) Find the repo's own rule for it: [^\n]*For `useEffect`, see `stack\/react\.md`\./m)
  assert.match(text, /^- \(b\) Use the safer owner the project already has/m)
  assert.match(text, /^- \(c\) With no owner, use the construct once, behind one helper\./m)
  assert.match(text, /what breaks when this is repeated in fifty places\?/)
  assert.match(text, /^- Write a comment only for a reason the reader cannot get from the code: [^\n]*Do not narrate or restate the code\./m)
  assert.match(text, /^- Keep the repo's doc-comment convention/m)
  assert.match(text, /^Reuse before you write:\r?\n- Search for a helper that already does it and call it\. Do not copy its logic\.\r?\n- A second copy of the same logic is the signal to extract one helper/m)
  assert.match(text, /^- Refactor only when it enables the change, removes proven duplication or extracts a shared helper for logic you would otherwise copy\./m)
  assert.doesNotMatch(text, /Refactor only when it enables the change or removes proven duplication/)
  assert.doesNotMatch(text, /useEffect[^\n]*(SWR|deduplicating)/, 'react.md owns the useEffect rule: it is pointed to, not copied')
})

test('core/review-lenses: a deleted line that kept a rule, and a config claim checked in every deploy file', () => {
  const text = readFileSync(join(coreDir, 'review-lenses.md'), 'utf8')
  assert.match(text, /Lost rules\. A check, limit, default or order that a deleted line kept, gone without a reason, is a finding\./)
  assert.match(text, /Config claims\. Before calling a setting wrong, `git grep` it in every env, container, CI and deploy file/)
})

test('core/review-lenses: risky construct with a safer owner, narrating comment and duplicated logic are default lenses a criterion or the spec overrides', () => {
  const text = readFileSync(join(coreDir, 'review-lenses.md'), 'utf8')
  const lens = (n) => text.split(/\r?\n/).find((l) => l.startsWith(`${n}. `))
  assert.match(lens(7), /^7\. Risky construct where a safer owner exists\. [^\n]*The finding names that owner\. For `useEffect`, see `stack\/react\.md`\. Default: a criterion or the spec that asks for the construct wins\.$/)
  assert.match(lens(8), /^8\. Comments\. A comment that narrates or restates the code[^\n]*Default: a criterion or the spec wins\.$/)
  assert.match(lens(9), /^9\. Duplicated logic\. [^\n]*The finding names the existing function, or the place to extract a shared one\. Default: a criterion or the spec wins\.$/)
  assert.doesNotMatch(lens(7), /SWR|deduplicating|query library/, 'react.md owns the useEffect rule: it is pointed to, not copied')
  assert.doesNotMatch([lens(7), lens(8), lens(9)].join('\n'), /commit|amend|force|CRITICAL|MAJOR|MINOR/i)
})

test('review/tester: one medium per proof, a video for movement and a screenshot for a state, never both', () => {
  const text = readFileSync(join(reviewDir, 'tester.md'), 'utf8')
  const video = text.split(/\r?\n/).find((l) => l.startsWith('- Video: '))
  assert.ok(video, 'no Video bullet')
  assert.match(text, /^- Medium: one per proof, never both for the same one\. A video when the expected result is movement or a sequence: [^\n]*A screenshot when it is a state: a layout, a text, a value, an error\. One file may prove several cases[^\n]*name it in the `media` of each\. Save no file that proves nothing new\./m)
  assert.match(video, /when the proof is a video, record it with `recordVideo` at the case viewport, at most 60 seconds/)
  assert.match(video, /a longer video is cut at 60 seconds\. [^\n]*Add it to the case's `media` as the `\.webm` file with a caption that says what it shows\./)
  assert.match(video, /If filming fails, take screenshots of the steps instead and say why in the summary\. A screen that only a video shows gets one still image, listed in the same case/)
  assert.match(text, /The report takes only images [^\n]*save a page or a log as an image or as `\.json`/)
  assert.doesNotMatch(text, /screenshots stay required|record its own short video|one AC per video|One screenshot per case/)
  assert.match(video, /Film it with `filmCase` from [^\n]*it adds a visible pointer \(headless video has none\), wheel-scrolls to each target, moves the mouse there, clicks for real and holds about 1 second before and 2 seconds after each action[^\n]*act only through its `tap`, `scroll` and `reach`, never `el\.click\(\)`, `scrollIntoView` or a reload; run bulk checks \(every entry, every viewport\) in a context without a recording and film each distinct action once\./)
})
