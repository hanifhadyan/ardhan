// The agent-facing docs: skills/ardhan/SKILL.md "Real test after READY", "Watching a run", the README command table and
// the user-facing rules in docs/reference.md.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n') // an autocrlf checkout
const skill = read('skills/ardhan/SKILL.md')
const section = skill.split(/^## Real test after READY\n/m)[1].split(/^## /m)[0]
const flat = section.replace(/\s+/g, ' ')

test('Real test after READY: run every ## Real test case, evidence per case in the proof folder, pass or fail per case, unrunnable cases with the reason', () => {
  assert.match(flat, /Run every case from the spec's `## Real test`/)
  assert.match(flat, /evidence of each case .* in the proof folder/)
  assert.match(flat, /Report pass or fail per case, and list the cases that could not run with the reason/)
})

test('Real test after READY: step 1 reads the saved app map first and treats it as possibly stale', () => {
  assert.match(flat, /1\. Run the changed app for real .*When `~\/\.ardhan\/projects\/<repo folder>\.app-map\.md` exists, read it first \(how to start, seed, sign in and navigate\) and treat it as possibly stale: verify before relying on it\. 2\. /)
})

test('Real test after READY: manifest with "mr": true on the few key cases, proof-report, absolute path of index.html', () => {
  assert.match(flat, /Write the manifest/)
  assert.match(flat, /Mark with `"mr": true` the few cases a reviewer must see: key edge cases such as refused auth, another tenant's data, bounds/)
  assert.match(flat, /ardhan proof-report <RUN> --manifest FILE/)
  assert.match(flat, /absolute path of `index\.html`/)
  assert.match(flat, /<REDACTED>/)
})

test('Real test after READY: upload only what mr-section.md references, replace each path in mr-section.md; ship writes it, no manual description edit', () => {
  assert.match(flat, /upload only the files `mr-section\.md` references \(each case's GIF and MP4, the failed cases and the `"mr": true` cases\)/)
  assert.match(flat, /replace each path line in `mr-section\.md` with the upload's URL \(the destination in the markdown the upload returns: an https URL, or GitLab's `\/uploads\/<secret>\/<file>`\)\. Do not edit the MR description: `ship` writes `mr-section\.md` into it/)
})

test('Real test after READY: the report is a viewer never screenshotted as proof; never shared outside the company unless the user asks for that run', () => {
  assert.match(flat, /The report is a viewer for the user: never screenshot it as proof/)
  assert.match(flat, /never share the report or its files outside the company, unless the user asks for that run/)
})

test('Real test after READY keeps the old rules: real apps only, own port and database, no crafted HTML', () => {
  assert.match(flat, /its own port and its own database \(never a database another project uses\)/)
  assert.match(flat, /Take screenshots of the real apps only, never of a page you built/)
  assert.match(flat, /Do not draw HTML tables, panels or summaries and screenshot them as proof/)
})

test('Real test after READY: the tester lane; the not-run cases are run and recorded while the run waits, READY only asks to verify the proof by eye', () => {
  assert.match(flat, /already had a `tester` agent run them each review round/)
  assert.match(flat, /Real test: verify the tester's proof \(<proof>\/index\.html\)\./)
  assert.doesNotMatch(flat, /not-run cases in the main chat/, 'one description: the cases are run while the run waits, not after READY')
  assert.match(flat, /Real test proof: <path> · <p> pass, <f> fail, <n> not run/)
  assert.match(flat, /verifies the proof by eye \(step 8 stays\)/)
  assert.match(flat, /add their results to `<proof>\/manifest\.json` and run `ardhan proof-report <RUN> --manifest <proof>\/manifest\.json`/)
})

test('Run steps 3 and 4 and the reference describe the tester lane', () => {
  const run = skill.replace(/\s+/g, ' ')
  assert.match(run, /a `tester` \(Sonnet\) also starts with the code reviewer/)
  assert.match(run, /Do the real test first \(with a tester, verify its proof\), then tell the user it is ready/)
  const ref = read('docs/reference.md').replace(/\s+/g, ' ')
  assert.match(ref, /\*\*Tester\.\*\* On a `run` whose spec has `## Real test` cases/)
  assert.match(ref, /`test:<AC>:<n>` repair item/)
  assert.match(ref, /test <AC>#<n>: passed at <sha10>, unchanged/)
  assert.match(ref, /inside each AC id: first by the case number the tester wrote \(a criterion `AC1#2` pairs with the asked case `AC1#2`\), then by equal `input` text, then by order\. A matched case keeps its status; an asked case it did not report is `not-run`/)
  assert.match(ref, /extra case is dropped \(before the manifest is checked, so one bad extra case does not refuse it\) and logged once, and the tester is not asked again/)
  assert.match(ref, /`tester evidence: redacted <n> value\(s\) in <file>`/)
  assert.match(ref, /a non-blank `actual` text otherwise/)
  assert.match(ref, /a file or folder whose name holds a secret \(an image too\) gets a safe name that its manifest reference follows/)
  assert.doesNotMatch(ref, /by flow, criterion, surface, input and expected text/)
  assert.doesNotMatch(run, /by flow, criterion, surface, input and expected text/) // SKILL.md never stated the old rule: nothing to change there
  assert.match(ref, /While it waits the main chat does three things: it verifies the proof by eye \(`<proof>\/index\.html`; step 8 stays\), runs only the `not-run` cases itself, then adds their results to `<proof>\/manifest\.json` and runs `ardhan proof-report <RUN> --manifest <proof>\/manifest\.json`/)
})

test('the waiting state: the reference and SKILL.md say the run waits at review, proof-report leads to READY, ship refuses, a fail case resumes', () => {
  const ref = read('docs/reference.md').replace(/\s+/g, ' ')
  const run = skill.replace(/\s+/g, ' ')
  assert.match(ref, /A run that ends with `not-run` \(or `fail`\) cases on its head is not READY: it waits at stage `review` with a `mainChat` marker/)
  assert.match(ref, /`ship-preview` and `ship` refuse it/)
  assert.match(ref, /With 0 `not-run` and 0 `fail` the run moves to READY on that head, with its ship preview/)
  assert.match(ref, /a `fail` case is fixed with `ardhan resume <RUN> --note "…"`/)
  assert.match(run, /A run whose tester left cases `not-run` \(or `fail`\) is not READY: it waits \(`⏳ WAITING ON MAIN CHAT`, stage `review`\)/)
  assert.match(flat, /at 0 not-run and 0 fail the run moves to READY on that head, with its ship preview; otherwise it keeps waiting \(a `fail` case: `ardhan resume <RUN> --note "…"`\)/)
  assert.match(run, /`resume` with a note on a READY run, or on a run that waits on the main chat/)
})

test('the proof-report gate: a report covers every case once, is refused while an executor holds the run, and can take READY back', () => {
  const ref = read('docs/reference.md').replace(/\s+/g, ' ')
  const run = skill.replace(/\s+/g, ' ')
  assert.match(ref, /The report gives a result for every real-test case exactly once \(a missing, repeated or unasked row is refused, nothing changes\) and becomes the run's `<proof>\/manifest\.json`/)
  assert.match(ref, /refused while an executor or a resume holds the run/)
  assert.match(ref, /a later report that reopens a case of a READY run takes READY and its ship preview back/)
  assert.match(run, /The report must give a result for every real-test case exactly once \(a missing, repeated or unasked row is refused and nothing changes/)
  assert.match(run, /It is refused while an executor holds the run; a branch with commits after the proof stays waiting/)
  assert.match(run, /a later report that reopens a case of a READY run takes READY back/)
})

test('Real test after READY: the main chat owns every question and the real test, with orca on or off', () => {
  assert.match(flat, /The main chat that planned and started the run owns every question for the user \(blocked, paused, READY, ship\) and the real test/)
  assert.match(flat, /No other chat, tab or agent does either/)
})

test('Watching a run: with "orca": true the main chat still runs follow and the card mirrors it', () => {
  const watching = skill.split(/^\*\*Watching a run\.\*\*/m)[1].split(/^\*\*Where results arrive/m)[0].replace(/\s+/g, ' ')
  assert.match(watching, /With `"orca": true` the main chat still runs `ardhan follow`; the card mirrors it/)
  assert.doesNotMatch(watching, /do not run this in the main chat/)
})

test('neither SKILL.md, README.md nor the reference describes a needs-you tab or chat, its brief or a brief folder', () => {
  const stale = /needs-you (tab|chat)|needs you`\)|Ardhan <RUN> needs you|briefs\/<RUN>/
  for (const [name, text] of [['SKILL.md', skill], ['README.md', read('README.md')], ['docs/reference.md', read('docs/reference.md')]]) {
    assert.doesNotMatch(text.replace(/\s+/g, ' '), stale, name)
  }
  assert.match(skill, /needs-you` unread|`needs-you` unread|needs-you column/) // the card and board text stays
})

test('Reference ## Commands lists proof-report', () => {
  const commands = read('docs/reference.md').split(/^## Commands\n/m)[1].split(/^## /m)[0]
  assert.match(commands, /^\| `ardhan proof-report <RUN> \[--manifest FILE\]` \|/m)
})

// ---------------------------------------------------------------- `ardhan run`: questions, assumptions, no user approve step
const part = (text, heading) => text.split(heading)[1].split(/^## |^\*\*[A-Z]/m)[0].replace(/\s+/g, ' ')
const flow = skill.split(/^## The flow\n/m)[1].split(/^## /m)[0].replace(/\s+/g, ' ')
const planSection = skill.split(/^\*\*Plan, the user's yes, start\.\*\*/m)[1].split(/^\*\*Other verbs\./m)[0].replace(/\s+/g, ' ')
const readme = read('README.md')
const reference = read('docs/reference.md')
const command = read('hosts/claude-code/commands/ardhan.md')
const OLD_VERBS = /\/?ardhan (plan|ticket|go)\b|action `plan`|action `approve`|skip_plan|--skip-plan/

test('The flow: run plans, a spec with no open question starts alone, questions go to the user, a plain request is enough', () => {
  assert.match(flow, /`ardhan run` /)
  assert.match(flow, /## Assumptions/)
  assert.match(flow, /## Open questions/)
  assert.match(flow, /source/)
  assert.match(flow, /no open question.*starts/i)
  assert.match(flow, /run --answer/)
  assert.match(flow, /a plain request from the user is enough/i)
  assert.doesNotMatch(flow, OLD_VERBS)
  assert.doesNotMatch(flow, /Approve and start\?/)
})

test('Plan, the user\'s yes, start: run, --answer and --continue; approve is no user step', () => {
  assert.match(planSection, /ardhan run --repo <dir>/)
  assert.match(planSection, /ardhan run --answer <RUN>/)
  assert.match(planSection, /ardhan run --repo <dir> --continue <RUN>/)
  assert.match(planSection, /DECIDED BY THE USER/)
  assert.doesNotMatch(planSection, OLD_VERBS)
  assert.doesNotMatch(planSection, /Only the human approves/)
})

test('SKILL.md: no verb list or example calls plan, ticket or go; the one line for the Harness tool names its plan and approve actions', () => {
  const verbs = skill.split(/^\*\*Other verbs\.\*\*/m)[1].split(/^\*\*Self-improvement/m)[0]
  assert.match(verbs, /`\/ardhan run /)
  assert.doesNotMatch(verbs, /`\/ardhan (plan|ticket|go)\b/)
  assert.match(skill, /DeepSeek Harness `ardhan` tool.*actions `plan` and `approve`/)
  assert.doesNotMatch(skill.replace(/\s+/g, ' '), /\/ardhan (plan|ticket|go)\b|ardhan (plan|ticket) /)
})

test('README: the commands table lists run, not plan, ticket or go; the Tickets and terminal examples use run', () => {
  const commands = readme.split(/^## Commands\n/m)[1].split(/^## /m)[0]
  assert.match(commands, /^\| `\/ardhan run <goal or ticket ref>` \|/m)
  assert.match(commands, /^\| `\/ardhan run --answer RUN <your words>` \|/m)
  assert.doesNotMatch(commands, /\/ardhan (plan|ticket|go)\b/)
  for (const text of [readme, reference]) assert.doesNotMatch(text, /\/ardhan (plan|ticket|go)\b|ardhan (plan|ticket) |Small tickets start at once|isSmall/)
  assert.match(reference, /^\/ardhan run #12$/m)
  assert.match(reference, /^ardhan run --repo \. "add budget alerts"/m)
  assert.match(readme.replace(/\s+/g, ' '), /a plain request from you is enough/i)
})

test('Claude Code command: run and run --answer, no plan, ticket or go verb, no approve step', () => {
  assert.match(command, /argument-hint: .*run \[--continue RUN\] <goal or ticket ref>\|run --answer RUN <words>/)
  assert.match(command, /^- `run <goal or ticket ref>`:/m)
  assert.match(command, /ardhan run --repo "\$PWD" "<goal>"/)
  assert.match(command, /^- `run --answer <RUN> <words>`: .*ardhan run --answer <RUN>/ms)
  assert.doesNotMatch(command, /\/ardhan (plan|ticket|go)\b|^- `(plan|go|ticket)\b|ardhan approve|argument-hint:.*\|(plan|go)[ |\]]/m)
})

test('/ardhan offers the same verbs on Hermes and Claude Code: one usage line, each verb handled by the plugin, a bullet and a help line', () => {
  const plugin = read('hosts/hermes/ardhan/__init__.py')
  const hermesHint = plugin.match(/"(\[status\|[^"]*\])"/)?.[1]
  const claudeHint = command.match(/^argument-hint: "(.*)"$/m)?.[1]
  assert.ok(hermesHint && claudeHint, 'both usage lines found')
  assert.equal(claudeHint, hermesHint, 'Claude argument-hint = Hermes register() usage')
  // top-level alternatives of "[a|b [x|y]|c]": split on | outside nested brackets, verb = first word
  let depth = 0, cur = ''
  const alts = []
  for (const ch of hermesHint.slice(1, -1)) {
    if (ch === '[') depth++
    if (ch === ']') depth--
    if (ch === '|' && depth === 0) { alts.push(cur); cur = '' } else cur += ch
  }
  alts.push(cur)
  const verbs = [...new Set(alts.map((a) => a.trim().split(/\s/)[0]))]
  assert.ok(verbs.length >= 10, verbs.join(' '))
  const help = plugin.split('HELP = """')[1].split('"""')[0]
  for (const v of verbs) {
    if (v !== 'help') assert.match(help, new RegExp(`^/ardhan ${v}\\b`, 'm'), `Hermes HELP: ${v}`)
    assert.match(plugin, new RegExp(`verb (==|in \\([^)]*)\\s*"${v}"|verb in \\("${v}"`), `Hermes handle_command: ${v}`)
    assert.match(command, new RegExp(`^- (empty or )?\`${v}\\b`, 'm'), `Claude command bullet: ${v}`)
  }
})

test('SKILL.md Run step and the reference describe the four reviewers, gates, models and the re-run rule', () => {
  const run = skill.split(/^3\. \*\*Build\.\*\*/m)[1].split(/^4\. \*\*Ready\.\*\*/m)[0].replace(/\s+/g, ' ')
  const ref = read('docs/reference.md').replace(/\s+/g, ' ')
  for (const [name, text] of [['SKILL.md', run], ['docs/reference.md', ref]]) {
    for (const role of ['`reviewer`', '`security-reviewer`', '`ui-reviewer`', '`ux-reviewer`', '`task_reviewer`']) assert.ok(text.includes(role), `${name}: ${role}`)
    assert.match(text, /`\.vue`?,? `?\.tsx`?,? `?\.jsx`?,? `?\.css`?,? `?\.scss`?|`\.vue \.tsx \.jsx \.css \.scss`/, `${name}: UI gate`)
    assert.match(text, /passed at <sha10>, unchanged/, `${name}: skipped specialist log line`)
    assert.match(text, /follow-up of the repair diff/, `${name}: follow-up rule`)
    assert.match(text, /whatever its size/, `${name}: size does not force a full review`)
  }
  assert.match(ref, /\| security_reviewer \(risky diffs\) \| `claude\/opus@latest` \| high \|/)
  assert.match(ref, /\| ui_reviewer, ux_reviewer \(UI files\) \| `claude\/sonnet@latest` \| high \|/)
})

// ---------------------------------------------------------------- run board v2: what the board shows, the one-message yes
test('Reference Run board: the privacy sentence lists exactly what the board shows, the routes and img-src', () => {
  const board = reference.split(/^## Run board\n/m)[1].split(/^## /m)[0].replace(/\s+/g, ' ')
  assert.match(board, /it shows exactly planner questions, a spec that waits for your yes, the MR description, review drafts, finding titles, the text of acceptance criteria, Done-when lines and real-test cases, and real-test screenshots, on this local board only/)
  assert.match(board, /never prompts, the rest of any other spec or agent output/)
  assert.doesNotMatch(board, /spec text or agent output/)
  assert.match(board, /answers `GET \/` \(also as `\/office`, where the page was first\) and its five images, `GET \/api\/board`, `GET \/api\/settings` and `GET \/proof\/<run>\/<file>` and nothing else but these writes, from this page's own origin: `POST \/api\/roles`/)
  assert.match(board, /`\/proof\/` serves only images \(`\.png \.jpg \.jpeg \.gif \.webp`\) and a run's root `index\.html`, from the real `<ARDHAN_HOME>\/proof\/<run>\/`; anything else \(.*\) is a 404 that does not name the path/)
  assert.match(board, /adds `img-src 'self'` to its `Content-Security-Policy`/)
  assert.match(board, /whether it needs an answer or only a yes/)
  assert.match(board, /exact chat message to copy/)
  assert.doesNotMatch(board, /last five finished runs/)
})

test('SKILL.md and the Claude Code command: a yes naming the run id after the prepared preview ships or posts it, no new ship-preview', () => {
  const flat = (t) => t.replace(/\s+/g, ' ')
  for (const [name, text] of [['SKILL.md', flat(skill)], ['command', flat(command)]]) {
    assert.match(text, /a yes that names the run id/i, `${name}: names the run id`)
    assert.match(text, /after the engine prepared the (ship )?preview/i, `${name}: after the prepared preview`)
    assert.match(text, /`ardhan status <RUN>( --host claude-code)?`/, `${name}: status gives the values`)
    assert.match(text, /head, preview id/, `${name}: head and preview id`)
    assert.match(text, /draft sha/, `${name}: draft sha`)
    assert.match(text, /no new `ship-preview`/, `${name}: no new ship-preview`)
    assert.match(text, /`review-post`/, `${name}: review-post`)
  }
  const ship = flat(skill.split(/^5\. \*\*Ship\.\*\*/m)[1].split(/^6\. /m)[0])
  assert.match(ship, /a newer `ship-preview` replaces the prepared one/)
  assert.match(ship, /with no id, another run's id or a condition/)
})

test('each host instruction names the prepared path, with the shown preview or draft as the fallback', () => {
  const flat = (t) => t.replace(/\s+/g, ' ')
  // the READY flow of the skill (the step that used to say "run ship-preview" first)
  const ready = flat(skill.split(/^3\. Ready: /m)[1].split(/^The agent never ships on its own/m)[0])
  assert.match(ready, /a yes that names the run id \(Ship step 4\), ship it from `ardhan status <RUN>` and run no `ship-preview`/)
  assert.match(ready, /Fallback, when there is no such yes[^.]*: `\/ardhan ship` prints the preview \(`ardhan ship-preview <RUN>`\)/)
  // review: step 4 and the rules
  const review = flat(skill.split(/^4\. Ask: "Post this review\?/m)[1].split(/^\*\*Posting only some findings/m)[0])
  assert.match(review, /a yes that names the run id.*sent after that posts it.*no new `review-preview`\. Without such a yes, show the draft first/)
  const rules = flat(skill.split(/^\*\*Rules\.\*\* Text written outside/m)[1].split(/^## Resolve MR conflicts/m)[0])
  assert.match(rules, /refuses `review-post` unless their last message is a yes given after the draft was shown, or a yes that names the run id given after the engine prepared the draft/)
  assert.doesNotMatch(rules, /unless their last message is a yes given after the draft was shown\. A review runs/)
  // the Claude Code command: the verbs that print a preview or a draft say when they do not apply
  const ship = flat(command.split(/^- `ship`: /m)[1].split(/^- `ship yes`/m)[0])
  assert.match(ship, /^when the user's message is not a yes that names the run id \(below\), or `status` has no `Prepared:` line, `ardhan ship-preview/)
  assert.match(flat(command.split(/^- `review` \(no argument\)/m)[1].split(/^- `review yes`/m)[0]), /^, when the user's message is not a yes that names the run id/)
})

test('Reference Run board: board --json does not carry the panel data; the board offers a yes only when it can finish; the proof page has its own policy', () => {
  const board = reference.split(/^## Run board\n/m)[1].split(/^## /m)[0].replace(/\s+/g, ' ')
  assert.match(board, /`ardhan board --json` prints only `needsYou`, `running` and `recent`/)
  assert.match(board, /`runs\[\]`.*is served only by this page's `\/api\/board`/)
  assert.match(board, /a draft can be read and is the one the run recorded/)
  assert.match(board, /no local path left in its proof/)
  assert.match(board, /index\.html` is a file the tester writes, so it is served with its own `Content-Security-Policy`: sandboxed/)
})

// ---------------------------------------------------------------- post a chosen subset
test('Posting only some findings: --only, ids checked before the forge, glab api only for threads already posted', () => {
  const only = skill.split(/^\*\*Posting only some findings\.\*\*/m)[1].split(/^\*\*Rules\.\*\*/m)[0].replace(/\s+/g, ' ')
  assert.match(only, /`ardhan review-post <RUN> --sha <sha> --only H1,M3`/)
  assert.match(only, /refused before any call to the forge and the error lists the valid ids/)
  assert.match(only, /`review\.posted\.only` holds the ids/)
  assert.match(only, /`glab api` is only for editing threads already posted/)
  assert.doesNotMatch(only, /glab api -X POST/)
  assert.match(command.replace(/\s+/g, ' '), /`ardhan review-post <RUN> --sha <sha> --only <ids>`/)
})

test('the post word is a yes for review-post only, in SKILL.md, the command doc and the reference Reviews', () => {
  const flat = (t) => t.replace(/\s+/g, ' ')
  assert.match(flat(skill), /A message that tells you to post \("post the recommended findings only", "post them"\) is that yes for `review-post`/)
  const cmd = flat(command.split(/^- A "post …" yes/m)[1].split(/^- `resolve /m)[0])
  assert.match(cmd, /is the yes for `review-post` only/)
  assert.match(cmd, /no yes for `ship` or `resolve-push`/)
  assert.match(cmd, /"show me what you would post", "post them after CI", "post them tomorrow", "post\?" and "don't post" are not a yes/)
  const reviews = flat(reference.split(/^- \*\*Posting\*\* is a separate step\./m)[1].split(/^- \*\*/m)[0])
  assert.match(reviews, /For `review-post` only, a message that tells Ardhan to post \("post the recommended findings only", "post them"\) counts as that yes/)
  assert.match(reviews, /`ship`, `approve`, `resolve-push` and `proof` keep their own yes words/)
  assert.match(reviews, /`ardhan review-post <RUN> --sha SHA --only H1,M3`/)
  // a mention of posting is no order, in all three places
  assert.match(reviews, /an order that starts with "post", so "what would you post" and "the post needs edits" are refused too/)
  assert.match(flat(skill), /Only an order that starts with "post" counts: "what would you post" and "the post needs edits" are not a yes/)
  assert.match(cmd, /Only an order that starts with "post" counts: "what would you post" and "the post needs edits" are not a yes/)
  assert.match(reviews, /after a partial post, a retry must name the same threads/)
  // a deferral is no yes, in all three places
  assert.match(reviews, /"post them after CI", "post them tomorrow"/)
  assert.match(flat(skill), /nor are "post them after CI" and "post them tomorrow"/)
  // the closing rule agrees with the bullet: a "post …" order after the draft was shown allows review-post (only)
  const closing = flat(command.split(/^Never run `ship`/m)[1])
  assert.match(closing, /a "post …" order after you showed the draft \(the bullet above; it allows `review-post` only\)/)
})

test('Run step 3 and the reference describe the regression test gate', () => {
  const run = skill.replace(/\s+/g, ' ')
  assert.match(run, /spec has a `## Regression test` section .* the engine runs that test itself once the checks pass and before any reviewer starts: it must fail on the base commit for a real reason .* and pass on the head/)
  assert.match(run, /A miss is one `repro:` repair item; a base that cannot be checked is no item and is reported as `not checked on base`/)
  const ref = read('docs/reference.md').replace(/\s+/g, ' ')
  assert.match(ref, /G\{Regression test, when the spec has one\}/)
  assert.match(ref, /\*\*Regression test\.\*\* A bug-fix spec may have a `## Regression test` section/)
  assert.match(ref, /one `repro:base` or `repro:head` repair item that climbs the same ladder/)
  assert.match(ref, /there is no item: the step fails with the reason and the review goes on/)
  assert.match(ref, /`Regression test: fails on base <sha10>, passes on head <sha10>`/)
})

test('README, reference and the plan describe the parallel work and that review and real test stay concurrent', () => {
  const ref = read('docs/reference.md').replace(/\s+/g, ' ')
  const plan = read('docs/plans/parallel-speed.md').replace(/\s+/g, ' ')
  assert.match(read('README.md'), /\]\(docs\/plans\/parallel-speed\.md\)/)
  assert.match(ref, /\]\(plans\/parallel-speed\.md\)/)
  assert.match(ref, /\*\*Two testers\.\*\*/)
  assert.match(ref, /\*\*Two repairers\.\*\*/)
  for (const n of [1, 2, 3, 4]) assert.match(plan, new RegExp(`### ${n}\\. `), `phase ${n}`)
  assert.match(plan, /Keep review and real testing concurrent/)
  assert.match(plan, /ten comparable builds/)
  // every resume restarts the time `status` prints, so elapsed time is read from the record
  assert.match(plan, /\| Elapsed time \| `ready\.at` minus the `startedAt` of the first `implementer` agent, both from `ardhan status <RUN> --json` \(pauses included/)
  for (const measure of ['Elapsed time', 'Repair attempts', 'Failed tester attempts', 'New tokens', 'Missed defects']) assert.ok(plan.includes(`| ${measure} |`), measure)
})

test('Real test after READY: one medium per UI proof, a video for movement and a screenshot for a state, never both', () => {
  assert.match(flat, /A UI case takes one medium per proof, never both for the same one: a video when the expected result is movement or a sequence \(an animation, a gesture, focus or loading behaviour, a flow over several steps\), a screenshot when it is a state \(a layout, a text, a value, an error\); an API or CLI case keeps its `\.json` file\./)
  assert.match(flat, /One file may prove several cases when it shows each expected result: name it in each case's `media`, and save no file that proves nothing new\./)
  assert.match(flat, /A video is at most 60 seconds \(a longer one is cut at 60 s\): record it with Playwright `recordVideo` at the case viewport and add it to `media` as the `\.webm` file with a caption\. When filming fails, take screenshots of the steps instead and say why in your report\. A screen that only a video shows gets one still image, listed in the same case\./)
  assert.doesNotMatch(flat, /screenshots stay required|record its own short video|one AC per video|case gets no video/)
  assert.match(flat, /Write the manifest: `\{ "flows": \[\{ "name", "cases": \[\{ "criterion"/)
  assert.match(flat, /A video is a `media` item \(`\.webm`, at most 60 s\) of each case it proves\./)
  assert.match(flat, /a GIF and an MP4 per case video/)
  assert.match(flat, /Film it with `filmCase` from [^\n]*it adds a visible pointer \(headless video has none\), wheel-scrolls to each target, moves the mouse there, clicks for real and holds about 1 second before and 2 seconds after each action[^\n]*act only through its `tap`, `scroll` and `reach`, never `el\.click\(\)`, `scrollIntoView` or a reload; run bulk checks \(every entry, every viewport\) in a context without a recording and film each distinct action once\./)
})

// ---------------------------------------------------------------- parallel work and retests: what the docs promise is what the code does
const flatDoc = (p) => read(p).replace(/\s+/g, ' ')
const bullet = (from) => reference.split(from)[1].split(/^(?:- |#)/m)[0].replace(/\s+/g, ' ')

// ---------------------------------------------------------------- the README a stranger reads
const FENCE = /^```(\w*)\n([\s\S]*?)^```$/gm
const prose = (md) => md.replace(FENCE, '')
/** GitHub's heading anchors, plus the explicit `<a id>` ones. shortcut: a repeated heading gets no -1 suffix here. */
const anchors = (md) => new Set([
  ...[...prose(md).matchAll(/^#{1,6} +(.+)$/gm)].map((m) => m[1].trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-')),
  ...[...md.matchAll(/<a id="([^"]+)">/g)].map((m) => m[1]),
])
/** The relative links, images and anchors of `md` that lead nowhere. An external link is not followed: no network. */
const brokenLinks = (md, from) => [...prose(md).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).filter((dest) => {
  if (/^[a-z][a-z0-9+.-]*:/i.test(dest)) return false
  const [path, anchor] = dest.split('#')
  const target = path && new URL(path, new URL(`../${from}`, import.meta.url))
  if (target && !existsSync(target)) return true
  return anchor !== undefined && !anchors(target ? readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : md).has(anchor)
})

test('README: every relative link, image and #anchor resolves', () => assert.deepEqual(brokenLinks(readme, 'README.md'), []))

test('the link check reports a missing file or anchor and follows no external link', () => {
  const md = '## Here\n[a](https://nowhere.invalid/x#y) [b](docs/nope.md) [c](#nope) [d](docs/reference.md#nope) [e](docs/reference.md#commands) [f](#here)'
  assert.deepEqual(brokenLinks(md, 'README.md'), ['docs/nope.md', '#nope', 'docs/reference.md#nope'])
})

test('README stays short: at most 120 lines and 700 words, code blocks and the diagram not counted', () => {
  const text = prose(readme).trimEnd()
  const lines = text.split('\n').length
  const words = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  assert.ok(lines <= 120, `${lines} lines`)
  assert.ok(words <= 700, `${words} words`)
})

test('README cannot widen a phone page: no raw HTML and no code line over 90 characters', () => {
  assert.doesNotMatch(prose(readme).replace(/`[^`\n]*`/g, ''), /<[a-z][^>]*>/i)
  for (const [, , code] of readme.matchAll(FENCE)) for (const line of code.split('\n')) assert.ok(line.length <= 90, line)
})

test('README diagram sets no colours of its own, so dark mode stays readable', () => {
  const diagrams = [...readme.matchAll(FENCE)].filter(([, lang]) => lang === 'mermaid')
  assert.equal(diagrams.length, 1)
  assert.doesNotMatch(diagrams[0][2], /^\s*(style|classDef|linkStyle)\b|%%\{|:::/m)
})

test('Reference time limits: an open tool call is no stall; the total limit still ends it', () => {
  const row = reference.match(/^\| Time limits \|.*$/m)[0]
  assert.match(row, /stopped after 10 min with no output while its stream shows no open tool call and nothing it started uses CPU/)
  assert.match(row, /A tool that never ends is stopped by the 45 min limit/)
})

test('Reference tester: a finding ties a repair to criteria only with all items tied and no other code file changed', () => {
  const tester = bullet(/^- <a id="tester"><\/a>/m)
  assert.match(tester, /the criteria its finding names \(`affects`, asked of the whole-run reviewers, who leave it out when unsure\)/)
  assert.match(tester, /every code file the repair changed is one those findings name/)
  assert.match(tester, /an unknown id/)
  assert.match(tester, /a reviewer that leaves out an affected criterion can let a broken case keep an old pass/)
})

test('Reference and planner: one platform per flow, asked of the planner and not checked', () => {
  assert.match(flatDoc('docs/reference.md'), /The planner is asked to write each `## Real test` flow for one platform .* a flow that needs both platforms stays one flow\. Nothing checks that it did\./)
})

test('Reference: the surfaces a repair retests as windows include Android and iOS', () => {
  assert.match(bullet(/^- <a id="tester"><\/a>/m), /surface names ui, browser, website, web app, screen, page, mobile, android, emulator, ios, iphone or ipad, or is plainly web or Android\)/)
})

test('Reference and plan, two testers: joining and motion words do not stop a split', () => {
  for (const [name, text] of [['reference', bullet(/^- <a id="parallel-testers"><\/a>/m)], ['plan', flatDoc('docs/plans/parallel-speed.md')]]) {
    assert.match(text, /theme and motion words, also joined by `and` or commas/, name)
  }
})

test('Reference and plan, two testers: web also takes HTTP, API docs and database cases; installs run at once; the limits', () => {
  for (const [name, text] of [['reference', bullet(/^- <a id="parallel-testers"><\/a>/m)], ['plan', flatDoc('docs/plans/parallel-speed.md')]]) {
    assert.match(text, /web(, plain)? HTTP, API docs and database cases/, name)
    assert.match(text, /install(s)? (their )?dependencies at the same time/, name)
    assert.match(text, /more CPU, memory and tokens/, name)
    assert.match(text, /is not seen/, name)
  }
})

test('Reference and plan, two repairers: an unmet criterion splits only with one clear owner', () => {
  for (const [name, text] of [['reference', bullet(/^- \*\*Two repairers\.\*\*/m)], ['plan', flatDoc('docs/plans/parallel-speed.md')]]) {
    assert.match(text, /unmet criterion .*findings that name it .*`Done when`/, name)
    assert.match(text, /`test:`, `check:`, `note:` and `agent:`/, name)
    assert.doesNotMatch(text, /`ac:`, `test:` and `check:`/, name)
  }
})
