# Improving Ardhan itself

Use when the user asks whether Ardhan is good enough, what to improve, or to measure a change to Ardhan. Not needed
for an ordinary run.

## The user's standing decisions

- **One harness.** Do not propose moving a single role to another program to solve a problem: the agents take their
  skills, hooks, tool setup and token accounting from the host the runs use, and a second harness means a second copy
  of all of it to maintain. Look for the host's own way first (on Hermes: profiles, the Docker
  terminal backend: `hermes-agent` skill, `references/driving-hermes-from-an-orchestrator.md`, section 5).
- **Measure before recommending.** Claims about Ardhan come from the run records, not from reading the code alone.
  Say which numbers are measured, which are reasoned, and how small the sample is. This also covers a "next step"
  offered in the last line of a report on something else: count the runs the lever would touch first. Why: a lighter
  path for small changes sounds obvious, but the records held almost no small runs, and the engine already scales its
  checks by risk (`levelOf`, `wantsCrossCheck`), so the idea had to be withdrawn.
- **Flow before dashboard.** When both are open, put work on how runs plan, build and check ahead of display work. The
  page only shows the work; the flow decides its quality and speed. Finish display work in progress as a local commit
  on its own branch, say that it is parked, and move on.
- **Say where each proposal comes from.** The user keeps several plan files and asks "is this from the plan or
  additional?". Mark every proposed step as from the named plan, partly from it, or your own finding with its evidence.
  Read a plan file they name in full before you judge it, then answer per part: done, build, later, or skip with the
  reason, and one merged order. Do not treat a plan as current: compare it with the code and with later user decisions.
- **A safe version beats a second no.** State a security concern once, with the safe way to get the same result. When
  the user then asks for it anyway, build that safe version in full; do not argue again and do not build the unsafe one.
- **Advice, not agreement.** Give a verdict and an order, say what you would not build, and when a later result shows
  an earlier recommendation of yours was wrong, say so and withdraw it.
- **Ardhan work follows real friction.** The goal of a run on ardhan names the client run (any repo other than
  ardhan) or MR that showed the friction. When a proposed Ardhan run has no client run behind it, say so and ask
  before planning it. When the user directly asks to build it anyway, that ask is the go: say once in the reply (and in the goal) that no
  client run backs it, then plan.
- **Whole-codebase review is an extra tool, not the daily flow.** The per-feature run stays the default. The audit runs
  only when the user asks for it (a release or a handover is a good moment to suggest it): no schedule, no automatic
  trigger. It wraps the installed review plugin instead of copying its text or building a second engine, and its findings
  become work through a normal run once the user picks them. Why: one trial on a client backend found real defects but
  cost about 1.1M tokens. Count such a run from `modelUsage`; the `usage` field leaves out the sub-reviewers and showed
  about a third of that.
- **Prove it on client runs.** After an Ardhan feature lands, name its success number and where it is read (for example
  tester step time on a repo's second run vs its first, client lessons reaching `hits >= 2` with a lint/test criterion
  in the next spec), the check-in point (for example 5 client runs or 2 weeks), and the condition that withdraws it. A
  feature that has not fired on a client run is not "covered" yet (procedure step 7 below).
  The current plan and tally are the newest `next-plan-*.md` in `~/.ardhan/specs/`.
  Name the client run by its run id and MR number, not by its ticket key: a ticket-shaped key anywhere in the goal
  text names the ardhan run after the client ticket (an `A-<client ticket>-N` id for board work), which misleads every
  later status line. If it happens anyway, tell the user once that the id is cosmetic and check the branch and repo.
- Before proposing any Ardhan change, list the open ardhan runs and PRs (`ardhan list`, `gh pr list`) and read
  their specs and changed files (`gh pr view N --json files`): the lever you are about to propose is often already in
  flight, and a second run on the same files collides and plans against stale code. A lever whose files an open PR
  touches is gated on that PR's merge in the plan file.
- Turning a client run's retro into Ardhan proposals: also read `docs/plans/*.md` in `~/ardhan` (plans are often
  untracked there) and the waiting or READY run's `spec.text`, then sort each finding as covered, partly covered (name
  the gap), new, or weak (another lane already catches it, only later). Check each in-flight lane against the client
  surface that produced the finding: a fixed screenshot size or browser in a tester brief can miss an extension popup
  (320 px wide, unpacked extension) or a mobile view. Name any in-flight severity rule that would only list what the
  user insisted on fixing (polish never blocks) as a decision for the user, with the no-code option first.
  Why: a retro written without this re-proposed work an open PR already built.
- **Build it right first; review is the safety net.** The user wants fewer review→repair round trips, not more review lanes. For a class of defect the review keeps catching (UI hierarchy, states, spacing), first put the rule where the implementer and repairer read it (a bundled skill loaded by signal), and have the reviewer judge against the same text. Propose a new review lane or a blocking severity only when the rule cannot be stated for the builder.
- **Safety of the user's machine and live services ranks first** in any plan order, ahead of test coverage and speed.
- Investigations and trials change nothing in Ardhan's code; say so, and clean up everything a trial created
  (profiles, containers, background processes, scratch folders) before reporting.
- Explanations for the user: verdict first, short sections, numbered next steps, one decision asked at the end.
- Relaying round-1 findings of an ardhan run: sort them into new defects in this change, gaps the change
  inherited from a shared helper (`git log -S` shows the helper predates the run), and low-value edge cases. Offer
  narrowing (stop, then resume with a note that limits the repair to the first group and sends the rest to Risks) in
  the same message that announces the repair round, with "narrow it" as the ready-to-send reply. Why: the repairer
  works uncommitted for most of its round, so a late stop throws that work away; with no answer, say once that the
  run continues fixing everything, then stop repeating the question.
- Prevent that question at goal time instead: when the change builds on a shared helper (a base checkout, a process
  runner, a cache), list that helper's known gaps in the goal's Out of scope ("pre-existing in `<helper>`; a separate
  run"). Name each helper and its gap by function (the shared prose redactor, Windows `cmd /c` quoting in the process
  runner, `Promise.all` waiting on sibling checks, team-task block reasons, prototype keys in plain-object maps): a
  generic "pre-existing gaps in X go to Risks" line does not stop the cross-check from filing them as MAJORs. Why: the
  cross-check reads the whole new path and reports the helper's old gaps as MAJORs, the repairer
  fixes them all, and the diff and round count grow; a mid-run narrowing offer often gets no answer in time.

## Where the facts are

| Question | Source |
|---|---|
| Outcome, rounds, findings, per-agent time and tokens | `~/.ardhan/runs/<RUN>.json` (`history`, `agents`, `usage`, `corrections`, `blocked`, `ready`, `execStartedAt`) |
| Totals by project, role, model; share spent in repair rounds | `ardhan usage [--days N]` |
| What the user corrected | `corrections` in the run record (`stop`, `note`, `replan`) |
| What Ardhan learned | `~/.ardhan/lessons/<repo>-<hash>.json`, `ardhan lessons --repo <dir>`, `ardhan self` |
| Tokens of the needs-you chats (not in the run records) | `~/.hermes/logs/agent.log`: lines with `API call #` carry the session id, model, `in=`, `out=`, `cache=`; sum per session inside the run's time window, then leave out the sessions whose totals equal a run agent's |
| Model and provider a Hermes agent really ran on, also when it was killed (its usage file is written only when the turn settles) | `state.db` in the Hermes home, opened read-only: `session_model_usage` by `session_id`; rows with an empty `task` are the agent's own calls, a second such row is a fallback. The id is the `Session: <id>` line on stderr, because the stream's init event leaves it empty |
| What an agent's command did to the machine | `journalctl --user --since ... --until ...`, `systemctl --user show <unit> -p NRestarts`, and `~/.hermes/logs/agent.log` at the same second |

Read each source's first and last date before comparing them. `usage.input` includes cache reads: new tokens are
`input - cacheRead + output`.

Classify outcomes before calling a run failed: a run that reached READY and was then cancelled is usually replaced by
a follow-up run on the same MR, and a note "MR merged on the forge" or "MR ready:" counts as shipped even without
`ship`. Split every rate at the latest fix date: totals over all runs mix failures already fixed with current
results and point at the wrong lever. `~/ardhan/skills/ardhan-run-ops/scripts/run-outcomes.py --split YYYY-MM-DD` applies both rules.

Useful ratios: runs READY in round 1; rounds per run; no-change rounds; runs the user sent back with a note; open
items by kind (`ac:`, `review:`, `cross:`, `check:`); time per role; the slowest check per round. Many open `ac:`
items while every check passes means criteria nobody could prove (a database, a browser, forge state), not weak code.

## "Is Ardhan good / what should we improve next?" (overall)

Answer only after these steps; a first answer from totals or from reading the code had to be withdrawn.

1. `python3 ~/ardhan/skills/ardhan-run-ops/scripts/run-outcomes.py --split <date of the last
   big fix merge>`: client vs ardhan, shipped / ready-not-shipped / blocked / cancelled-before-build, no-change
   rounds, new tokens per shipped run, and medians of plan, build and READY to ship.
2. List the open ardhan runs and PRs and their files (standing decision above).
3. Read the newest token audit in `~/.ardhan/specs/` for the chat-side cost the run records miss, and the newest
   `next-plan-*.md`: report each of its two-week targets as on track, missed or not yet measurable.
4. Find the friction behind the totals with a per-run listing after the split (scratch script over the run records):
   id, repo, stage, rounds, new tokens, plan-to-start minutes, every `corrections[]` entry and `blocked.reason`.
   - A chain of `-2`, `-3` ids where the earlier ones are `cancelled` with a `stop` at stage `approve` is a plan that
     was redone: print each one's `## Open questions` from `spec.text`. Echoed goal or code facts point at
     `validSource` (see `~/ardhan/skills/ardhan-run-ops/references/judging-specs.md`); repeated identical questions mean a wasted planner call.
   - Several user `note` corrections after READY on one run is rework the first pass missed (often UI polish).
   - Check the standing decisions were followed, not only measured: every ardhan goal must name
     a client run or say that none backs it (`re.findall` over `goal`).
   - "Do we keep going back into repair?": `~/ardhan/skills/ardhan-run-ops/scripts/repair-loops.py --since <date>` (round-1 rate, rounds, items that
     came back after a repair, item kinds, worst runs). Before naming a lever from the worst runs, read each one's
     `~/.ardhan/logs/<RUN>.log` for what really looped and `git log -S '<key function or log string>' -- src` for a
     fix that already landed: `len(history)` also counts no-op re-checks, re-reviews and rounds after a resume, and
     a loop in the records is often a failure kind a later commit already stops. Why: a lever was once recommended
     from round counts that the base-failure stop and a tester fix had already covered, and had to be withdrawn.
   - A `check:` item that repeats every round on a client run: print `history[].items` filtered to `check` per round
     and compare with the record's `baseFailures[<check>].names`. Same test file in both but other names (timeouts
     under load) means a flaky-on-base check counted as NEW, because the per-test compare matches names only; a
     `spawn … ENOENT` item means a check command that cannot start (code 127), which no repair can fix. Then check
     whether `baseStop` can see that item kind at all (it only takes items with a `check` property) before naming
     the lever.
   - What the first round misses: list `history[].items` with `history[].texts` of `cross:` and `review:` on client runs and
     group them by kind of mistake. Large groups so far: limits and extreme values, an action retried, reopened or
     edited while it saves, and logic written twice. Then read what the builder is already told (`FAILURE_PASS_RULE` and
     `EDGE_CASES_RULE` in `src/briefs.js`) and whether code reads the reply: a list the builder must write that no code reads changes
     nothing. Where the spec has `## Edge cases`, the uncovered lines go to the code reviewer and the cross-check; judge that change by the
     round-1 pass rate of client runs planned after it, and take it out if the rate does not move. Say that a keyword grouping is rough.
   - Limits that block instead of pausing: search agent `error` texts for "limit" on runs without `paused`, and pass the
     exact text to `isUsageLimit` (`src/cli-agents.js`). A provider changes its wording, and an unknown one ends the run as failed.
   - Before you propose a queue or more parallel runs: merge each run's `steps[]` into work blocks and count the hours
     with one, two or three runs at work. The real overlap sets the cap, not the machine's size.
   - Client-friction evidence for a test-quality lever: regex `history[].findings[].title` over client runs for weak-test
     wording ("can pass without", "does not reach|exercise", "never exercises") and cite those run ids in the goal.
5. Read `ardhan self`. An issue that "waits for 1 more run" lands on main by itself at its next hit (self-fix plans,
   approves and lands with no user yes), so flag every one that contradicts a user decision or is already built, and
   propose retiring it before it fires. Prove each verdict, never from the issue text alone: `git log --since=<issue
   date> -S '<key word>' -- src` for "already fixed" (cite the commit), `grep -n` for "already built" (cite
   `path:line`), the standing rules in this skill for "contradicts the user". Retire with a script that backs up
   `~/.ardhan/lessons/_ardhan-self.json` to `~/.ardhan/backups/` first, sets `fix = {...fix, gaveUp: true, retiredAt:
   <ms>, retiredWhy: '<reason> (user, <date>)'}` on the exact ids (assert the count), then re-read `ardhan self`: each
   must show `gave up`. There is no CLI verb to retire one. Check that the retirement sticks: the retro offers the model only the
   issues in `known` (`grep -n 'const known' ~/ardhan/src/engine.js`); where that filter drops `gaveUp`, a
   repeat is filed under a new id and fires after all. On such an install, re-read `ardhan self` after each retro for
   a reworded copy and retire it too, and fix the filter (given-up issues stay known, only `merged` ones leave).
6. Mine the user's repeated asks and corrections of the last 14 days from the host's session store (on Hermes:
   `messages` with `role='user'` in `~/.hermes/state.db`, read-only, without the gateway notifications).
   An ask that recurs ("is the work finished", "monitor it here") becomes a rule in SKILL.md, not a reply habit.
7. Verdict first, then the cost centres in order (tool work vs client work, the slowest stage on shipped client runs),
   then at most three levers, each mapped to an open PR ("already in flight") or a new run, and what not to build.
   Write the plan with its two-week check into `~/.ardhan/specs/next-plan-<date>.md`. Apply the chat-side fixes
   (skill text: Ardhan's skills in `~/ardhan/skills`, others under `~/.hermes/skills`) in the same turn; code changes in `~/ardhan` wait for the user's yes
   and end the reply as one decision. After the yes, set the plan file's Status line to what was done (PR link,
   backup path), so the next audit reads the state from the file.

## "Did it improve?" (result, tokens, speed)

1. Look for an earlier audit first: `~/.ardhan/specs/` (token and skill plan files hold baselines, a tally and the
   number of runs each comparison waits for). Continue that tally in the same file; do not start a second one.
2. Take the cut point from the merge of the change being judged (`git log --merges --first-parent --format='%h %ct %s'`
   in `~/ardhan`) and split the build runs by `execStartedAt` (ms). Leave out `kind` `review` and `resolve` and
   runs with an empty `history`.
3. Per side, report in one table: runs READY in round 1, mean rounds, new tokens per run (median and mean), step time
   per run, blocked runs. Step time comes from `steps[]` (`endedAt - startedAt`, grouped by the part of `key` before
   `:`), which also gives each step's share: implement, review, repair, check, cross-check.
4. State what the sample cannot show, next to the table: how many runs after the cut, which repos they are on (a
   repo with no run after the cut is unproven), and how many were cross-checked. Runs that built the change being
   judged ran without it, and their findings are of one kind; do not write a spec from them.
5. When one step's share grew because another shrank, that step is the next speed lever. For checks, time the
   project's command as it is and with the runner's parallel mode, three times each: a test that fails only in
   parallel is load or shared state, cause unknown until found, and the goal must say "find the cause, do not skip,
   loosen or retry".
6. Count the chat side too: the size of the skills every Ardhan chat loads (`wc -c` of each `SKILL.md`) is paid in
   the main chat and in every needs-you chat.
7. Answer with the verdict in the first line, the table, the caveats, then at most three levers in order, each with
   its measured saving, and what is not worth doing.

When the user asks to plan several levers at once:

- A lever in the tool's repository is an Ardhan run; a lever in a skill that lives only under `~/.hermes/skills` is
  a hand edit after the user's yes. Check where the file lives before calling it a run.
- A lever whose evidence is not in yet is planned as a gate: write the tally and the trigger (how many runs, of what
  kind, on which repos) into the plan file. Say this once. If the user asks for the spec anyway, plan it: put the
  evidence and its limits in the goal and ask the planner to carry the limits into Risks.
- A first-pass-quality goal quotes the kinds of `cross:` items from the user's product repos, not from runs on
  `ardhan` itself, and names what the implementer brief already asks (`grep -n "Before you finish" src/briefs.js`)
  so the planner extends that line or one core skill instead of adding a step.
- A long goal with backticks and quotes goes in a scratch file and is passed as `"$(cat <file>)"`; several planners
  can run in the background at once.
- Give the start order with the reason (a faster check suite first, because every later run pays that check in
  each round). A run whose criterion is a wall-time limit on a check must run while no other run is checking: a
  second suite beside it pushes the time over the limit. Approve it at once after the yes and queue its start behind
  the running one (`~/ardhan/skills/ardhan-run-ops/references/parallel-runs.md`); tell the user it starts by itself, also when the first run ends
  blocked.
- When the user's yes was to "approve and start", start the run then, even if you had suggested a later start; say
  in one line what the earlier start costs.

## Offline A/B of one role (a tool, a hint, a brief change)

Use to test "would agent X do better with Y" without a real run, no Ardhan code change, no run record created.

1. Check the role can even reach Y first: read `buildCommand` in `src/cli-agents.js` for the host's harness. On the
   Hermes host agents start with `-t file,terminal` (read-only) or `file,terminal,todo,skills`; an MCP server is added
   as a toolset by its server name (`-t file,terminal,codebase-memory-mcp`). Also note the role's `cwd` in
   `src/engine.js` (the planner runs in the main checkout, builders in `~/.ardhan/worktrees`).
2. Pick 2-3 finished build runs of one repo. Ground truth from the record: `worktree.baseCommit` (where it started),
   `files` keys (what the run really changed), `spec.text` (the original spec), `usage` (whole-run tokens, to size
   the role's share).
3. `git worktree add --detach <scratch>/wt-<id> <baseCommit>` per run (the record's own worktree is usually removed).
4. A scratch `.mjs` imports the real brief builder (`plannerBrief` etc. from `~/ardhan/src/briefs.js`), with no
   lessons, skills or ticket so variants stay equal, and spawns the same argv `buildCommand` uses, with `cwd` = the
   worktree and `--usage-file <tag>.usage.json`. Variants differ only in toolset and one appended prompt line. Run the
   variants in parallel (read-only roles); expect ~2-4 minutes each on Opus high.
5. Score only the final answer: the `{"type": "result"}` line's `text` in the stream-json output. Grepping the whole
   output counts paths from tool inputs and inflates recall. Count tool use from `"type": "tool_use"` lines (each
   name appears twice in the stream, once in the result); tokens from `input_tokens` in the usage file.
6. Include a "tool available + hint" variant and a "forced to use it first" variant: an agent often ignores a tool it
   is only told about, so availability alone proves nothing either way.
7. For a review role (`mrReviewPrompt`, or `reviewPrompt` of a run), the ground truth is a human reviewer's findings on
   an MR: read them with `glab api projects/:id/merge_requests/N/discussions`, and find the head they saw with
   `.../merge_requests/N/versions` (the newest version created before their note; `base_commit_sha` is the merge
   base). Pass no earlier notes and a neutral description (later descriptions mention the fixes), use `readOnly: true`
   (no containers or test runs), append `schemaInstruction(MR_REVIEW_SCHEMA)`, and score by hand per human finding:
   caught, partly (flagged as a question or out of scope) or missed, plus whether the severity matched. Leave out
   findings no code reading can reach (merge order, ops settings) and say which.
8. Old vs new prompt of a change still on a run branch: in one scratch `.mjs`, `await import()` the brief builder from
   `~/ardhan/src/briefs.js` (old) and from the run worktree's `src/briefs.js` (new); everything else equal.
   - Use the spec of the run that built the replayed head. A spec from an earlier phase (the head already has a later
     follow-up's changes) makes both prompts spend findings on spec drift and hides the difference.
   - A follow-up replay passes `followUp.open` texts taken from an old run record; their wording came from the old
     prompt (an item that names `README.md` invites a docs fix to close it), so it cannot prove a new rule about how
     items are framed. Say so, or produce the open item with the new prompt first.
   - A reply whose JSON does not parse is a format failure to report; recover its `findings` array with
     `json.JSONDecoder().raw_decode` from the `[` after `"findings"` to score it.
   - A change to what notes show (status, MR guide): copy a real run record into a temp `ARDHAN_HOME`, set the new
     field as the engine would write it, and run `ardhan status` from main and from the run worktree side by side;
     call `mrBody` from the worktree's `src/forge.js` for the guide. Delete the temp home after.
   - An extra pass of a lane over finished runs ("would the cross-check still find something after the last repair?"): work in
     `git clone --shared --no-checkout` copies with `origin` removed, checked out at the final head (`verified.head`, else
     `reviewedHead`). `since` is the newest branch commit older than that lane's `startedAt`. Build the prompt with
     `reviewPrompt({ kind: 'cross_check', followUp: { since, open } })`, with the user's resume notes as `decisions`, and
     launch it with `cliAgentBackend` from `src/cli-agents.js`. Print the prompt sizes and diffs in a check mode first, and
     read the ChatGPT quota. Run the same diff through the lane that already reads it as a control: without it the replay
     proves only that defects remain, not that the extra lane is better.
   - A second pass nearly always reports something, so the share of runs with a finding is not the result. Read the code of
     each blocking finding and sort it: real, unlikely input, or a limit the spec or README already accepts. Check whether the
     real ones still exist on the current `origin/HEAD`, settle their real harm (`ardhan-run-ops`
     `references/judging-specs.md`, "settle its real harm"), and only then report those to the user as work of their own. Count the repair
     rounds the lane would add, and prefer a narrow trigger (a repair in risky paths) over every run. A follow-up on the repair
     diff costs close to a full review, because the callers are read again: do not promise it as cheap.
9. Report a table per run and variant, the noise between two near-identical variants as the error bar, and only the
   differences larger than that. Clean up: `git worktree remove --force`, `git worktree prune`, and delete any index
   or profile the trial made.

Result already measured (do not re-propose without new evidence): giving the planner the codebase-memory graph. With
a hint it never called it; forced, it still read the same files, spent 16-54% more input tokens and named no more of
the changed files. Indexing is cheap (seconds); the use is what costs. A run's tokens sit mostly in implementer and
reviewer rounds (planner well under a tenth), so aim token experiments at those roles first.
The MR reviewer was measured the same way against a human reviewer's findings: forced graph use cost 28-44% more
input tokens and caught the same or fewer findings. The graph tools ran fine in both trials, so "install it properly"
would not change this. What the reviewer did miss in both variants (a schema constraint, missing audit logging) and
rated too low (auth and token-handling issues the human called blocker or high) is the real weakness. Causes found in
the run records: `reviewPrompt` had no severity rubric (security and contract defects landed in MINOR, which never
blocks), follow-up rounds and the MR Reviewer guide kept only the last round's MINORs (an early finding vanished),
a MAJOR trust gap was "fixed" by a README edit, and the run reviewer had no lens list while the MR reviewer did.
All four were addressed in one change (`grep -n reviewedMinor ~/ardhan/src/engine.js` shows whether it is
installed). Replayed against the human findings: carrying open MINORs is a proven gain (the lost early finding now
reaches status and the Reviewer guide); the severity rubric and lens list found the same findings as the old prompt
with fewer tokens, so they are not a measured recall gain. The "doc-only fix does not resolve a code defect" rule does
not fire when the open item itself names a doc file (the reviewer judges the item by how it was framed), so fix that at
the round that first frames the finding, not in the follow-up. Do not propose more prompt wording for recall without a
replay that beats this; the remaining misses need context the reviewer lacks, not wording.

## Why did a review miss a defect (diagnose before replaying)

Free and done first; a replay costs ~1M tokens per variant.

1. Get the human's findings and the head they saw (`discussions` and `versions` APIs, step 7 above).
2. Find every Ardhan run that built that MR (`mr.url` in `~/.ardhan/runs/*.json`, follow-up runs on the same MR
   included) and print, per round, `history[].review` / `history[].cross` (summary text) and `history[].findings`
   (severity, title, file).
3. Classify each human finding: never found; found but rated too low (MINOR, so it never blocked); found then gone
   in a later round without a code fix (follow-up rounds only re-check carried items); closed by docs only. Each class
   points at a different part of `reviewPrompt` / `followUpChange` / `reviewNotes`, so the fix goal can name it.
4. Only then replay the old and the new prompt on the same head (Offline A/B above) to prove the fix.

## Skills for run agents, and ideas from other harness repos

The user's decisions, with the full mapping and phases in `~/.ardhan/specs/run-skills-plan.md`:

- Run skills are bundled in `ardhan` (`skills/run/`), in three tiers: core by role, stack by repo and scope
  paths, design only on UI work with Ardhan picking one. Chat-only skills stay out of the repo, on the user's device.
- A bundled skill is a merged, shortened version (the user's copy plus the best upstream source), not a plain copy,
  with its sources named and a third-party notices file. Cut while merging: every bundled skill is paid in every brief.
- Fewer review round trips come from giving builders the reviewer's own text, not new skills: the implementer and repairer get `core/review-lenses` as a self-check before finishing, and the planner's acceptance-criteria skill asks for criteria on state that changes under the user (other account or sign-out, late response, retry mode, failed storage write, remount after delete) and, for screens, the main action, destructive action, every state and the real width.
- Cross-stack UI principles (action hierarchy, honest loading/empty/error/disabled/read-only states, one edge and a spacing scale, shared variants instead of page overrides, focus, real target width, a per-heading self-check before finishing) go in their own design-tier file loaded on every UI signal next to the one stack design skill, for implementer, repairer and UI reviewer. Not into `match-existing-ui`: `MAX_DESIGN` is 1, so shadcn, Expo and new-surface runs would never see them. Remove the overlapping lines from the stack design skills. Sources picked for it: `jakubkrehel/skills` better-layout, better-colors, better-accessibility and better-writing (short rules, MIT, audits pass), plus `ibelick/ui-skills` baseline-ui; landing-page or taste skills do not fit product screens (see the `find-skills` skill). Draft and licences: `~/.ardhan/upstream/review-skills/ui-principles-draft.md`.
- The skill text goes inside the brief, not a name hint: a hint only works when the agent has a skill tool and the
  named skill exists in the folder that host loads from.

Rules for writing a skill that is inlined into a role's brief (each one was a blocking review finding on the first
bundle):

- Bundled skill files may not contain "commit", "force" or "amend", and design-tier bodies may not say "skill(s)" (test/run-skills-files.test.mjs checks): draft with "before you finish", "the stack's design guide", "pass on the base".
- Leave severity labels, confidence and blocking rules to the brief. A skill shared by the run reviewer and the MR
  reviewer meets two different scales, and its own labels are invalid in one of them.
- A skill for a read-only role (planner, debugger, reviewer) may not ask for an edit, such as adding logging: the
  engine counts a read-only agent's edit as a failed attempt. Say "use existing logs or non-writing probes, and report
  the instrumentation the repairer should add".
- Every checkbox in the spec's criteria list is parsed as a criterion the run must meet. A planner skill that wants
  human-only checks must send them to Risks, not tag them inside the checklist.
- Do not restate a rule the brief already gives, in any wording; a keyword test for repeats misses paraphrases, so
  read the skill next to the brief.
- When a skill is chosen by risk, feed the selector the same risk input the review gates use (rename sources
  included), or a file moved out of a risky path loses its security skill.
- Credit every source the text passed through, including the host's own adapted copy, not only the original upstream.
- A skill that reaches both writing and read-only roles (a stack skill goes to the implementer and to the
  cross-checker) may not tell the agent to run tests, formatters, builds or migrations outright. Write "run these
  checks only when this brief lets you run commands; otherwise name each check for the repairer".
- Read every command a skill recommends for what it does on real data. Profiling advice such as `explain analyze`
  executes the statement, writes included: require a disposable database or a rolled-back transaction.
- A selector that reads the repo must read the tree under review (the run worktree, the MR head's probe tree), not
  the user's main checkout: a package the change itself adds is otherwise invisible. Bound any walk up the folders
  by the repo root, refuse paths that resolve outside it, and treat a manifest that fails to parse as "stop here",
  not as absent, or a parent's manifest decides for the wrong package.
- Scope paths taken from a spec are prose: keep bracketed route segments and globs (`app/[id].tsx`), and expect
  words with a dot (`Next.js`) to count as paths and switch off a no-paths fallback.
- Open a third-party skill's folder before promising to bundle it (`du -sk` per subfolder, then the top of its
  `SKILL.md`). A large design or tool skill is often a short router plus a binary engine and many reference files;
  only one self-contained reference (a quality floor, a checklist) can be inlined, and no bundled text may tell the
  agent to run the scripts or binary that stay behind. Name the bundled file after what it carries, not the product.
- Adapt bundled text from upstream at a pinned commit, not from the local copy: an installed copy can differ from
  its upstream, and the notices cite the upstream commit. If the fetch fails the run should block, not fall back.
- A UI signal built from folder names (`app/`, `pages/`, `components/`) also matches backend trees (Laravel
  `app/Http`, Python `app/main.py`): do not count a folder match for backend source extensions, and test both.
- The approved brief outranks every bundled skill, and the skill must say so in its first lines. Upstream design
  and style skills state some rules as absolute ("a ban, no brief earns it back"); copied as is, they tell the
  agent to delete what an acceptance criterion or a supplied design asks for. Rewrite each as a default that an
  acceptance criterion or design image overrides, and grep the bundled file for "ban", "never" and "always".
- A framework skill reaches every project of that family, old versions and bare setups included. Gate each API,
  package and style prop it names on the project's own manifest ("only when `package.json` has X at a version that
  ships it; otherwise keep the project's equivalent"), or the agent imports things the project does not have.
- A scope path can be a folder (`apps/app/`), not only a file. A nearest-manifest lookup must start at that folder
  itself; starting at its parent skips the folder's own `package.json` and picks the wrong skill for the very
  monorepo package the scope names. Replay the selection with a folder-only scope as well as a file path.
- Name the review these runs need in the plan: per-task reviews of new skill files pass in under a minute and the
  same-family final review found none of the role conflicts above; the cross-model check found them in every phase
  where it ran (core, stack and design). Keep the cross-check on, and read a few of the new files yourself at READY:
  for a design skill read it whole, because no automated review judges visual guidance, and say that only a real UI
  run looked at by the user proves it.

Measuring whether the bundle helped: the plan file holds the baseline (share of build runs READY in round 1, repair
items per run by kind) and asks for a comparison after 20 new build runs. Count only runs started after the bundle
was merged and pulled, and split them by whether a cross-check ran: most baseline repair items came from the
cross-check and from unmet criteria, so a small run that passes round 1 with no cross-check says little. Report the
count so far with that split each time a run finishes, and cut a skill only on the full sample.

Procedure for "which skills or which ideas from repo X would improve Ardhan":

1. Rank by what the run records show, before reading any catalog: count open items by kind over finished build runs
   (`history[].items` in each run record, prefixed `ac:`, `cross:`, `review:`, `check:`; `counts` is empty once a run finishes, so it undercounts) and the share of runs
   READY in round 1. A skill or pattern that targets none of the large kinds is not worth its tokens.
2. Check that skills reach the agents at all. Replay the selection over the saved specs: import the selection
   function from `~/ardhan/src/` in a scratch `.mjs`, feed it each run's `goal` and `spec.text` per role, and
   count what each role gets. Compare the folder the selector scans with the folder the host's agents load from, and
   read the toolsets each role starts with in `buildCommand` (`src/cli-agents.js`).
3. For an outside repo, clone it shallow into the scratch folder (`web_extract` may refuse GitHub; `gh api` and
   `git clone` work) and index every skill's name and description with a script; read in full only the ones about
   process and review. Say plainly which bodies were read and which only indexed. Look for the kit's own evaluations and
   its list of removed parts (README, `docs/`) first: a part its author measured as no better than a plain request is a
   "don't build", whatever its text promises. When the user asks how fast or good the kit is and it publishes no number,
   say so in the first line, measure our side, and label any comparison from its design as inference.
4. Compare each candidate with what Ardhan already enforces in code (gates, risky-path trigger, repair ladder,
   cross-model review). Recommend the pattern as a change to a brief or a step, not an install of the outside
   toolkit; hooks from outside are code that runs on every tool call.
5. Before bundling a third-party skill, read its licence from the file and from its upstream repo
   (`gh api repos/<owner>/<repo> --jq .license.spdx_id`); the lock files (`~/.agents/.skill-lock.json`) name the source of
   skills installed by a tool. A copy with no recorded source is matched by name and path only: say so.
6. Detect the stack from each project's manifests and the spec's scope paths, and list the stacks the user's real
   projects use (the `repo` of each run record) to find skills that are missing, not only ones to drop.
   Read `package.json` in the workspace packages (`apps/*`, `packages/*`), not only at the root: a pnpm or turbo
   monorepo keeps its framework dependencies there and its root file names none. Any selector that tells two
   stacks apart by a dependency (React web or React Native for the same `.tsx` file) must read the nearest
   `package.json` above the path; a root-only check gives the wrong skill in a monorepo and no fallback at all.

7. An outside idea that maps onto an existing Ardhan mechanism is "covered" only once the run records show that
   mechanism firing on client repos and doing its job; otherwise the gap is its trigger or its reach. Check each before
   you write "covered" in the table, not when the user asks again:
   - Trigger: count it in the store it reads (for the repeated-lesson → lint/test criterion rule in `src/briefs.js`:
     `hits >= 2` per file in `~/.ardhan/lessons/`, client repos apart from `_ardhan-self.json`). When hits stay low, read
     how many saved lessons `retroPrompt` lists: a repeat of a lesson outside that list is saved as new.
   - Reach: stored knowledge helps only when it is shown. Replay the selection (`lessonsBlock` in `src/briefs.js`) over
     past runs: of the lessons saved before the run that name a file the run changed, how many were shown? Compare with a
     selector that uses only what is known at plan time (the spec's scope paths). Evicted lessons and later hit counts
     are not visible in the replay; say so, and that better recall is not yet fewer repair rounds.
   - Review lanes: in rounds where two lanes read the same code, count the rounds each one blocked and each one blocked
     alone. Then check which lane reads the code after the last repair: a lane that runs once leaves the fixes to the
     others. A lane that blocks more may only grade harder, so replay it on finished heads before proposing an extra pass.
   - Setup: group `corrections[]` notes that name setup, a worktree or missing dependencies by cause and date, drop the
     causes a later commit fixed, and trace the rest in code. Setup failures look like code failures in the item counts.
8. Answer "adopt X's workflow" as a table: idea → Ardhan's mechanism (`path:line`) → covered / partly (name the gap)
   / new, then at most two gaps with measured evidence, and a "don't build" list (a mode router when run skills plus
   the task contract already route; a restate step when the spec's Assumptions/Open questions already do it).

### Whole-codebase review: route to the dash plugin, no engine of our own

Measured once on a 171-file backend: 12 minutes, about 1.1M new tokens, 0 critical, 0 high, 10 medium and 32 low findings.
The 10 medium ones held when read against the code. It is useful before a release or a handover, not weekly, so it is on
demand only: `ardhan audit` runs the plugin's skill headless as a background run (`src/audit.js`), for follow, status and the
phone message. The review itself stays the plugin's: copy none of its checklist or prompts, and build an engine only when the
user needs what it lacks, such as a cross-model check. The audit depends on the skill's name, its `docs/review/` folder and
the `Verdict` line and `Findings` row of its template; a plugin update that changes them blocks the run. Claude's result
`usage` leaves out the reviewers the skill spawns, so the auditor's tokens are summed from `modelUsage`.

### Changing the severity questions of the MR reviewer

Re-grade past findings from `~/.ardhan/reviews` with the old and the new wording, twice each, before changing
`SEVERITY_QUESTIONS`. On 115 findings the questions gave the same level twice for 105, the old one-line scale for 98. The
decision to block or not was about as stable (109 against 111), so do not claim more than that. A first wording rated silent
data loss as medium because the trigger was rare; that is why the high question names it.

### Knowledge Ardhan learns per repository (user decision)

Per-repo knowledge (lessons, an app map of start/seed/sign-in/routes/selectors) is built as a by-product of a run the
engine already does (the retro, the tester's real test), stored under `~/.ardhan/` (`lessons/`, `projects/<repo
folder>.*`), never generated at `ardhan install` (install is per host, not per project) and never committed into the
client repo. Why: install-time mapping spends tokens on repos that may never run, goes stale, and a file in the client
repo needs its own commit and MR. Feed it to the next run's brief as possibly-stale reported data, with secrets
redacted before saving.

## Integrating Ardhan with an outside tool (Orca and the like)

1. Read the tool's real docs, not a summary: its `llms.txt` and `sitemap.xml` give every docs URL (fetch them with a
   small script into the scratch folder; `web_extract` may refuse GitHub, `curl` of raw README works). For Orca also
   read the version-matched guides from the installed binary (`orca skills list`, `orca skills get <name> --full`,
   `orca --help`, `orca <cmd> --help`), because the CLI flags must match the build on this machine.
2. Probe the live state read-only before proposing anything: for Orca `status --json`, `worktree ps --json`
   (orphan rows, cards, comments), `repo list --json` (`externalWorktreeVisibility: hide` hides run worktrees),
   `agent hooks status --json`, saved tracker connections. Gaps found this way beat gaps guessed from docs.
3. Diff against what Ardhan already does (`src/orca.js`, `src/tracker-orca.js`) and propose only the missing part,
   in phases, smallest high-value first. Name what not to adopt and why: anything that makes runs need the GUI app
   (creating worktrees through the tool), replacing Ardhan's gated engine with the tool's experimental orchestration,
   duplicating what Hermes already does (usage, cron, bots), and anything that publishes outside the company
   (shared artifacts or public links: only on the user's explicit request with a preview, whichever agent makes it).
4. Keep the integration optional per device: behind a config flag that `ardhan install` never sets, zero calls when
   off, one note when the CLI is missing (code 127), and a no-tool hint on every path that reads through it (for
   example "paste the ticket text" for browser-read trackers). A device-setup script sets the flag only where the
   tool answers. Put these as acceptance criteria in the spec, with a zero-calls-when-off test.

## A new model source for Ardhan roles (free or cheaper models)

Use when the user asks whether Ardhan can use another provider's models (free tiers, an aggregator, a subscription).
Answer with the facts below; nothing is planned until they ask for it in their own words.

1. Read the routing first: roles name `provider/family` (`src/models.js` `DEFAULT_ROLES`), and `src/cli-agents.js`
   launches only the programs it knows (Claude, Codex, Hermes with `HERMES_PROVIDER`). A provider outside that map
   needs a new CLI backend, so it is a code change.
2. Check how the models can be reached, from the vendor's own harness docs (OpenCode: `opencode.ai/docs/console/harnesses/<host>/`).
   A free tier is often limited to the vendor's own client: OpenCode's free chat models return 403 through the
   Hermes `opencode-zen`/`opencode-go` providers, which serve only paid or Go models. They answer only through
   `opencode run --agent <agent> -m opencode/<model> "<prompt>"` (no login needed). Prove it with one trivial, non-client
   prompt before claiming it works. Do not propose driving the vendor's local server to get around the 403, because
   that dodges a limit the vendor set on purpose.
3. Read the vendor's privacy section per model before naming any for client work. A model whose data is "retained
   and used to improve the model", or whose terms say "no confidential data", may not receive client code (check the
   company's information security policy). Only models stated as zero-retention or no-training qualify, and say which ones.
4. Size the saving against the roles. `cheap` runs only the end-of-run retro (`grep -n "'cheap'" src/engine.js`),
   so moving it saves little. A weaker model in an implementer or reviewer role causes more repair rounds, and those
   run on Opus, so the Claude cost goes up. The one real lever is the case where a role falls back to Opus (a
   cross-check past the ChatGPT quota limit).
5. Free tiers are "limited time" and stealth models change often: any backend must fall back to Claude when the
   model is gone or refuses.
6. Verdict first. The deciding question for the user is whether they actually hit their Claude plan's limits.
   The real-friction rule above, and any pause on Ardhan work in the user's own `~/.ardhan/private/preferences.md`
   (optional file), still apply before planning a run.

## Reviewing a proposed change to Ardhan's own flow

Use when the user brings new rules for how runs plan, ask, test or ship (often as a hand-off prompt) and asks "think
first" or "wdyt". Nothing is planned or edited until they say so; read-only greps are fine and make the answer concrete.

1. Check every `path:line` the proposal names (`grep -n`), and say which ones moved.
2. Map each proposed step to the code that already does it before calling it new work. These seams are often already
   there: auto-start without a spec yes (`isSmall` in `src/ticket.js`, the own-typed-command rule in `src/hook.js`
   `onTool`), the draft MR at the first checkpoint (`createDraft` in `src/engine.js`), `ship` opening a ready MR with
   reviewer, assignee and labels from project config (`mrFields`) and moving the ticket (`moveTicket`), the
   `inWorktree` check in the hook, and the bug-fix flow (reproduce, root cause, failing test, keep the test):
   `skills/run/core/tdd.md` (RED first) for implementer and repairer, `core/debugging.md` for the debugger at ladder
   rung 2 (`rungFor`), the no-op re-check and `baseStop` for failures the change did not cause, and the regression-test
   gate (`grep -n regressionGate src/loop.js`; where it exists a bug spec's `## Regression test` must fail on base and
   pass on head). Text in a brief is advice; only an engine check enforces it, so say which one a step has. Answer as "already exists" and "what actually changes", so the user sees the real size.
3. Name every conflict, and ask which side wins: a conflict with the user's standing rules (draft MR at start, one MR
   per ticket, guarded proof), or with the prompt's own Out of scope list (a new rule that changes `approve`, `ticket`
   or `plan` cannot go into a spec that excludes them). Once they decide, update the rule wherever it is written down
   (user profile, this skill, the repo's `SKILL.md`), so no two copies disagree.
4. Trust gates: a new record that clears the last gate before ship (a "verified" mark, a proof count) is an approval in
   practice, even when its command "approves nothing by itself". Have the hook refuse it from a run worktree
   (`inWorktree`), key it to the head and compare that head with the worktree's real `HEAD` at ship time. A real-test
   count gate needs pass > 0 and not-run = 0 as well as fail = 0, or a test where nothing ran passes it.
5. The real test of a change to the ship or proof guards proves the hook's decision with a tool payload. It never runs
   a real `ship`, which would mark a real PR ready.
6. Recommend a split: a change that relaxes a guard goes in its own spec, after the low-risk ones, so its review
   cannot hold the others back.
7. Adding review agents or lanes (specialist reviewers, a tester): keep one owner of the acceptance-criteria verdict
   (the code reviewer, plus real-test results by AC id), or two agents disagree on a criterion and the repairer flips it.
   Only defects block: map design/UX findings so P0/P1 block and polish goes to the MR as a non-blocking list, or
   taste findings burn every repair round. Gate each specialist on what the diff touches, run it on the whole branch
   (not per team task), merge every lane's findings into one repair pass, and re-run only lanes that failed or whose
   area the repair touched. A reviewer that cannot see the rendered app must list visual checks as not done. Give
   each new role its own `DEFAULT_ROLES` entry and name the extra parallel load against the Claude plan's quota.
8. Outside source files a plan goal tells the run to merge (upstream skill texts): fetch each from its upstream at a
   pinned commit into `~/.ardhan/upstream/<topic>/` (commit in the file name) and give the absolute path, the full
   40-character commit and licence in the goal (`~/ardhan/skills/ardhan-run-ops/references/judging-specs.md`, "Inputs from outside the repo"). Not the scratch dir (pruned when idle, and re-plans outlast it), not uncommitted repo files
   (the worktree starts from origin), and not an installed copy under `~/.hermes/skills` (it can differ from the
   upstream the notices cite; see the pinned-commit rule above).
9. When the user asks for the flow difference "in an artifact", write one self-contained HTML file to
   `~/.hermes/artifacts/<topic>.html`, in the style of the files already there. Include: stops-per-run before and after,
   swim lanes (you, main chat, Orca tab, Ardhan) with removed and new steps marked, a step table with a rule column,
   which gates exist today, risks with their cover, and the recommendation. Reply with the absolute path.

## Ardhan behaves differently in Claude Code or Codex than in Hermes

The engine is one checkout shared by every host (`ardhan install <host> --dry-run` shows the links and hooks), so a
difference almost never comes from the install. Trace it in this order:

1. Skills first. Every host loads `ardhan` and this skill from `~/ardhan/skills/` (`ardhan install` links both),
   and Claude Code also reads `hosts/claude-code/commands/ardhan.md`. Check that the host's links exist
   (`ardhan install <host> --dry-run`) and that the device's checkout is current (`git -C ~/ardhan status -sb`).
   Then grep for a rule that lives in a host-only place (a Hermes-only skill, memory, `SOUL.md`, `CLAUDE.md`): that is
   the usual cause, and the shared text may say the opposite.
2. Then the `--host` branches in code: `defaultHarness` in `src/cli-agents.js` (Hermes runs role agents through
   `hermes chat`, other hosts through `claude -p` / `codex exec`), `quotaUsage` in `src/host.js` (live ChatGPT quota
   through `hermes usage` on every host; an unknown quota sends the cross-check to Claude), the
   Hermes plugin's deterministic `/ardhan` (`hosts/hermes/ardhan/__init__.py`) vs the Claude command prompt, and the
   hook events (`pre_llm_call`/`pre_tool_call`/`pre_verify` vs `UserPromptSubmit`/`PreToolUse`/`Stop`).
3. The host order is `--host`, `ARDHAN_HOST`, the environment (Hermes, Claude Code or Codex session variables), then
   `~/.ardhan/config.json` `host`, then `terminal`: a bare `ardhan` call from Claude Code on a machine with
   `"host": "hermes"` runs as a Claude Code run.

Fix by moving the rule into `ardhan` (a flow rule) or this skill (a pitfall), and the Claude command bullet that
contradicts it, then ship it as in SKILL.md, "One copy, every host and device" (`npm run test`;
`test/skill-doc.test.mjs` asserts skill wording). Hermes tool names here map to the other hosts through SKILL.md,
"Tool names".

## Leftover review MINORs on ardhan

Use when the user hands over leftover review notes on Ardhan's own code ("take a look at these minors").

1. Find each note's exact text: the MINORs in `history[].findings` of the run that built the MR (`~/.ardhan/runs/*.json`,
   matched by `worktree.branch`). Notes from a chat-side review are not in the record; work from the user's wording.
2. Re-probe each on current `origin/main` with a scratch `.mjs` in `$TMPDIR` that imports the real function, never by
   reading code alone:
   - spec parsing: `specSections(text)` from `src/store.js`, one line per input with ACCEPTED / moved to questions;
   - hook decisions: `onPrompt(payload, { host, home })` then `onTool({ session_id, tool_name: 'terminal', tool_input:
     { command } }, { host, home })` with `home = mkdtempSync(...)`, printing BLOCKED / ALLOWED;
   - wording notes: run `node bin/ardhan.mjs help` and the error paths, and grep the user-facing strings in `bin`, `src`,
     `hosts/hermes/ardhan`, `hosts/claude-code` (DeepSeek's `src/index.js` keeps its own `plan` action on purpose).
   Add a negative control to every probe (the hook with no prompt at all must print BLOCKED): an ALLOWED result is
   only evidence once the same harness can block.
3. Report per note: confirmed or already fixed, the cause as `path:line`, the one-line fix, its side effect, and the
   tests that assert the old text. Change nothing yet.
4. Size the fix before proposing a run: a few lines plus tests is a hand fix on one branch (failing test first, one
   draft PR); an Ardhan run (planner + review rounds) only pays off for larger or riskier changes. Recommend one and
   ask which.
5. Hand fix proof: before any suite run, grep `test/` for the old output's shape (its regex or literal, e.g. a
   `[a-z0-9]{4}` tail) and for tests whose intent the change flips (a "name taken → pause" test becomes "name taken →
   `-2`"); update those first, because the full suite takes minutes and one stale assertion means paying it twice.
   Then run the focused test files, then `git stash push src/<changed files>` and run them again (the new
   assertions must fail on the old code), `git stash pop`, then `npm test` once. Open the draft PR with
   `gh pr create --draft --assignee @me --body-file <scratch>` (summary naming the client runs behind it, proof, a
   to-do for the measurement) and put both counts in the report.

## A before-and-after benchmark

1. Pick a repository with no client data and no team MR rules. Do the pre-flight in SKILL.md ("Before the first run
   on a repository"). Confirm the tasks cannot touch anything live (real orders, production data, real keys).
2. Choose a small fixed set of tasks of different kinds: a bug that needs a real external call, a remove-duplication
   refactor, a UI feature, a speed task, and, when past send-backs were about design, one task with a design file.
   Each needs a basis you checked yourself: reproduce the bug, count the duplication, time the suite. Drop a
   candidate you cannot confirm, and label a task that is only your suggestion as such.
3. Write the fixed conditions, the goal texts word for word, and the measures into one file under `~/.ardhan/specs/`.
4. Plan each task with Ardhan, show the specs exactly, get the user's yes, and run them one at a time.
5. Stop at READY. Test every result by hand (real call, real browser, measured time) and record defects the run did
   not find. Take plan time, start-to-READY time, rounds, tokens and blocking findings from the run record.
6. Then look for what the records do not show: leftover processes and listening ports, restarted services, tokens
   used by chats opened at READY, and whether the lessons the retro saved would change a later run.
7. For the second pass, clear the repo's lessons first so it gets no head start, and reuse the same base commit and
   goal texts.

A handful of tasks is a small sample: only a large difference means anything, and clear, self-contained tasks do not
reproduce problems that came from unprovable criteria or design mismatch. Say both when reporting.

## Mechanics worth checking first

- A run's process cleanup follows the children of the agent process it started, and only when an agent is killed.
  Under Hermes the agents' commands are not among those children, so look for leftovers by working directory and
  port, not by process tree.
- At READY, and again when the stage changes to the ship preview, Orca opens a needs-you chat; each may repeat the
  real test. Count them when judging cost and when looking for who started or stopped a process.
- A lesson that only restates a finished task, or one user decision about one screen, is noise: judge the lesson
  store by whether its entries would change the next run.