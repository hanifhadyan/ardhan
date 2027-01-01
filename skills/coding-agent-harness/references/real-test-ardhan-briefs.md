# Real test at READY for changes to Ardhan's own engine (briefs, agent start, test runner, store)

An Ardhan run of its own engine runs the CHECKOUT's code, so its own agents got the old briefs: the run proves nothing about new brief text, flags or review routing. Prove it on real processes, without touching the run worktree (base code via `git -C <run worktree> archive <baseCommit> src bin package.json skills | tar -x -C <scratch>/base`, symlink the worktree's `node_modules`). Write every script with write_file and run it as `node <script>`: the hook blocks terminal commands whose text holds `ardhan` plus approve/ship.

## The test runner, the run store or other concurrency code (`npm test` script, `src/store.js` locks)

No app and no screenshots: the proof is counts and timings from real runs.

1. Print `uptime` and `nproc` first. Other runs and agents load the machine, so absolute times can be 3x what Ardhan's own check step shows; report the old/new ratio, not the seconds.
2. Run the new `npm test` 3 times in a row and print each `ℹ tests/pass/fail` line: one green run does not rule out a race between files that now run in parallel.
3. Time the old mode once on the same head (the old script from `git diff origin/main...HEAD -- package.json`, e.g. `node --test-isolation=none --test "test/*.test.mjs"`) and give the ratio.
4. A review note "the new test may pass without the fix": settle it with a mutation in a scratch copy (`git archive HEAD | tar -x -C <scratch>`, symlink `node_modules`), replace only the fix (e.g. the `this.lock(id)` call with a no-op), run that one test file 5 times, expect it to fail every time; then restore the file from `git show HEAD:<path>` and expect 5 passes. Report it as confirming or refuting the note.
5. Name the review notes that stay open (e.g. a stale-lock takeover race) with the condition under which they bite.
6. Start long background jobs from the worktree or a stable dir, not from the scratch copy you delete afterwards: the shell's deleted cwd then breaks later file searches and commands in the session.

## The retro or the tester's own output (repo lessons, app map)

- Retro: a scratch `.mjs` sets `ARDHAN_HOME` to a throwaway dir (config `{"host":"hermes"}` only, no notify/orca), imports `makeHost` from `<root>/src/host.js`, saves a run with `newRun` whose `history` round 1 has `items` + `texts` (a review finding) and round 2 `results: [], items: []` (so `factsOf` emits a "fixed" fact), then `await engine.retro(id)` with the real `cheap` agent (Haiku). Run it on the worktree and on a `git archive origin/main` copy: the base run is the negative control.
- Tester behaviour: a tiny no-dependency node app in the scratch dir (seed script, sign-in form, one page, `node --test`), a bare `origin.git` beside it, and two real runs with `ardhan run --spec-file` in the throwaway home (roles overridden to sonnet). Set a local `git config user.name/user.email` in the scratch repo first: without it the implementer blocks at its first commit. To prove what a brief contained, add a real-test case asking the tester to quote that block in `actual`.
- A shell `export ARDHAN_HOME=...` stays in the terminal session: `unset` it afterwards, or later `ardhan status` calls read the deleted scratch home ("no run ...").
- `proof-report` accepts only images or `.json` as media: wrap a markdown or text artifact in a `.json` file.
- A `follow` attached right after `resume` can print the old BLOCKED state and exit: check `ardhan status` before trusting it.

## How role agents start (an agent CLI flag in `buildCommand`, a brief line in `src/briefs.js`)

1. Token/argv part: a scratch `.mjs` that imports `buildCommand` from a given src dir (absolute path), builds the hermes argv for `readOnly` true and false with a one-word prompt on haiku, spawns it, and reads `input_tokens` / `api_calls` from `files.usage`. Run it against the base src and the run worktree src, in two cwds (a tiny scratch repo and an archive copy of the real repo), and print a 4-row old/new table.
2. Behaviour part: one real run with real hermes agents in a throwaway `ARDHAN_HOME` (config `host: hermes`, `roles` overridden to sonnet/haiku to spare quota, cross-check pinned to claude so no ChatGPT quota), on a scratch repo whose `AGENTS.md` holds a checkable canary rule (a commit-message prefix, a marker text). Proof = the implementer's commit obeys the canary, the reviewer returns a structured result, the run reaches READY.
3. Compare the measured numbers with any number the spec Goal quotes: the MR Summary copies the Goal, so a spec measurement that does not reproduce ships as a false claim. Report the measured value and offer a description fix (shown text, the user's yes) as a separate ask before "ship it".

## What the briefs contain (inlined skills, rule blocks, a new section per role)

Three parts, cheapest first:

1. Role coverage: `templates/cli-flow-realtest.mjs` with `REVIEW_FAILS = 2`, `crossCheck: 'always'` in project.json and the edited file under a risky path (`auth/`). One run then calls planner (a plan without `--spec-file`), implementer, reviewer, cross-check, repairer, debugger and a second repair. Run it on the worktree and on the base, and list each saved prompt's size and fenced block names per role. A "Refactor ..." goal also exercises goal-based selection.
2. Byte identity: one probe calls every brief builder (planner, implementer round 1 and repair, debugger, full and follow-up `reviewPrompt`, `mrReviewPrompt` with and without `readOnly`) from both src dirs without the new argument and compares the strings. Prompts the e2e run cannot reach (MR review) get a direct check: block names, the full file text inside, and the block placed before the untrusted-data notice.
3. One live reviewer call with the new brief on the run worktree (real route, read-only, `REVIEW_SCHEMA`): structured result present, every AC judged, HEAD and `git status` unchanged. Report seconds and tokens.

### Which skills a brief picks (selection from scope paths, manifests, MR files, project override)

The strongest proof is a replay over the user's real history, not fixtures; it is read-only and costs no quota:

1. Scratch `.mjs` taking a src dir: for every `~/.ardhan/runs/*.json` with `spec.text`, no `kind` and an existing `repo`, call the new path helper (`scopePaths(spec.text)`) and `runSkills(role, { goal, paths, repo, config: <~/.ardhan/projects/<folder>.json>, risky: true })` for every role, plus once with `paths: []` (the manifest fallback on the real checkout). Also build one real brief (`implementerBrief`) to measure its size.
2. MR-review selection: for each `~/.ardhan/reviews/*.json`, take the repo from its run record and the changed files from `git -C <repo> diff --name-only <mr.baseSha> <mr.headSha>` (saved SHAs, no forge call); mark rows whose commits are not in the local clone.
3. Run it on the worktree src and on the `git archive` base; then assert in Python: planner has no stack skill, stack count and skill chars within the caps, core picks identical to base, and per repo the expected stack (Go backend → go, Vue app → vue, Python bot → python). Print one line per run (repo, path count, picks, fallback picks) so a wrong pick is visible at a glance.
4. Name gaps the replay shows even when they match the spec (e.g. a monorepo app whose scope names only `.ts` files gets no framework skill): that is the user's next-phase input, not a defect to repair.
5. For the placement check (skills before the untrusted-data notice), search the prompt for the notice's exact sentence, not a loose regex like `untrusted|data`: the doc comment and earlier text also contain those words and give a false fail.

### A gated brief line (a flag that adds text only for some runs or rounds)

1. Several runs in one template home: the fake reviewer's `REVIEW_FAILS` counts reviewer prompts across ALL runs, so only the first run gets a repair. Use `k % 2 === 1` (fail the odd call) to give every run one repair round, then assert per run on prompts numbered after that run started.
2. One run per gate case (each mode, path count, risky path); put the mode in `.ardhan/project.json` and commit + push it before the next `plan`.
3. Replay the gate over `~/.ardhan/runs`: `createdAt` is a number (use `new Date(...)`), team crossChecked sits on `r.tasks[]`, and count "extra" only for runs that reached review (`history[].review`): cancelled runs inflate it.

Before relaying a formatting finding about a text file (stray `***`, a broken bullet), print the lines with Python `repr`: terminal output compression can show markers the file does not hold, and a reviewer agent reading through the same tools reports them as defects.

## The proof report (flow video, step list, MR section) and the tester brief

No app is needed: call the module functions from the run worktree's `src` in one scratch `.mjs` (absolute `pathToFileURL` imports), save the results as JSON, then check the page in a real browser.

1. Brief text: `plannerBrief({ goal, repo, lessons })` and `testerPrompt({ goal, base, files: [], criteria: [], cases: [{ id, key, flow, text }], worktree, evidenceDir, proofDir })`. `testerPrompt` throws without `cases`. Assert on the instruction words (for example `recordVideo`, `"steps"`), and assert that a gated line is absent in the negative case (a lesson with `hits: 1`).
2. Media: make a real recording with ffmpeg (`-f lavfi -i testsrc=duration=3:size=320x240:rate=10 -c:v libvpx-vp9 <dir>/tester/r1-x/video/flow.webm`) in a NESTED evidence folder: a flat path cannot show the Windows backslash bug in `mediaFile`.
3. `proofReport({ manifest, dir, header, run: nodeRunner(), ffmpeg })`: `run` is required (import `nodeRunner` from `src/proc.js`; without it `makeVideos` throws `run is not a function`). Pass the full ffmpeg path when it is not on PATH. Check `index.html` (`<video>`, `data-at` buttons, `addTextTrack`/`VTTCue`, sha256 of each inline `<script>` body equal to `SCRIPT_SHA256`), `mr-section.md` timestamps, and the returned `notes` for dropped steps.
4. Interactive proof: open `file:///<dir>/index.html` in the browser tool, click a `[data-at="1.5"]` button, then read `video.currentTime`, which button has `aria-current`, and `video.textTracks` (mode `showing`, cue count). That is the evidence that the page works, beyond the string checks.
5. What the render-level call cannot show (the engine dropping a recording with a run-log note while carrying the tester's manifest) is covered by `test/tester.test.mjs`. Name those tests in the report instead of claiming a real test for it.

## What the board records while an agent works (activity, log, todo progress)

One real agent is enough; no full run needed (about a minute and under 100k tokens, mostly cached).

1. Before writing the parser, print the real stream once: `hermes chat --query-file - --oneshot --format stream-json --ignore-rules --provider anthropic -m <haiku> -t file,terminal,todo --yolo` with a prompt that writes and updates a todo list. Tool names and argument shapes there decide the code, not the names in the brief.
2. A scratch `.mjs` with a throwaway `ARDHAN_HOME` and a small git repo (two criteria in two files, local git identity) saves a run with one running implementer, then calls `cliAgentBackend({ host: 'hermes' })` with the real `implementerBrief` and `onLine` wired to `agentActivityWriter(store)`.
3. Sample `board(store).runs[0].now[0]` twice a second and print each change (`AC1=doing | writing src/a.js`), then the stored log and todos. Compare the item with the file at each step: this shows a worker that updates its list late, which fake lines never do.
4. Say which roles were not tried live (a tester follows a different brief).
5. Check old records too: call `board()` on the real home without starting the server, and compare the record files' mtimes before and after.

## The `ardhan ui` page itself (layout, run details, what it claims is live)

The fake DOM in `test/ui-page.test.mjs` sees no layout, no art and no real record. Prove the page on the real home, read-only:

1. Start the branch's own server on a spare port (`node <worktree>/bin/ardhan.mjs ui --port N`), open it in the browser tool and bring the tab to the front (`Page.bringToFront`). In a hidden tab the browser holds back image decoding, so the office stays blank although the page is fine.
2. Walk every run in `/api/board` and every tab of its details in one script: collect missing cards, empty tab bodies, a panel wider than its box, and `error` events. Then take one desktop and one phone screenshot and look at them.
3. Check each worker shown as working against its recorded `executor.pid`. A crashed engine leaves its steps and agents on `running` for good, so the record alone proves nothing; the engine's own rule is pid gone with no `endedAt`.
4. Read every number on the page for sense (a limit over 100%, an age of days). Trace an odd one to the stored file first: if the file holds it, report it as a data problem and do not hide it in the page.
5. Kill the server in a `finally`.

## Agent process plumbing (stall CPU sampling, agent env, a brief line every role gets)

Call the functions from the run worktree's `src` in one scratch `.mjs` and save JSON; no run needed.

1. `descendantCpu(process.pid)` twice around a busy child, then `cpuSince(a, b)`: start the child BEFORE the first sample and make it outlive the second (`const t=Date.now()+9000;while(Date.now()<t){}`, samples 3 s apart). On Windows each sample is a PowerShell `Win32_Process` query of about 0.7 s, and a child that exits before the second query is gone from it, so a short child reads as ~0 CPU and looks like a failed fix when the code is right. Expect the child's pid in both samples and roughly 100 ticks per busy second.
2. Agent env: set the variable in the parent (`process.env.GIT_PAGER = 'less'`), run `streamRun([process.execPath, '-e', '<print the vars as JSON>'])`, and parse the last stdout line.
3. A brief line or block gated on an argument (`reviewPrompt({ ..., handed })`): build it with and without the argument and assert the exact rendered line is present once and absent without it.
4. Engine-flow cases (continued runs, as-is verification) are fake-backend engine tests: run them by `--test-name-pattern` with a temp `ARDHAN_HOME` and report pass counts.

## The build loop's review brief or review routing (`reviewPrompt`, full vs follow-up review, when the cross-check repeats)

The run's own agents ran the checkout's old code, so its recorded later-round review is the "old" measurement on a real tree.

1. Pick a run with a repair round (the run under test usually has one). Its worktree HEAD is the repair, `HEAD~N` the commit round 1 reviewed, `history[0].texts` the open items, and the unmet ids in those texts give the met list.
2. A scratch `.mjs` imports `reviewPrompt`, `REVIEW_SCHEMA`, `buildCommand`, `parseResult` and the new decision function from the run worktree's `src` (absolute path), builds the new brief in the shape the engine passes, and makes ONE real reviewer call with the reviewer's real model and effort, read-only, cwd = the worktree. Print input, cacheRead, output, calls and seconds next to the same fields of the run's last `reviewer` agent record.
3. Check the answer, not only the cost: every open item judged with file and line, every criterion answered, the structured result present, and `git status` plus HEAD unchanged afterwards.
4. A brief fences the spec, so grepping the built brief for a sentence the spec also quotes always matches: assert on the instruction lines (the diff command, the earlier commit), not on such a sentence.
5. Print the probe's whole output (no `tail` shorter than its line count): the classification lines come first and are the proof that the mode was chosen for the right reason.
6. Report it as one sample, and name what stays unit-test-only (the engine choosing the mode inside a live run). After the merge, read the next run with a repair round for the new log line and say so.
