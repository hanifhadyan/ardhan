# Real-test recipes

Use these after READY (or after building by hand) to run the changed app on its own port and its own throwaway
database. Never point at a shared dev or staging database.

Rules for every recipe:
- Use unique names per test run (database, scratch dir, ports). Another session or a stray process can reuse a fixed
  name or port; check each port is free before starting and give a re-test new names, never the last run's.
- Set up scratch repos in a turn the user started. In a turn started by a background notification the approval guard
  refuses a recursive delete and any push to `main`, a local bare repo included. When refused, do not look for another
  route: say what the setup does, that it stays in scratch, and ask for one `go`. Use `mktemp -d` for a fresh folder,
  so no delete is needed.
- When a re-test repeats an earlier one, give the subagent the earlier transcript path
  (`~/.hermes/cache/delegation/live/<id>/task-0.log`) so it reuses the exact setup instead of rediscovering it.
- A real-test subagent that dies mid-run (owner exited, browser port refused) often already saved its shots. Continue
  the SAME subagent (`delegate_task action=continue`) with: list what exists, capture only missing files, do not re-seed
  while its servers still run, clean up everything it started, then give the full report. A fresh subagent would
  re-seed and leave the first one's databases and worktrees behind.
- Pages with entry motion: wait about 2 s after each load or click before a screenshot or a measurement.
- Measure what the user will check (getComputedStyle / getBoundingClientRect) and put the values in the results table;
  a screenshot alone does not prove a spacing or colour fix.
- Stop app servers by pid or background session id, never by name or pattern (`pkill -f streamlit`, `killall node`).
  A pattern also matches the user's live services: a service that loses a child this way is stopped by systemd, which
  then kills everything in its process group (browser windows the service opened included) and restarts it. A
  pattern in a shell command whose own text contains it also kills that shell (exit -15), dropping every command
  after it.
- Before starting, list what is live for the project (`systemctl --user list-units --type=service | grep -i <name>`,
  `ss -ltnp`) and keep off its ports, database and lock files. Bind every test server to 127.0.0.1; a default bind
  listens on all interfaces.
- After the test, check nothing of yours is left: `ss -ltnp` for your ports, and no process whose working directory
  is the run worktree (`readlink /proc/<pid>/cwd`). A run's own agents can leave servers behind too (their commands
  are not children of the run), so do this check after every READY run, not only after your own test.
- Behaviour fix (a reviewer's bug, a lost write): run every real-test case on the old head too, in a detached
  scratch worktree, and save both results in one JSON medium. The old head must show the bug the reviewer described;
  without that control, a pass on the new head can mean the case never reaches the changed path.
- A tester's "0 not-run" does not mean every spec case ran: match the manifest's case list against every `## Real test`
  bullet in the spec. A case that is missing (one tester dropped the main SIGINT case) is run by the main chat and
  added as its own flow before `proof-report`.
- Fix to an outbound call (headers, auth, endpoint): first send the old and the new request side by side to the real
  service and report both status codes, then call the changed function from the worktree, then show the app rendering
  the live value with a fresh timestamp (proves it is not a cached or fallback value).
- Browser screenshots: set a desktop viewport first (CDP `Emulation.setDeviceMetricsOverride` 1400x900); close
  popovers (Escape) and scroll the proving line into view. Name stale-but-expected values on screen (stopped worker,
  old seeded value) in the report so they are not read as regressions.
- GitHub PRs: images go in through the PR web editor (drag-drop into the description); there is no REST upload. It is
  a forge write: ask first, and if not done, say in the report that the screenshot is not attached yet and give its
  absolute path.

## Client projects

Recipes for the user's client projects (database containers, seeded logins, builds, quirks) are machine- and
client-specific, so they live in the local `ardhan-projects` skill on each device, not in this repo. Load it when
a run touches one of those projects.

## agent-ardhan CLI commands (a new or changed `ardhan <verb>`)

No app to start: the command is the product. Run it from the run worktree (`node <worktree>/bin/ardhan.mjs <verb> <RUN>
--host hermes`), against the run's own id, but with `ARDHAN_HOME=<scratch>/home` holding a copy of
`runs/<RUN>.json`: several needs-you chats of one run can be alive at once (check
`ls -la --time-style=+%H:%M:%S ~/.ardhan/proof/<RUN>` twice a minute apart, and `pgrep -af "query-file .*<RUN>"`), and
a test in the shared folder overwrites their report while they overwrite yours. Never delete or rewrite another
chat's files in `~/.ardhan/proof/<RUN>`; copy its real inputs (screenshots, recordings) into your scratch instead.
The scratch home needs only `runs/` (or the run records used), `projects/` and `config.json` with `orca` and `notify`
removed. Never `cp -r ~/.ardhan` (a planner spec may say so): it copies every worktree. A repo whose recent merged
MRs have no reviewers (agent-ardhan) makes ship-preview print `Reviewer: none found`; that is the correct result, not
a failed `Reviewer: <login>` check.

1. Build real inputs, not fixtures: browser screenshots of a real site via CDP `Page.captureScreenshot` (or
   `chrome --headless=new --no-sandbox --window-size=1400,900 --screenshot=<file> <url>`), and a real HTTP response saved
   as JSON (`gh api ... --jq` keeps it free of tokens). Shoot public pages only and view each image before using it: a
   logged-out headless browser renders a private repo's page as GitHub's 404, and two such shots are byte-identical.
   A synthetic input (a `ffmpeg -f lavfi -i testsrc` webm as a "recording") is fine for a pipeline test; call it
   generated in the report.
   For `proof-report`, `templates/proof-report-realtest.py` runs the whole rule list (success, media, every refusal,
   empty manifest, missing ffmpeg) and prints one PASS/FAIL line per rule; set RUN, WT and the input names first.
2. One call per spec rule: the success path, then each refusal the spec names (path outside the folder, a secret in an
   input, a missing binary via its env override such as `ARDHAN_FFMPEG=/nope`). Record the exit code, and check that a
   refusal wrote no output file and did not echo the secret. Test every filter both ways: the near-misses that must pass
   (refused-auth wording like `token: missing`, `password: invalid` in a 401 case) and real values that must be refused
   (`ghp_…`, `password=<value>`, `Bearer eyJ…`). A scanner tuned only on refusals blocks the edge cases real tests exist to show.
   Each repair that loosens a scanner for a near-miss tends to open a bypass: under a secret-named JSON key, try values
   with every scheme word in front (`Token …`, `Basic <base64>`, `token tk_…`, `Bearer …`), a single word and a number.
   Run this whenever a review MINOR says a value "now passes"; a confirmed leak is a spec miss to repair before ship,
   not a note.
   A wider approval word list (`isApproval`): also probe conditional answers on the run head and on the base side by
   side ("looks good but fix the test first", "ready when tests pass", "merge it after review", "boleh tapi nanti").
   Refusal lists catch "no"/"wait" but not a yes with a condition; each one that only the head accepts is a finding.
   After condition words (after, later, first, setelah, habis) join the refusal list, probe the other way too: the
   compound replies the user really sends ("ship it and merge after", "ok ship it, lanjut setelah itu"). Each one the
   head now refuses but main allowed is a friction finding (fail-safe, costs a re-ask) to report before the ship words.
3. Check generated media with real tools (`ffprobe -show_entries format=duration` for videos), and grep the output for
   an injected `<img onerror>` to confirm it is escaped.
4. When the command renders a page, open it in the browser (`file://`), check that media loaded (`naturalWidth`,
   `video.readyState`), click its controls, and screenshot it. Run `cdp('Page.bringToFront')` first and check
   `document.visibilityState` is `visible`: in a background tab lazy images and `preload=metadata` videos never load,
   so `naturalWidth` 0 and `readyState` 0 look like a broken report. This is the changed product, so it is not a crafted proof.
5. In the report, name what only unit tests cover (for example a planner writing a new spec section, or the forge
   rendering an upload).
6. `ardhan follow <RUN>` on a copied record that already sits at READY replays every step and prints the end line,
   then exits: no need to fake a stage change. Match the end line by its marker (`✅ READY`, `REVIEW READY`), never by
   the word READY alone: run titles often contain it and the `following ...` header line matches first. For "other
   lines unchanged" checks, copy a real review and resolve record (plus `reviews/<RUN>.json|md`) into the scratch home,
   run `follow` from the run worktree and from a detached worktree of the base, and compare the lines with the clock
   prefix stripped.
7. `ardhan proof-report <RUN>` without `--manifest` prints the folder on the `Proof folder: <path>` line, not the last
   line: parse that line (`tail -1` gave a sentence and a script made a junk folder named after it in `~`). The report
   scans attachments too: a JSON result file whose case names quote a probe value (`Basic <value>`, hyphenated prose
   after a scheme word) is refused, so name probes by description, never by their raw input. The same holds for raw
   tool dumps used as evidence (`ardhan status`, run JSON, env): one auth-scheme value refuses the whole manifest, so
   save only the proving lines, redacted, never the full dump.
8. Publish/ship changes need an origin whose URL names github.com or gitlab.com but pushes nowhere real: set origin to
   `git@github.com:acme/demo.git` and `GIT_SSH_COMMAND` to a wrapper that rewrites `'acme/demo.git'` in its last argument
   to a local bare repo and `exec sh -c`s it (`GIT_SSH_VARIANT=simple`). Put `gh`/`glab` stubs that log argv first on PATH,
   build the host with `makeHost` from the run head (scratch `ARDHAN_HOME`, so Orca and notify are off) and call
   `engine.publish`/`shipPreview`/`ship`/`cleanFinished` on a seeded record; `ship-preview`/`proof-report` via its CLI. The
   CLI `ship` is hook-guarded, so drive ship through the engine and say so. A driver that did all of this:
   scratch `rt29/driver.mjs` + `stub.mjs` (may be pruned).
   The installed `~/agent-ardhan` (main) runs the OLD ship flow. For a run that changes ship, ship it with the new code:
   after the scratch-home real test, run `node <wt>/bin/ardhan.mjs ship-preview <RUN>` once more against the real home
   (a preview id lives in the `ARDHAN_HOME` that made it, so a scratch preview cannot back the real ship), show it, and
   on the user's yes run `node <wt>/bin/ardhan.mjs ship <RUN> --head <sha> --preview <id> --host hermes`. This ships the
   PR in the new format and is the real test of the ship path. The same holds for a run that changes the final MR
   body (`src/forge.js`: Reviewer guide, proof section): build `ship-preview` and `ship` with the worktree's bin, and
   say in the ship question which copy built it and how main's copy would differ. Then read assignees/reviewers on the forge: fields only
   the new create path sets stay empty on a draft the old code opened.
9. A change with no screen and no API still gets a report: save each part's PASS/FAIL lines as JSON files under
   `<proof folder>/<unique subdir>/`, write a manifest with one case per line (JSON media), and render it with the run
   worktree's own `proof-report` into the real `~/.ardhan/proof/<RUN>` once the isolated tests pass (check first that
   no other chat writes there). Give the user `index.html` and `mr-section.md` paths; adding the section to a GitHub PR
   is a forge write, so offer it rather than doing it.
10. A change whose behaviour depends on what the planner writes (spec sections it must fill, source formats, auto-start
   when nothing is open, question/answer loops) needs the REAL planner once: unit tests use fake planners that always
   write the expected shape, and a real model can phrase things in a form the parser rejects. Recipe: a tiny scratch
   git repo (one module, one test, README, `package.json`), a scratch `ARDHAN_HOME` with only `config.json` (orca,
   notify, telegram removed), then `ARDHAN_HOME=<home> node <wt>/bin/ardhan.mjs run --repo <scratch repo> "<clear goal>"`
   and a second goal missing a key fact. Each plan is a few minutes; run it as a background terminal with notify.
   Read `spec.text` from `<home>/runs/<id>.json` and check every moved/kept line.
   To test engine stages (review, specialists, repair) with real agents instead, plan with `--skip-plan` (no planner
   tokens) in one scratch repo per case, from a detached worktree of the run head or the resolved merge. The
   Simplest: write the spec yourself (`## Acceptance criteria` with `- [ ] ACn:` lines, `## Scope`, and a `## Real test`
   section with `- ACn · <surface> · input: … · expected: …` bullets to exercise the tester), then
   `ARDHAN_HOME=<home> node <wt>/bin/ardhan.mjs run --host hermes --repo <repo> --spec-file <spec> "<title>"`: with no
   open question it auto-starts, so no approve is needed. Set the scratch home per command (`ARDHAN_HOME=<home> node …`),
   never `export` it: the terminal keeps exported vars, and a later real `resume` then answers "no run <RUN>". Create the scratch worktree with an ABSOLUTE path
   (`git -C ~/agent-ardhan worktree add --detach <abs>/wt <sha>`); a relative path lands inside ~/agent-ardhan.
   (a hand-written `--spec-file` keeps the planner out). When every tester case comes back not-run ("matches none"),
   capture the tester's manifest before the engine deletes the try folder: in the scratch `wt` only, write
   `{manifest, asked}` to a file just before the throw, rerun one case. Fake testers in unit tests always write the
   expected shape; a real one copies what the brief shows (it copied the case key `AC1#1` as its criterion).
   Otherwise: the
   approve hook looks the run up in the REAL `~/.ardhan`, so `approve` on a scratch-home run is always refused
   ("no run A-x"), whatever the user replied: in the same message that asks for the go, give the user the literal
   commands to run in their own terminal (`cd <scratch> && export ARDHAN_HOME=$PWD/home`, then `approve <id> --sha
   <16 hex>` and `start <id>` per run) with the time and token estimate, so one reply starts them. Pick goals that hit each gate (one backend-only `.js` change, one `.tsx` change); such runs
   take about a minute and under 0.1M new tokens each. Read the step lines from `follow` and the per-unit state
   (`specialists`, findings) from `<home>/runs/<id>.json`, and `ship-preview <id>` in the scratch home for what reaches
   the MR. A case that needs a model to fail in a set way (only one reviewer raises a MAJOR, a 200+ line repair) cannot
   be forced: mark it `not-run`, name the unit tests that cover it. Then answer twice
   (`run --answer <id> -- "<words>"`): a line that comes back after every answer is a loop the user can never clear,
   a blocking finding to send back with a resume note (with the real line as a test fixture). Stop any scratch run
   that actually starts.
   A case that needs the real Claude login or an installed Claude Code plugin belongs to the main chat: the tester works in a throwaway home without either, so it can only try a fake `claude` and reports the case `not-run`. Write "the main chat runs this case" in the goal's real-test section, and at READY run it yourself with a scratch `ARDHAN_HOME` and the real `HOME`. A pass with the fake program does not count as that case, so read the manifest's `status` and `reason` before relaying a quick `✔ Real test`.
11. Hook behaviour through the CLI, no engine: pipe JSON to `node <wt>/bin/ardhan.mjs hook prompt|tool --host
   claude-code` with `ARDHAN_HOME=<scratch>`; prompt payload `{session_id, cwd, hook_event_name:'UserPromptSubmit',
   prompt}`, tool payload `{session_id, cwd, hook_event_name:'PreToolUse', tool_name:'Bash', tool_input:{command}}`.
   Empty stdout means allowed. Use a fresh session id per case (no message vs after a message) and include a mixed
   command (allowed verb `&&` a wrapped guarded verb) that must still block.

## agent-ardhan whole-codebase audit (`ardhan audit`)

The tester cannot run it (no Claude login or plugin in its home), so the main chat does, on a tiny repo with a known
answer. A real client repo costs far more and has no known answer to check the report against.

1. `S=$(mktemp -d ~/.hermes/cache/scratch/audit-real-XXXX)`: at most 5 small source files, a README that states the
   rules, passing tests, and one planted bug that breaks a README rule and that no test covers (for example a read
   function that ignores the user id). No comment or name may hint at the bug.
2. The origin is a local bare repo made with `git init -q --bare -b main $S/origin.git`. Without `-b main` its HEAD can
   name a missing `master`, and the audit blocks at the clone (`origin names no default branch`).
3. Save HEAD, `for-each-ref`, stashes and `worktree list` to a file before the run, to diff after it.
4. `ARDHAN_HOME=$S/home node <run worktree>/bin/ardhan.mjs audit --repo $S/tinyshop --host hermes`, then `status` and
   `follow` on the printed id with the same `ARDHAN_HOME`. Keep the real `HOME`: the login and the plugin live there.
   While it runs, check the clone has no remote and holds only committed files.
5. Pass: the report names the planted bug, the saved refs are unchanged, `git status --short` is empty, no clone is left
   under `$S/home/worktrees`, `ship-preview` is refused, and `status`/`follow` show the report path, counts per
   severity, verdict and next step with no MR wording.
6. A blocked start: read `$S/home/logs/<RUN>.log` before blaming the code; the cause can be the test setup.
   Token totals come from the run record.

## agent-ardhan Orca integration (`src/orca.js`, `src/tracker-orca.js`)

No screen of Ardhan's own changes: the live Orca app is the product. Drive the run worktree's code against it.

1. Read live state first: `orca-ide status --json`, `orca-ide repo list --json` (`externalWorktreeVisibility` per
   repo, to pick one `show` and one `hide` repo for the warning), `orca-ide worktree ps --json` (row of the run
   worktree: `parentWorktreeId`, `displayName`, `comment`, `workspaceStatus`, `linkedPR`, `linkedIssue`).
2. Scratch `.mjs`: import `orcaCards` / `orcaHiddenWarning` from `<run worktree>/src/orca.js` and `nodeRunner` from
   `src/proc.js`; wrap the runner to log each argv. Use an in-memory store (`get`/`update`/`emit`) over a
   `structuredClone` of the run record, never the record file: the live engine owns it.
3. The live engine has usually already linked the real run (`run.orca.parent`, `run.orca.mr` stored), so a hook on a
   plain copy makes 0 calls and proves only idempotence. Delete those fields in the copy to see the real link calls,
   then call the hook a second time to show 0 calls.
4. For tasks, tickets and close: `git -C ~/agent-ardhan worktree add --detach <scratch>/wt-run origin/main` (and
   `wt-t1`); a repo with visibility `show` makes Orca list them within seconds. Give a fake run a plane ticket URL,
   a blocked task, then flip it to merged (one card rewrite), create a real tab (`orca-ide terminal create ... --command
   'sleep 600'`), call `hook.close`, and count tabs before and after with `terminal list`.
5. "No needs-you chat" proof (installs where the main chat owns questions), with no agent run and no approve: in a
   scratch `.mjs`, set `ARDHAN_HOME=<scratch>/home` in the env of that one command (an `export` stays in the terminal
   session and later `ardhan` calls then report "no run"; `unset` it), build a real `Store` + `newRun` record whose
   worktree is a `git worktree add --detach` scratch of the repo, then `await hook(rec, prev)` through implement → ready
   → ship → blocked → paused → ready with ~1.5 s between. Pass: `terminal list` shows 1 terminal (the progress tab),
   `worktree show` gives `workspaceStatus: needs-you` and `isUnread: true`, `<scratch>/home` has no `briefs` folder, the
   `~/.ardhan/briefs` count is unchanged, and the worktree's `follow <id>` prints the main-chat READY line. The
   progress tab runs `follow` against the real home, so its preview shows an unrelated run: not a finding. Say in the
   report that the engine's own call into the hook stayed unit-only.
   A cheaper variant uses a `structuredClone` of the run's own record (point 6) with `worktree.path` set to the scratch
   worktree and the real run id: the progress tab then follows the real READY run and shows the new READY line live
   (read it with `orca-ide terminal read --terminal <h> --json`, `result.terminal.tail`). Count `hermes chat` in the
   logged argv, never the bare word `hermes`: a scratch path under `~/.hermes/cache` matches it in every call. For the
   contrast, run the same script against a detached base worktree with `ORCA_CLI_COMMAND` pointing at the stub below,
   so the base's needs-you chats are logged, not opened as real paid Hermes chats. A spec real-test case that needs a
   full agent run to READY plus the user's approve is `not-run` with that reason when this hook drive covers it.
   Older installs, brief text of the needs-you chat (`briefOf` is not exported): point `ORCA_CLI_COMMAND` at a scratch stub script that
   appends `$*` to a log and prints `{"ok":true,"result":{"terminal":{"handle":"t1"},"terminals":[]}}`, set
   `ARDHAN_HOME` to a scratch home, delete `orca` from a cloned record, set `stage`/`stageAt` per stage, and call
   `await hook(rec, 'review')`: the brief lands in `<home>/briefs/<RUN>-<stageAt>.txt` and no live tab opens. Use a
   distinct `stageAt` per stage so the files do not overwrite each other.
6. Feed the hook a clone of the real run record (id, repo, worktree path, stage changed; `orca`, `mr`, `ticket`
   deleted), not a hand-made one: `cardOf` needs `goal`/`spec`, and the hook swallows the throw, so a thin record just
   skips the card silently. For the `selector_not_found` path, an existing plain scratch dir as worktree path is
   deterministic (Orca never knows it); a fresh `git worktree add` is usually seen within milliseconds.
7. Failure path: `ORCA_CLI_COMMAND=/nope/orca` gives code 127; check exactly one note and an unchanged stage, and that
   a tracker read (`readTrello` from `src/tracker-orca.js`) returns the not-installed hint.
7. Real test inside Orca itself (terminal create, ports, tab create, snapshot/fill/click, screenshot, close): serve a
   scratch page with `cd <wt> && python3 -m http.server <port> --bind 127.0.0.1 --directory <scratch>` so `ports` ties it
   to the worktree by cwd without writing there. `orca screenshot` files land in `$TMPDIR/orca-browser-screenshots/`
   with `expiresAt` about 24 h later: copy them to a non-hidden folder at once. Other needs-you chats' apps show in
   `ports --worktree`; match your own port and pid only.
8. Clean up: `git worktree remove --force` both scratch worktrees, `worktree prune`, and confirm their rows are gone
   from `worktree ps`. Say which paths stayed unit-only (GitLab MR/issue links, the engine's own `removeWorktree`).

## agent-ardhan MR description changes (`src/forge.js` draft and final bodies)

A run that changes Ardhan itself runs on the installed code, so its own draft MR, chats and READY line show the OLD
behaviour. Never judge the new format from the run's own PR; render it with the run worktree's modules.

1. Draft body: `node --input-type=module -e "const {mrBody}=await import('<wt>/src/forge.js'); const fs=await import('node:fs'); fs.writeFileSync('<scratch>/draft.md', mrBody(JSON.parse(fs.readFileSync('<home>/.ardhan/runs/<RUN>.json','utf8'))))"`.
   The final body is what `node <wt>/bin/ardhan.mjs ship-preview <RUN>` prints (after any re-check is READY).
2. Page: `python3 <skill>/scripts/md-page.py <scratch>/draft.md ~/.hermes/artifacts/<name>.html "<title>" "<what this is,
   and that the PR on the forge still shows the old body>" '<div class="issues">...</div>'`; open it in the browser and
   screenshot once to check it renders.
3. Compare it item by item with the mock-up or spec the user approved and list each gap in the red box above the body
   (text cut mid-sentence, implementation detail where a "why" belongs, items missing their files). A planner maps
   "one item per criterion" to whole criterion text; that is the usual gap. Offer one small fix commit on the same MR
   before ship, not after.
4. A `--continue` run's first publish freezes the earlier phase's section into the MR body with the INSTALLED code, so
   that section keeps old-format text (unfiltered review lines) even in the new code's ship-preview. Name it as a
   one-time leftover outside the run's `ardhan:begin <RUN>` markers, not a defect of the new code.
5. Check To-do lines with a script: measure only the title before ` · `, check backticks are paired and the title ends
   on a word, `)`, a backtick or `…`, and look for `: \`` only in the files suffix (a title may legitimately say
   "order: \`x\`"). Also flag an uncut title that ends with `:` (a criterion whose first sentence introduces a list).
6. A failing-forge stub for the reviewer-lookup error path must fail only the lookup calls (`gh api user` and the
   recent-reviewer query) and pass every other argv to the real `gh`: a stub that fails everything makes ship-preview
   stop at the description read before the lookup runs, which proves nothing.

## agent-ardhan agent supervision (`streamRun` stall/timeout in `src/cli-agents.js`, process tree in `src/proc.js`)

The product is how a real agent process tree is watched and killed, so test it with real processes, before and after.

1. `git -C ~/agent-ardhan worktree add --detach <scratch>/wt-base origin/<base branch>` (the spec's `Base:`, which may
   be another open PR's branch, not main) and `<scratch>/wt-suite <run head>`. Never run the suite or edit in the run
   worktree.
2. `templates/streamrun-realtest.mjs <run wt> <base wt> <suite wt>` imports `streamRun` from both trees and prints one
   PASS/FAIL line per case: a silent agent running the project's real suite with output discarded (new code: finishes;
   base code: killed as stalled, which proves the bug), a busy tool that never ends (total timeout ends it), a
   sleeping tool (stalled within two idle windows, code 124), short reaped busy workers (agent stays alive), and the
   null path of the tree reader. Each tool echoes `pid $!`; check `/proc/<pid>` is gone after the call, which proves
   the whole tree was killed.
3. Keep idle windows short (1-10 s) and print `uptime` before and after: load from other runs changes CPU shares.
4. A review MINOR that only makes "busy" more likely (CPU counted twice) delays a real stall by at most one window
   under the total timeout cap: report it as harmless and recommend shipping; one that makes "busy" less likely can
   kill a working agent and is worth a resume.
5. Clean up: remove both scratch worktrees, `worktree prune`, and list processes whose cwd is the run worktree or the
   scratch dir. The needs-you chat, its Orca shells and LSP servers live there too: they are not leftovers.

## agent-ardhan skill or docs text that names CLI commands (Orca steps, real-test steps)

A docs-only run has no app of its own, but the text is a procedure: follow it literally, once, against the live tool.

1. Run `<cli> <cmd> --help` for every command the text names and check each flag it uses exists.
2. Start a throwaway app outside the repo: a tiny `node:http` page in scratch, bound to 127.0.0.1 on a port checked
   free with `ss -ltn`, that prints `Local: http://localhost:<port>/` (Orca's `ports` only fills `advertisedUrl` from a
   printed URL). Launch it the way the text says (for Orca: `orca-ide terminal create --worktree path:<wt> --command
   "node <scratch>/app.mjs" --json`), so the run worktree stays clean.
3. Walk every step and record the real output fields next to what the text claims. Live Orca facts: `tab create --json`
   prints `result.browserPageId`; `terminal create` gives `result.terminal.handle` and the SHELL's `processId`, while the
   app's pid is `pid` in `orca ports` (top level, not `owner.pid`); `emulator list` returns attached `sessions`, not
   device names. A field the text names wrongly is a finding, even when every command exits 0.
4. Exercise the fallback the text promises (`/nope/<cli>` gives exit 127).
5. Clean up through the text's own stop step, then check: the port is gone (`ss -ltn`), the worktree's terminal count
   is back to the number before (the needs-you chat stays), `git status --short` is empty.
6. Screenshots of a throwaway page are not product proof: give their path in the report and do not upload them to the
   PR unless the user asks.

## agent-ardhan MR review logic (`src/review.js`, `src/forge.js`)

A change to the reviewer brief, result merging or rendering has no app to start. Test it on real saved reviews instead:

1. Pick one or two saved drafts of the same MR: `~/.ardhan/reviews/<RUN>.json` (`result`, `execution`, `mr`, `rendered`).
   Two rounds of one MR let you test what carries between rounds.
2. Scratch `.mjs` that does `await import('<run worktree>/src/review.js')` (the worktree path is `worktree.path` in the run
   JSON), then builds adversarial inputs from the real results: a wrong model verdict, a cross-check that re-raises an
   id an earlier round excluded, the same item worded slightly differently by both reviewers.
3. Run them through the same chain the engine uses (read the call site in `src/engine.js`, e.g.
   `reconcilePrior(mergeCross(...))` plus any carry helper), then `renderReview`, and the next round's
   `mrReviewPrompt({ previous: result, ... })`.
4. Print one `PASS`/`FAIL` line per rule (ids dropped or kept, verdict, counts, rendered sections, prompt carries the data)
   and the rendered summary. Rerun the same script after every repair round; keep it in scratch, not in the repo.
   Note its absolute path in the report: scratch entries get pruned and `$TMPDIR` can differ between shells. If the
   script is gone when the head moves, rebuild it and rerun before saying the new head is real-tested; never carry the
   old head's PASS lines over.
5. Posting shape without touching the forge: call `postReview` end to end with a capturing runner. Wrap
   `nodeRunner()`: pass `glab`/`gh` calls with no `-X` (GETs) to the real runner, and for every other call record
   `argv` plus `JSON.parse(opts.stdin)` and return `{ code: 0, stdout: JSON.stringify({ id: <fake> }), stderr: '' }`.
   Feed it `renderReview(saved.result, ...)` from the run worktree and the saved `mr` (its shas). Assert from the captured
   calls: which endpoints (`notes` vs `discussions`), one call per finding, `position` present with the saved shas,
   a not-in-diff line moved to a changed line with the note in the body, the marker as the last line, and zero writes
   for a no-findings draft. Never let a write through: a teammate's MR is not a test bed.
