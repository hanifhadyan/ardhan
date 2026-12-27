---
name: coding-agent-harness
description: Use when changing, judging or improving Ardhan itself.
---

# Coding-agent harness (Ardhan)

Changing, judging and improving the user's orchestration harness, Ardhan (`~/ardhan`, JS; core in `src/engine.js`, `src/runner.js`, host coupling in `src/agents.js`, `src/host.js`, `src/cli-agents.js`). Running and relaying a run is `ardhan` plus `ardhan-run-ops`; this skill is for work on Ardhan itself.

## Read first

- `~/.ardhan/private/preferences.md`, when it exists: this user's own rules (style, projects, decisions). They win over every file in this skill.
- `references/working-rules.md`: the standing rules for Ardhan work (plan first, scope guards, subscriptions not API keys, ticket flow, MR rules, reviewer comments, parallel work). Read it before planning, starting or advising on any Ardhan work.
- On Windows, load `ardhan-windows-worktree-tests` before the first test run, also as a run's implementer: the suite has known base failures and takes long enough to change the order of work.
- `references/improving-ardhan.md`: standing decisions on improving Ardhan, where the facts are, "is it good / did it improve", offline A/B, skills for run agents, outside tools, new model sources, reviewing a proposed flow change, host differences, leftover MINORs, benchmarks.

## Where the rest lives

| Topic | File |
|---|---|
| Building Ardhan with Ardhan (dogfood loop), triaging open Ardhan PRs (merge or close) | `references/dogfood-loop.md` |
| Watching runs and triaging failures | `references/watching-and-triage.md` |
| Changing the harness (code, tests, docs) | `references/changing-the-harness.md`, `references/harness-design.md`, `references/readme-sync.md` |
| Board, animated office, live worker log | `references/harness-design.md`, "Changing the board" and "The animated office"; look and prototypes: skill `mock-only-what-surface-can-render` |
| Run quality and token audits | `references/harness-quality-audit.md`, `references/token-usage.md`, `references/run-audit-and-benchmark.md` |
| Real tests (web UI, backend API, briefs) | `references/real-test-web-ui.md`, `references/real-test-backend-api.md`, `references/real-test-ardhan-briefs.md`, `templates/cli-flow-realtest.mjs` |
| Ticket flow, design artifacts | `references/ticket-flow.md`, `references/design-artifacts.md` |
| Orca, Hermes gateway | `references/orca-integration.md`, `references/ardhan-hermes-gateway.md` |
| Security gates, decided security rules, security audit of Ardhan | `references/security-posture.md` |

## Deciding what would improve run quality

For "which skills or outside workflow kit should Ardhan adopt" and "do skills reach the run agents": measure the repair-item sources in the run records first, check the folder, tool and matcher gates, then map each candidate to a measured failure class. For "review our token usage" / "what can we optimize": split the run records by period and run kind, then measure role shares, repeat rate per item source, nth-review cost and re-plan cost before proposing a lever. Procedure, data locations and report shape for both: `references/harness-quality-audit.md`. For "runs take too long" / "too much back-and-forth": measure the engine (per-run timeline, wall vs agent-busy time, rounds started by main-chat notes, tester re-run cost) AND the main chat (heartbeat wake-ups, post-merge chores asked one by one) before proposing: `references/run-audit-and-benchmark.md`, section "Runs take too long".

## Writing the goal for an Ardhan fix run

- When a goal changes a constant (a limit, a default) or widens a classifier (a path regex such as `DEFAULT_RISKY`, a file-kind matcher), grep `test/` for every test that asserts it, and for tests that use sample paths as the "plain" case (`src/a.ts`, `api/`, `package.json`) which the wider pattern now matches, and name each such test file in the goal. The planner splits files across team tasks and a task may not edit a file it does not own: an unnamed test that pins the old value (e.g. `BRIEF_MAX_CHARS` in both `run-skills-files.test.mjs` and `run-skills.test.mjs`) costs repair rounds and a debugger call.
- Cite earlier runs by run id, not by their (merged) PR number, and say "new branch from main" when it is new work. A PR number in the goal makes the planner write `- Branch: !N`, and a merged PR then blocks the run at once ("MR N is merged, not open"). Recover without planner tokens: copy `spec.text` from the run record minus that line, `ardhan stop` the run, `ardhan run --repo . --spec-file <file> "<title>"`.
- Per defect, give the traced root cause with `file:line`, the run evidence (log line), the fix direction and the test file; then the planner reads instead of exploring, which also keeps it under the 10-minute silence limit on Windows (`ardhan-windows-worktree-tests`).
- When a goal has the engine read a file an agent wrote (evidence, a map, a manifest), put the safe-read rules in the goal so the cross-check does not find them one repair round at a time: refuse a symlink with `lstat`, then open and compare `dev`/`ino` of `lstat` and `fstat` (`fs.constants.O_NOFOLLOW` is undefined on win32, so `O_NOFOLLOW ?? 0` silently follows links there), and apply any size cap after redaction, because `<REDACTED>` is longer than a short secret and an at-cap text grows past the cap.
- Work that touches the same files (`checks.js`, `engine.js`) goes in one run, even when it is two concerns: parallel runs on shared files conflict at merge and take longer overall. Say the merge in one line.
- A goal that adds a setting which weakens a protection says the setting is read from the home settings file only (see `references/security-posture.md`), so the planner does not reuse `projectConfig`'s repo-file merge.
- A goal that narrows a costly step (re-runs, reviews, checks) and keeps the old behaviour as a safety fallback: before running it, replay the cited evidence runs against the fallback condition (their `history[].items`). The fallback often fires on exactly the runs that motivated the change, so the saving is near zero; state the measured saving (minutes or steps from the records) in the goal, and offer the user the honest choice if it is small.
- Answer a planner question yourself when it is a small, reversible design choice: pick the option with no new syntax or surface, `ardhan run --answer RUN -- "<answer>"`, and tell the user which way you went.

## Real test at READY: status first and last

Run `ardhan status <RUN>` right before `ship-preview`, not only when the test starts: a real test takes many minutes and the run can be resumed into a new repair round meanwhile, after which `ship-preview` refuses ("run is review, not READY"). If it is running again, stop touching the worktree, report what the test proved and on which head, and repeat the test at the next READY only if the head moved. Recipes per kind of change: `references/real-test-web-ui.md`, `references/real-test-backend-api.md`, and for Ardhan's own engine (briefs, agent start, test runner, store locks, proof report and flow video, stall CPU sampling and agent env) `references/real-test-ardhan-briefs.md`.

## Review a test-file edit a run made to get green

When a repair rewrites tests that failed on base (common on Windows), read the whole diff before relaying. Accept platform portability (normalise CRLF before comparing, set `TEMP`/`TMP` as well as `TMPDIR`, `path.sep`, a folder junction for a folder symlink, a skip ONLY on the `EPERM` a missing symlink privilege gives, with the reason printed). Flag as weakening: a removed assertion, a widened expected value, a skip without a narrow condition, or a swallowed error. Count the failures on base first (`--test-name-pattern` on both trees) so you can say how many the edit fixed.

## Keep ardhan publishable

The repo is written to be public (rules: `docs/publishing.md` in the repo). Ardhan never installs the user's persona: `ardhan install` links only the CLI, hooks and three skills, and role agents start with `--ignore-rules`, so `SOUL.md`, memory and `USER.md` never enter it. Do not add client project names, the owner's identity or home paths to tracked files (code comments, tests, docs, skills); use placeholders (`my-app`, `PROJ-12`, `~`). A plan doc that lists what to scrub names the categories, not the client names. A rule that binds only this user (their projects, reviewers, health, schedule, a decision for their own installs) goes in `~/.ardhan/private/preferences.md`, never in a skill. `test/publishable.test.mjs` fails on a home path, an access token or any name in `~/.ardhan/private/terms.txt`; add each new client, colleague or host to that file the day it first comes up. The name check is skipped on a device without `terms.txt`, so read the test output for "skipped" before you trust a pass.

- `~/.ardhan/private/` is not synced by git: after changing it, say that other devices need a copy (recipe: `references/orca-integration.md`, "Reaching the user's other device through Orca").
- Removing a built-in value (a trusted host, a default that was on) changes every existing install at its next pull. In the same change, make the refusal name the setting to add, keep this device's behaviour through its local config, and list the per-device settings under "Before merge" in the PR. Find the projects that need one from the run records, not from memory.
- Scrubbing text: keep the rule and the technical fact, replace only the example, and move an owner-only rule to the private file before deleting it. When helpers do the scrub, read their whole word-level diff yourself and carry their "moved to private" list over; a guard test finds names, not client-domain wording.
- "Is there any company or project name left?": a passing guard proves only that the listed names are absent. Collect the names from the real projects on every device first (project folders, git remotes, ticket keys, hosts, commit authors), search files and file names for them and for their shortened forms, then add the missing ones to `terms.txt`.
- When a release step needs someone outside the chat (a sign-off, a licence question), say in the first mention what it is, who gives it and why it applies. A bare "get the sign-off" in every report only makes the user ask what it means. State the risk once; when the user decides, do the check they asked for and do not raise it again in each report. Publishing itself still needs their explicit go.
- The working repository is the public one: a pushed branch, commit message, PR body or run spec can be read by anyone at once. Read the outgoing diff and the PR text before a push, keep the `pre-push` guard of `docs/publishing.md` installed, and never add the older private repository as a remote or fetch from it: its history keeps the old text.
- Before a public repository becomes the installed checkout, list what writes or pushes there without a human read: `selfImprove`, draft branches and PR bodies of runs, skill lessons from background reviews. Give each a guard first (`references/security-posture.md`, "Private data in a push nobody reads"). Why: a habit that was harmless in a private repository publishes at once in a public one.
- To carry work from the private repository to the public one, move content, never history: diff two `git archive` exports, `git apply --3way` the wanted files, copy the uncommitted skill lessons too, then run the publishable test and read the diff. Never add the private repository as a remote.
- Skill lessons are written into this checkout by background reviews. Read them for names and client detail before you commit them.

## Orca integration

Decided card/tab/chat design, the adopt/skip feature map, how to research Orca's docs and live state, probe recipes, and how to run a command or copy private files on the user's other device over an Orca pairing (no SSH setup needed): `references/orca-integration.md`.
