# Auditing how well Ardhan works, and benchmarking it

Use when the user asks "is Ardhan good enough", "what should we improve", or wants a test run to see real time, result quality and token use. Investigate and report first; change nothing until asked.

## 1. Audit from the run records (no model calls)

Source: `~/.ardhan/runs/*.json`. One Node script written to the scratch dir (the hook and the terminal guard dislike long `node -e` one-liners), printing the first and last `createdAt` next to every total.

Numbers that answered the question:
- Runs by `kind` (absent = build, `review`, `resolve`), `stage`, `outcome`, repo folder.
- First-pass quality: READY build runs with `history.length <= 1` over all READY build runs. Median and worst `history.length`.
- Why rounds happen: prefixes of every `history[].items` entry (`ac:`, `cross:`, `review:`, `check:`, `note:`, `agent:`). Rounds where every check passed and only `ac:` items stayed open are proof gaps, not bugs (the read-only reviewer could not run the DB tests or the browser).
- `noop: true` rounds per day: shows whether an earlier loop fix held.
- Who does the QA: runs with a `corrections[]` entry of kind `note` (the user sent a READY run back), and what the notes say (layout defects, "spec was a planning mistake").
- Time: per role `agents[].endedAt - startedAt` (median, p90, sum of hours); per check `history[].results[].ms`; waits `execStartedAt - createdAt` (approval) and `ship.at - ready.at`.
- Tokens: `ardhan usage`, then `references/token-usage.md`.
- Lessons: `~/.ardhan/lessons/<repo>-<hash>.json`. Read `hits` on every lesson: all 1 at the 30 cap means the dedupe is not merging rewordings, and "top 5 by hits" is really the newest 5. Read `_ardhan-self.json`: an issue with `fix.landedAt` whose `runs[]` keeps growing after that date is a self-fix that did not hold.
- Where the effort went: share of runs on `agent-ardhan` itself against client repos.

Then read the code that explains each number before recommending anything (`src/lessons.js` dedupe, `retroPrompt` and `plannerBrief` in `src/briefs.js`, `nextIssue` in `src/self.js`, `buildCommand` and the spawn env in `src/cli-agents.js`, `levelOf` in `src/checks.js`). Check `git log` for a fix that landed after the last bad date before calling something open.

### "Runs take too long / too much back-and-forth"

The user feels the main chat, not only the engine, so measure both sides before proposing anything.

1. Per-run timeline from the record (script in the scratch dir): `createdAt`, every `agents[]` start/end with role and model, every `corrections[]` entry (`stop`, `note` with `at`), `ready.at`, `ship.at`, sorted by time. Print wall time (`createdAt` to ship/ready) next to agent-busy time (union of agent intervals): the gap is waiting on the user, the main chat or setup. Do not use `ready.at - execStartedAt`: a resume resets `execStartedAt`, so it shows minutes for a run that took hours.
2. Per-round items (`history[].items`, `timeout`, `noop`). Look for: rounds with 0 items that still ran repair+review+tester (a main-chat note after READY started them); the same `ac:`/`test:` id open 3+ rounds (a design gap the repairs chase edge by edge, or a wrong case text in the goal); `noop` rounds.
3. Count post-READY notes by kind across recent runs (for example notes containing `MINOR`): each costs one whole round. Check `src/engine.js` for which severities become repair items before calling it a workflow problem.
4. Tester cost per round on UI runs: compare the tester minutes in round 2+ with the repair's diff size (`follow-up review: repair since <sha> (N lines)` in `~/.ardhan/logs/<RUN>.log`) and read `testerRerun` in `src/engine.js` for which passed cases it re-runs.
5. Main-chat noise from `~/.hermes/state.db` (read-only): `messages` with `role='user'` include gateway notifications, so split them by content (`[Background process proc_… heartbeat #N` and `[CONTEXT COMPACTION`) from the human asks before counting. Group heartbeats by process id: wake-ups per hour of one `follow`, assistant text replies they caused, compactions, and the session's `cache_read_tokens`. Also list the human asks after a merge: a run of small chores (update local, push, clean worktrees, delete branches) is a bundle the chat could have offered in one question. The same human message can appear twice in `messages` (same text, same minute): dedupe on (timestamp to the minute, content) before counting asks or replies.
6. Map each cost to the rule that causes it before proposing a fix: a skill line (`heartbeat=180` in the watch command), an engine line (`findingsToItems` severity filter, `testerRerun`), or the main chat's own goal text (a wrong expected value in a real-test case). Skill fixes go first (cheap, same day); engine fixes go into one Ardhan run when they share files.

### Report shape

Report shape the user wants: verdict in one line, the evidence as short bullets with the numbers, a numbered fix list ordered by value (small ones first, the one large one named as large), what you advise against, sources for anything taken from outside, and one closing question. When they ask a follow-up ("is the plan including the earlier discussion?"), give ONE merged numbered plan instead of a second list.

Before proposing a workflow fix, grep the Ardhan skills for a standing user rule it would break (for example "drop the follow heartbeat" against the rule that the main chat must monitor runs itself, not wait for a notify-only exit). Propose the variant that keeps the rule (a longer heartbeat plus relaying only stage changes), so the plan does not change between the proposal and the edit.

When narrowing an engine re-run or skip rule (which tester cases, which reviewers run again), write the goal with a fallback to today's behaviour for the cases the narrow link cannot cover (a file-level finding that is tied to no AC), and name every test that pins the old rule.

## 2. Benchmark (before and after)

A one-off example run only repeats what the records already say. Run a fixed set twice: now, and again after the improvements, from the same base commit.

1. Pick a repo that is the user's own (no client data, no team MR rules) and check it cannot do harm (test mode only, no live keys).
2. Pre-flight the repo (SKILL.md step 6): uncommitted work, check commands in a clean worktree, live services running from the checkout.
3. Choose about four tasks of different kinds (bug with a real external call, refactor that removes duplication, UI feature, speed) and ground each in something you measured in the repo today (an error you reproduced, a grep count, a timed suite). Say which one is only your suggestion. Drop a candidate you could not confirm.
4. Write the plan to `~/.ardhan/specs/benchmark-<repo>.md`: fixed conditions (base commit, checks, stop at READY, nothing merged, lessons cleared before pass 2), the goal texts word for word, the measures and where each comes from, and an empty results section.
5. `ardhan plan` each goal, show every spec exactly, give "my take" first (wrong assumption in a goal, a shortcut a spec takes, a flaky test it would hide).
6. Run them ONE AT A TIME with `scripts/queue_runs.sh` (background, `notify=true`, a heartbeat): parallel runs on one machine distort each other's check times, and a speed task measures exactly that.
7. At the end, per run from the record: `ready.at - execStartedAt`, `history.length`, no-op rounds, new tokens (`input - cacheRead + output`), per-agent minutes and tokens, findings per round, check durations.
8. Hand-test every result yourself (real call, real dashboard on a DB copy, timed suite) and say what you did not check.
9. Fill the results table in the plan file, then report: results table, what the benchmark exposed, how it changes the plan order, current state (draft PRs, worktrees, tabs left open), one question about what to keep.

Four tasks is a small sample: say so, and treat only large differences as real.

## 3. Costs and damage the run records do not show

Check these after every benchmark, and after any batch of runs on a machine that also hosts something live:

- Needs-you chats. With `"orca": true` each READY (and again each ship-preview stage change) opens a Hermes chat that does the real test. Their tokens are not in the run record or `ardhan usage`. Sum them from `~/.hermes/logs/agent.log`: lines `API call #N: model=… in=… out=… cache=<read>/<in>` carry the session id in brackets; group by session inside the benchmark window, new = `in - cacheRead + out`. Match sessions to runs by start time against the brief files in `~/.ardhan/briefs/<RUN>-<stageAt>.txt`. A role agent's session shows the same token count as its `agents[].tokens`, which tells agents from chats. In one benchmark the chats cost as much as the runs.
- Stray processes. List every process whose cwd is in the run worktrees (`for d in /proc/[0-9]*; do readlink $d/cwd; done`, not `pgrep` on an interpreter name: the terminal guard refuses that) and every listener (`ss -ltnp`). An implementer told to "verify in the running app" may start its own server bound to all interfaces, plus a second worker, and leave them running. Stop them by PID.
- Live services. `systemctl --user list-units --type=service` for a unit running from the main checkout, then `systemctl --user show <unit> -p NRestarts -p ActiveEnterTimestamp` and `journalctl --user -u <unit> --since <start>`. A restart inside the window is an incident: line up the service's stop line with `agent.log` (a terminal tool result with `exit_code -15` in the same second names the session), report downtime and what else died (systemd kills the unit's whole process group on a stop timeout, including a browser the service opened), and say what you could not recover.
- Lessons the retro saved from the benchmark: read them; lessons that restate a finished task are noise and belong in the report.

Lead the final report with any incident, before the results table.
