# Auditing what improves Ardhan run quality (skills, external catalogs)

Use when the user asks which skills, agents or outside workflow kits (for example a public skill catalog) would improve Ardhan's results, or whether skills reach the run agents at all.

## Order of work

1. **Measure where runs lose quality before reading any catalog.** A recommendation with no failure class behind it is a guess.
   - Run records: `~/.ardhan/runs/*.json`. Build runs have no `kind`; reviews and resolves do.
   - `round` gives the repair rounds per run. The keys of `counts` are the repair items; their prefix is the source: `ac:` unmet acceptance criterion, `cross:` cross-check finding, `review:` reviewer finding, `check:` failed check, `note:` user note.
   - Count items per prefix and runs touched per prefix, on finished build runs only (`stage` done or ready). Report "N of M runs".
   - Lessons: `~/.ardhan/lessons/<repo>-<hash>.json` (`_ardhan-self.json` is about Ardhan itself). Sort by `hits`; repeated lessons name the failure classes in the user's own repos.
2. **Check that skills can reach the role agents.** Three separate gates, each can fail silently because a hint never blocks a run:
   - *Folder:* the router (`src/skills.js` `defaultDirs`) scans `<repo>/.agents/skills`, `~/.dsh/skills`, `~/.agents/skills`. The agent loads skills from its host's own folder (Hermes: `~/.hermes/skills`, Claude Code: `~/.claude/skills`). Diff the name sets; a hinted name missing from the host folder cannot be loaded.
   - *Tool:* `src/cli-agents.js` `buildCommand` sets each program's toolsets. Read-only roles (planner, reviewer, debugger) may start without a skill tool, so their `Skills:` line is dead text.
   - *Matcher:* replay the router on real past runs instead of reasoning about it. A short Node script that imports `discover`, `runHints`, `loadState` from `src/skills.js`, loops over the run records and calls `runHints(role, text, …)` with the same text the engine passes (grep `skillsFor(` in `src/engine.js` for the role and text per brief), then counts hinted names per role. Say that it replays today's catalog on past specs.
   - The host a run used is in the run record (`host`) and `~/.ardhan/config.json`; do not assume Claude Code.
3. **Read the outside catalog cheaply.** `web_extract` may refuse github.com; use `gh repo view`, `gh api repos/<o>/<r>/contents/<dir> --jq 'length'` for counts, and a shallow clone into the scratch directory for reading.
   - Index every skill's name and description with one script (frontmatter only), then read in full only the orchestration and quality ones. Most of a large catalog is language, framework or industry packs.
   - List name clashes with the user's installed skills; same-name skills are often a different, shorter local version.
4. **Map each candidate to a measured failure class**, and to the layer that owns it: a brief line in `src/briefs.js`, an engine step, or an installed skill. A pattern that Ardhan already enforces in code (human gates, risk trigger, repair ladder, cross-model review) is "skip", not "bring".

## Token-usage audit ("review our token usage", "what can we optimize")

1. `node ~/agent-ardhan/bin/ardhan.mjs usage --host hermes` for totals by project, role and model and the repair share. "New" tokens = input minus cache reads plus output; cache reads are cheap, report them apart.
2. Then one Python pass over `~/.ardhan/runs/*.json` (each agent's `tokens`), in this order:
   - Separate build runs from MR reviews and resolves (id contains `-review-` / `-resolve-`).
   - Split the period where the code changed (check `git log` dates): early runs predate fixes and inflate the averages. Report per-run new tokens and role shares per period, and use the recent period as the baseline.
   - Repair-item sources per period: prefixes of `history[].items` (`ac`, `cross`, `review`, `check`, `note`). Count how many items of each source come back in a later round of the same run: a high repeat rate means a loop the repairs cannot fix; a near-zero rate means the findings are real and get fixed.
   - Cost of later reviewer calls, split by review mode before averaging (mode from the brief, see transcripts below; `grep -rhoE 'full review: [^"]{0,80}' ~/.ardhan/logs | sort | uniq -c` gives the fallback reasons). Averaging all later calls together mixes cheap follow-up reviews with full-review fallbacks and wrongly suggests follow-up mode saves nothing.
   - Cancelled runs whose agents are only planner/retro: the token cost of re-plans.
   - Rounds with only one source of items: shows whether that source alone forces extra rounds.
   - Per-agent base context, measured with the program the runs really use. First read `host` in the run records and `harness` in `~/.ardhan/config.json`: `defaultHarness` in `src/cli-agents.js` maps host `hermes` to `hermes chat --oneshot` for Claude AND Codex roles, so `claude -p` flags are irrelevant there (the case for every run measured up to 2026-11-27). Probe: in a scratch dir, pipe `say ok` into the role's exact `buildCommand` argv with `--usage-file u.json` and a Haiku model, then read `cache_write_tokens` + `cache_read_tokens` + `input_tokens`. Measured 2026-11-27: Hermes read-only roles (`-t file,terminal`) 6.1k, writers (`file,terminal,todo,skills`) 10.8k, so the base is small and not a saving lever. (`claude -p` under host claude-code was 56-58k because `--allowedTools` does not stop user MCP servers, plugins and skills from loading; trim there with `--strict-mcp-config` + `--tools` + a `--settings` plugin list, ~32k.) Reviewer new tokens are cache writes of what the agent reads (brief, diff, files), so the levers are what it reads, not the harness floor.
   - Yield of a costly stage before cutting or keeping it ("do we need the full review again?"): parse each reviewer session's last assistant message as JSON (`findings[]` with `severity`, `file`; `ready`), count CRITICAL/MAJOR per review mode, and for each blocking finding in a later full review check whether its file was in the repair (the run's `history[].texts` of the round before name the files the repair worked on). Zero findings outside the repair means the stage can be cut to the repair diff, with the final full check suite as the safety net; state that safety net in the proposal.
   - Agent transcripts on host hermes: `~/.hermes/state.db` (open read-only, `file:...?mode=ro`). Match a run agent to its session by `sessions.started_at` within 60 s after the agent's `startedAt` and the model name; the first `user` message is the brief, `tool` messages hold what it read (`tool_name`, `length(content)`), assistant `tool_calls` hold the commands. Split later reviews by whether the brief contains `FOLLOW-UP review`: on 2026-11-27 follow-up mode cost 31k against 60k for a first review, and later full reviews (repair over `bigDiffLines`) 102k.
3. Confirm each lever on the real path before proposing a run for it (the transcript or a probe with the exact argv the runs use); a plausible probe of the wrong program led to a proposed run that would have saved nothing. The user counts tokens, not dollars: a cheaper model reads the same tokens, so model swaps are not a token lever (only a quota-share one; say which). Map each finding to one lever: when a later round falls back to a full review, effort for a role in a given mode, a stage that removes a failure class (a real test for "could not run" AC items), or a workflow rule (fewer re-plans). Mark estimates as estimates and name the one cheap check that would confirm each (for example reading one follow-up reviewer transcript).
4. When a plan doc for upcoming harness work exists, add the recent-period numbers to it as the baseline to compare against after the change.

## Report shape the user accepted

- First line: the main finding. Then: what was read and what was not (say plainly when only descriptions were read), the evidence with numbers, what to bring in priority order with the failure class each one targets, and a skip list with one reason each.
- Recommend patterns over installs: third-party hooks run on every tool event and large catalogs bloat context.
- Label what was not measured (for example the false-positive share of cross-check findings) instead of implying it.
- Read-only analysis: change nothing, end with the one next action and offer to plan it.

## Pitfalls

- Do not trust the README's claim about which roles get skill hints; check the `skillsFor(` call sites and the replay. A truncated grep line can hide a call, so match with `grep -o` on the call itself before saying a role has none.
- Run logs under `~/.ardhan/logs` are short status logs with no tool calls, so they cannot prove whether an agent loaded a skill. Use the folder, tool and matcher checks instead.
- "Do the agents get rtk / caveman / ponytail?": answer from `src/style.js` (`STYLE_DEFAULTS`, `rtkRules`, `cavemanReply`, `ponytailRules`, `rtkCompress`) and the live agent's `activity` in the run record (`rtk grep ...`), not from the user's Claude plugin list; the brief carries them on any harness, so user-level copies are duplicates in agents. Check `rtk gain` for the measured saving before calling rtk worth keeping.
- When a finding turns out wrong after you reported it, say so first in the next reply with the corrected numbers, drop the proposal it backed, and fix the note in this file in place.
- When the user says to ignore a tool, leave it out of the comparison and the recommendations entirely.
