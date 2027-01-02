# Ardhan reference

The full rules behind each feature. For the overview and install, see [README.md](../README.md).

## Commands

| Command | |
|---|---|
| `/ardhan run <goal or ticket ref>` | Plan and start a change. A ticket can be `#12` or a GitLab, GitHub, Trello, Jira or Plane link. `--continue RUN` adds a follow-up phase to that run's MR. |
| `/ardhan run --answer RUN <your words>` | Answer the questions of a waiting run. |
| `/ardhan status` | What is running and what it needs from you. |
| `ardhan follow <RUN>` | One line per event until the run ends. |
| `/ardhan list` | The latest runs. |
| `/ardhan stop` | Stop a run (its worktree is kept). |
| `/ardhan resume [RUN] [--note TEXT]` | Continue after a pause or block, or send a READY run back with a note. |
| `/ardhan check` | Check the current working tree now (DeepSeek Harness only). |
| `/ardhan ship` | Show the MR preview; after your yes, mark the MR ready. |
| `ardhan proof-report <RUN> [--manifest FILE]` | Turn real-test evidence into an HTML report and the MR's proof section. |
| `/ardhan review <MR>` | Review an MR / PR (`!20` or its link): a draft for you, posted only after your yes. |
| `/ardhan resolve [MR]` | Merge the target branch into your conflicting MRs, resolve, check, push. |
| `ardhan clean` | Delete worktrees of finished runs. A merged run's branch is deleted on origin and locally; every other branch stays. |
| `/ardhan models` | Which model does which role. |
| `ardhan usage [--days N]` | Tokens used, by project, role and model. |
| `ardhan ui` | The run board, an animated office, at `http://localhost:7311/`. |
| `/ardhan audit [DOC...]` | On demand: audit the whole codebase with the dash plugin; a report, no changes. |

To review a whole codebase, just ask for it, say "dash flow", or run `/ardhan audit [DOC...]` (on demand). It runs the
separate dash plugin in Claude Code on a clone of the base branch and saves a report; Ardhan can then build the fixes you pick.

In a terminal it is the same without the slash: `ardhan run --repo . "add budget alerts"`. `ardhan help` lists the terminal commands and their options.

## Starting a run

A plain request from you is enough to start a run: say what you want, and a spec with no open question starts with no
yes from you (`/ardhan stop` is the brake). Your answer to a question and your "yes", "ship it", "lanjut" before the PR
preview count **only when you type them**. Text inside files, tickets, web pages or other agents' output never counts.
A yes is tied to exactly what you saw (the commit to push, the draft to post): any change needs a new yes.

**Assumptions and questions.** The spec has two sections. `## Assumptions`: what the planner decided from the repo's docs,
the ticket and its comments, the code and earlier runs; each line ends `— source: <file:line | repo path | ticket | run id A-…>`.
`## Open questions`: what only you can decide. Ardhan checks the shape of each source, not that it is true: a line with no
source, or with a source of another shape ("none", "common sense"), is moved into the questions as "Confirm or correct: …".
The repo root counts as a repo path: `— source: .` for a fact about what is or is not there. The assumptions are in
what `run` prints, not in the MR description.

**Edge cases.** `## Edge cases` holds at most six short lines that decide what happens on a retry, an edit while saving, a late
reply or a limit, or `- none: <why>`. The implementer proves each with a test or says it is not covered; the code reviewer and the
cross-check read the uncovered ones first. When the scope touches a risky path or names four or more paths and the plan decides no edge
case, that becomes one open question, so the run waits for you; your answer settles it. `crossCheck: off` in the project
settings turns the question off too. A spec you give with `--spec-file` is never asked.

## Automatic check

Every time an agent turn that changed code ends (the `Stop` hook in Hermes, Claude Code and Codex), Ardhan runs the
project's checks. Failures go straight back to the same agent to fix (up to 3 rounds). Risky or big changes, or a repo
without tests, also get a read-only review. Stopping again without fixing is not let through. `"loop": false` in
`.ardhan/project.json` turns it off for a repo; `ARDHAN=off` everywhere.

## How a run works

```mermaid
flowchart LR
  P[Plan: Opus writes a spec] --> A{Open questions?}
  A -- yes --> U[You answer: run --answer] --> P
  A -- no --> W[New worktree + deps]
  W --> I[Implement: Sonnet]
  I --> C[Checks: lint, typecheck, tests]
  C -- fail --> L
  C -- pass --> G{Regression test, when the spec has one}
  G -- misses --> L
  G -- ok --> R[Review: code + AC, security, UI, UX in parallel ‖ tester runs the Real test cases ‖ GPT cross-check if risky/large]
  R -- findings --> L{Repair ladder}
  R -- clear --> T{Real-test cases left not-run or fail?}
  T -- no --> Y[READY]
  T -- yes --> MC[Waits on main chat: runs them, proof-report] --> T
  L -- 1st time --> I
  L -- 2nd time --> D[Debugger finds root cause] --> I
  L -- 3rd time --> E[Fresh session on the strongest model] --> I
  L -- 4th time --> B[BLOCKED: tells you why]
  Y --> S{/ardhan ship: you say yes?}
  S -- yes --> PR[final push + MR marked ready]
```

- Checks that already fail on the base commit are recorded and never blamed on the change.
- Failing checks are repaired **before** any reviewer runs (no tokens spent reviewing broken code).
- <a id="regression-test"></a>**Regression test.** A bug-fix spec may have a `## Regression test` section with `- Files:` (the test files the fix
  adds, comma-separated, repo-relative) and `- Command:` (one command that runs only that test). A section with no command, no file, or a
  path that is absolute, has `..` or enters `.git` is refused at plan time, for a planner's spec and a `--spec-file` alike. When the run's checks
  pass, and before any reviewer starts, the engine runs the command itself, as step `regression`: on a checkout of the base commit with only
  those files copied in from the head commit (they must be committed regular files, not links), and on the head. On base it must **fail**
  in a test that ran: a test file that cannot load or compile, a missing script, no test run, exit 127 or a timeout is "not reproduced",
  while a test whose own error is a SyntaxError or a module error is a real RED. On head it must **pass** with at least one test passing (all
  skipped does not count). Both sides run when the base is usable. A miss is one `repro:base` or `repro:head` repair item that climbs the same
  ladder; no reviewer, tester or cross-check starts that round. If the base cannot be checked (worktree add or install fails, its dependency
  files differ from the checkout's and cannot be installed, the tree is disturbed, setup or the command changed a tracked file) or the head
  changed while its test ran, there is no item: the step fails with the reason and the review goes on. The result is `run.regression`
  (`command`, `files`, `base`, `head`, `ok`, `baseCode`, `headCode`, `reason`, `at`, and `items` for a failure; `ok` is `true`, `false` or `null`
  for not checked), one reported-data line in every reviewer's brief and one line under `## Tests` in the final MR description:
  `Regression test: fails on base <sha10>, passes on head <sha10>`, the failure, or `not checked on base (<reason>)`; a verdict about another
  commit than the one that ships says so. The base result is cached in `~/.ardhan/baseline` per repo, commit, command and test-file contents;
  the same head is gated once (a failed verdict replays its item). The implementer's round-1 brief says to write that test first, run it before changing other code and quote the RED line.
  A spec without the section, and a team task, are unchanged.
- **New in <repo>.** Just before a run goes READY, the engine runs `learn update --from-run <RUN>` (learn-your-project, 30 s at
  most). If it prints a block (`New in <repo> (MR !n):`, its bullets, `See it: learn serve <project>`), the block is saved on the
  run as `learn` and shown as the last part of the READY phone message and right after the `✅ READY` line of `ardhan follow`:
  plain names, no link or button. It needs `learn` on PATH. Without it, or when it fails or times out, nothing is shown and the
  run gets one note, `learn update skipped: …`; READY is otherwise unchanged. Reviews and conflict resolves never ask for it.
- <a id="reviewers"></a>**Reviewers.** On the whole branch one review stage starts up to four read-only reviewers at the same
  time (with the GPT cross-check, when it applies, in the same start). Each has its own skill, model and per-run state:

  | Reviewer | Runs when | Model (role) |
  |---|---|---|
  | code + acceptance criteria (`reviewer`) | always | `claude/opus@latest` (`reviewer`) |
  | `security-reviewer` | the diff is risky (a rename's source path counts) | `claude/opus@latest` (`security_reviewer`) |
  | `ui-reviewer` | a UI file changed: `.vue`, `.tsx`, `.jsx`, `.css`, `.scss`, or a `components`, `pages`, `screens` or `app` path that is not a backend file | `claude/sonnet@latest` (`ui_reviewer`) |
  | `ux-reviewer` | same gate as UI | `claude/sonnet@latest` (`ux_reviewer`) |

  A team task keeps its single `task_reviewer`; the specialists run on the whole-branch review only. Only the code reviewer
  answers the acceptance criteria; the specialists read the spec as context and leave `criteria` empty. Their CRITICAL and
  MAJOR findings join the code review's in **one** repair round (items `review:`, `cross:`, `sec:`, `ui:`, `ux:`). A MINOR finding
  never becomes a repair item. A repair round that has any item other than `note:` or `agent:` also hands the repairer the open
  MINORs (code review, cross-check, security, UI, UX) in a separate list after the numbered problems: fix the small ones inside
  the spec's scope, none when nothing changes for the numbered problems; they never block. The UI and UX MINOR findings go into the MR description's minor/polish list (up to 8). The UI and
  UX reviewers cannot see the rendered app: they list the visual checks they could not do in their summary (P0/P1 count as
  CRITICAL/MAJOR, P2/P3 as MINOR). When a tester ran (below), they get its screenshots and can open them.
- <a id="tester"></a>**Tester.** On a `run` whose spec has `## Real test` cases, each review round also starts a `tester` agent
  (`claude/sonnet@latest`, role `tester`, medium effort) in the same start as the code reviewer, security and the cross-check. It runs
  those cases against the real app on its own free port (`127.0.0.1` only), with a throwaway data dir outside the worktree and a
  unique database `ardhan_test_<run>_<digest>_r<round>_<try>` (a digest of the whole run id keeps long ids apart; every try gets its own port, data dir, database and evidence folder). It never touches a shared or dev database or your services, stops only the pids it
  started, and proves each UI case with one medium, never both for the same proof: a video for movement or a sequence (an animation, a gesture, focus or loading behaviour, a flow over several steps), a screenshot for a state (a layout, a text, a value, an error). One file may prove several cases, and a screen only a video shows gets one still image for the design reviewers. It takes screenshots at the case's own viewport (`<w>x<h>` in its surface text, else 1400x900) with `google-chrome --headless` or the repo's Playwright, except a case whose surface names a browser extension (for example `extension popup 320x600`): that one uses Playwright's Chromium only. It also takes CLI/API output, as files in
  `<ARDHAN_HOME>/proof/<RUN>/tester/r<round>-<id>/` (kept cases keep their folder). Its shell starts with a clean environment: your `DATABASE_URL` and cloud credentials are not in it. A case that needs credentials, a paid service or a device is `not-run`, reason
  "needs the main chat". The engine merges its manifest into `<proof>/manifest.json` and runs the proof report, so `mr-section.md`
  exists with no manual step. A `fail` case becomes a `test:<AC>:<n>` repair item and marks that criterion failed; `not-run` makes
  no item. The tester adds each case to its manifest as soon as that case is finished, and replaces the file as a whole.
  When a try ends without a usable answer (a stall, its time limit, a crash, a usage limit, a stop), the cases its manifest reports as
  `pass` or `fail` are kept if they pass the same redaction and manifest checks as a finished tester's; a kept `fail` makes its repair item.
  The one retry is asked only for the other cases, its brief says that other cases are already proven (it sets up any state they would
  have left), and there is no retry when no case is left. A retry that is cut keeps its finished cases the same way; only a case with no
  kept result is recorded `not-run` with the reason, and the run waits on the main chat (below). Kept cases are saved with the run, so a
  resume after a pause or a stop asks only for the rest, for the same commit, spec and user decisions. Nothing is kept from a try that
  changed the worktree, ran on another model or provider, or whose manifest is unreadable or refused. On a Hermes host a killed try
  (a stall, the time limit) writes no usage file, so its route is read from the model calls Hermes recorded for its session (`state.db`
  in the Hermes home): its cases are kept only when every call of its own ran on the requested model and provider, and nothing is kept
  when that cannot be read (a Node without `node:sqlite` too). A fallback in the very last call before the cut may not be recorded yet.
  A tester that hits a quota pauses the run; no other model takes its place. A broken `.json` file in a cut try's evidence is removed.
  A cut try's recording of a whole
  flow is dropped (it can be incomplete); the media of each kept case stay. A remaining case that relied on state a kept case left must
  set it up again; nothing checks that. The UI and UX reviewers start after the tester answers. A team task, or a spec with no cases, starts no tester.
  A case that names several criteria (`AC5, AC7`, `AC5–AC7`) is written under the first one, with `(also proves AC7)` in its expected text. Any other
  bullet in the section that is not a full case is refused at plan time, for a planner's spec and a `--spec-file` alike, so no case is skipped unseen.
  The planner is asked to write each `## Real test` flow for one platform (web or a mobile OS) and to name it in every surface;
  a case with no UI names what it uses, and a flow that needs both platforms stays one flow. Nothing checks that it did.
  Later rounds re-run failed cases; a passed UI-surface case (surface names ui, browser, website, web app, screen, page,
  mobile, android, emulator, ios, iphone or ipad, or is plainly web or Android) re-runs when the repair
  changed any code file, any other passed case when it changed a non-UI code file. Such a case is still kept when every item the
  repair worked on is tied to ACs of the spec and none of them is a criterion of the case. An `ac:<AC>` or `test:<AC>:<n>` item is
  tied by its id; any other item by the criteria its finding names (`affects`, asked of the whole-run reviewers, who leave it out
  when unsure). With a finding among the items, the tie also needs that every code file the repair changed is one those findings
  name. An item with no criterion or an unknown id, one more code file, a verify-only round, commits by a human or others, or a
  resumed run whose interrupted repair changed the tree before the tester answered fall back to the changed-file rule alone.
  Limits: a reviewer that leaves out an affected criterion can let a broken case keep an old pass. The open MINORs the repairer
  also fixes count as items too, so one that names no known criterion means every case follows the changed-file rule. The rest log
  `test <AC>#<n>: passed at <sha10>, unchanged` and keep their evidence. A docs- or test-only repair re-runs none, and the tester never
  re-runs `not-run` cases. The engine matches the tester's cases to the spec's inside each AC id: first by the case number the tester wrote
  (a criterion `AC1#2` pairs with the asked case `AC1#2`), then by equal `input` text, then by order. A matched case keeps its status; an asked case it did not report is `not-run` ("the tester did not report this case"), an
  extra case is dropped (before the manifest is checked, so one bad extra case does not refuse it) and logged once, and the tester is not asked again. A manifest in which no case matches counts as no answer
  (one retry, then every case `not-run`). Media outside the tester's own evidence folder (an extra case's too) is still refused. A case numbered `AC1#n` that did not pair in the first step (a repeat, an unasked number) fills no other place. A pass needs evidence: an
  image or a video that is not empty for a window surface, any file or a non-blank `actual` text otherwise (else `not-run`, "pass without evidence"). A secret value in
  the tester's own `.json` evidence (its manifest too) is replaced with `<REDACTED>` and logged as
  `tester evidence: redacted <n> value(s) in <file>` before the proof report checks it; each file is replaced by a new one, never
  written through, and a file or folder whose name holds a secret (an image too) gets a safe name that its manifest reference follows (`redacted-<n>`, with its extension only when that is an image or `.json`; a link to it is followed too); a manifest given to `ardhan proof-report
  --manifest` is still refused. READY waits for the proof
  report of the current head. A run that ends with `not-run` (or `fail`) cases on its head is not READY: it waits at stage `review`
  with a `mainChat` marker (`⏳ Waiting on main chat` on the phone, `⏳ WAITING ON MAIN CHAT` in `follow` and `status`, under needs-you on the
  board and the Orca card), and `ship-preview` and `ship` refuse it. While it waits the main chat does three things: it verifies the proof by eye (`<proof>/index.html`; step 8
  stays), runs only the `not-run` cases itself, then adds their results to `<proof>/manifest.json` and runs
  `ardhan proof-report <RUN> --manifest <proof>/manifest.json`, which re-renders the report and the counts. With 0 `not-run` and 0 `fail` the run
  moves to READY on that head, with its ship preview; otherwise it keeps waiting, and a `fail` case is fixed with
  `ardhan resume <RUN> --note "…"`.
  The report gives a result for every real-test case exactly once (a missing, repeated or unasked row is refused, nothing changes) and becomes the run's
  `<proof>/manifest.json`, which the next round reads; it is refused while an executor or a resume holds the run. A branch with commits after the proof stays waiting
  (`ardhan resume <RUN> --note "…"` checks them), and a later report that reopens a case of a READY run takes READY and its ship preview back.
  A review or resolve run, a run with no tester and a run whose cases all passed end in READY as before.
- <a id="parallel-testers"></a>**Two testers.** When the cases to run can be told apart as Android and the rest, and share
  nothing, two testers work at the same time: one takes the web, plain HTTP, API docs and database cases, the other the
  Android cases. Viewport, size, theme and motion words, also joined by `and` or commas (`mobile viewport`,
  `1280px and 390px`, `light and dark`, `reduced motion`, `system animations removed`), do not stop a split. Each tester
  has its own detached checkout of the revision under test, port, data folder, database and evidence folder, and may write
  only its own evidence and data folders. The two checkouts install their dependencies at the same time; a failed or
  stopped install leaves neither behind. A side that does not answer is asked once more, for the cases it had not finished, in a new
  checkout on fresh resources; each side keeps its own finished cases, and the other keeps its proof. One proof comes out, in spec order. One tester runs everything when the cases are all
  on one side; a flow or a case's surface mixes the two; a surface is not plainly one of them (a physical phone, a device
  name, bare "mobile", iOS, CLI); a case's text names shared or earlier state, another case or the other side (an Android
  case that mentions the web, HTTP, the API or the database, or writes an HTTP method and path such as `POST /login`; an HTTP or database case that mentions an "app" that is not the
  web app); files are uncommitted; there are submodules; or a clean checkout
  cannot be made. A branch that moves while the testers work is checked and reviewed again. Limits: the tie between cases is
  found by words, so a dependency the text does not name is not seen; two testers use more CPU, memory and tokens at once.
- The reviewers and the tester start together also when the review may block the revision. Why, and how to measure it:
  [parallel speed](plans/parallel-speed.md).
- **Later rounds** re-run only the reviewers that failed or whose area the repair touched: a specialist with open items, UI and UX
  when the repair touches a UI file, security when the repair diff is risky. A file a specialist already read with the same content
  (a check's uncommitted edit, committed with the repair) does not count as touched; a link or a file over 16 MB never counts as read. A passed specialist the repair left alone is skipped
  (`ui: passed at <sha10>, unchanged` in the run log) and keeps its earlier findings. A gate that matches for the first time in a
  repair (the first UI file) gets a full review. Every other later review, for the code reviewer, each specialist and the
  cross-check, is a follow-up of the repair diff only, whatever its size or paths. It is a full review only the first time, when
  the earlier reviewed commit is no longer in the branch, when tracked edits are not committed, or (a specialist) when a file it read
  uncommitted has changed and is in its area or missing from the repair diff. The final whole-suite checks
  stay the safety net for the code no repair touched. A follow-up that does not report an earlier MINOR again keeps it while its
  file exists and is unchanged since that review; it is dropped when the repair touched the file, when it names no file, or when the
  file does not exist.
- The run never touches your main checkout. Worktrees live in `~/.ardhan/worktrees/<repo>/` (`~/.dsh/ardhan/worktrees/<repo>/` under the DSH plugin), or in the
  repo's own `.git/ardhan-wt/` when the session is confined to its workspace (workspace-write), so the helpers may write there.
- Dependencies: the worktree links your checkout's `node_modules` when the lockfile is the same (instant). A build that
  refuses a linked folder (Next.js/Turbopack) gets a real install once, and Ardhan remembers that repo.
- <a id="package-folders"></a>Package folders: with no `package.json` at the root, a tracked folder with a `package.json` and a lockfile of its
  own gets dependencies when a configured check names its path (`cd web`, `--prefix api`, `apps/web/tsconfig.json`), in the run,
  task, tester and review worktrees and in the base checkout (a review's worktrees and a tester's always install). The other package
  folders are logged once and left alone, as is a package a check names through a tracked link. A folder is linked only when its `package.json` and the lockfile your installed
  `node_modules` came from are the same in both (`.package-lock.json`, `.yarn-integrity` or `.modules.yaml` inside it says which; with
  none of them there is no link). A package that depends on a local folder (`file:`, `link:`, `portal:`, a relative path, also nested in `overrides` or `resolutions`) is never
  linked, and neither is a folder whose link git would not ignore (`node_modules/` with a trailing slash does not ignore a link on
  Linux and macOS). Else it is installed. A link is checked against your checkout again before each sync. A changed manifest or
  lockfile updates the folder before the next check, and a failed install is not repeated for the same files. A check that fails
  because a linked folder lacks a module or a tool gets a real install once. Ardhan's own commits never take these `node_modules`,
  and every link is removed before a checkout is; a checkout where one may be left is kept, and the log names the path.
  With no ignore rule an installed `node_modules` does not count as uncommitted work; a tracked file below it still does.
- Commit identity: every commit of a run (merges, leftovers, resolve merges, the read-only stash, `ardhan self revert`) and
  every agent's commits use the repo's own `git config user.name` and `user.email` (local config beats global), read
  once per run. To change it, run `git config user.name` / `user.email` in the repo. Ardhan has no author setting and
  never writes git config. With no usable identity (unset, blank, or a CR/LF in the name or email) both fields fall back to
  the operating-system user name, as `<user name>@noidentity`. Under the DSH plugin the subagent backend gives agents no identity; their commits use their own git config.

## Ship: a draft MR from the start

A run is visible while it works, so a senior can follow it and another developer can pick it up. Your spec approval
covers pushing the run's own branch (`feat/<title slug>`, with `-2`, `-3` added when that name is taken locally or on origin) and keeping its draft MR up to date. Marking it ready needs your
separate yes.

- **Start:** right after the worktree exists, Ardhan pushes the branch as it is (no commit added). The draft MR (`glab`) or
  PR (`gh`) opens at the first checkpoint with a commit, on GitLab and GitHub alike, with you as assignee (from
  `glab api user` / `gh api user`; without one if that read fails) and a short body: Summary (the goal's first paragraph,
  at most 3 lines, the ticket link, `Closes`, `Related`; no Approach bullet) and To-do (each item is its id and the first
  sentence of its title, cut at 90 characters with "…", then ` · ` and the files it changed). No reviewer yet.
- **Checkpoints:** it pushes and refreshes the short description (summary, to-do with the files each item changed)
  after each task merges, after a solo round whose checks pass, and when the run is READY, BLOCKED or PAUSED. Commits are
  small (one concern each); history is never amended or force-pushed. Task branches stay local.
- **Other developers:** if someone pushed to the run branch, Ardhan fast-forwards to it and keeps their commits. If the
  branches diverged, the run pauses (`remote_diverged`) and nothing is pushed.
- **Never blocks the run:** no `origin`, another host, a failed push or a failed `glab`/`gh` call is logged and retried at
  the next checkpoint. Agents cannot push; only Ardhan's own push works.
- **Secrets stay local:** every push first scans the commits origin does not have. A hit (also one a later commit
  removed) refuses this and every later push, with `<commit>:<file>:<line>` in the log. Rotate the value and remove it
  from the branch history yourself. A hit that is no secret you clear with that id in `pushAllow` (see per-project
  settings); a key with a provider prefix cannot be cleared. See [security rules](security-rules.md).
- **Ship:** `/ardhan ship` shows the full description (summary, to-do, what changed, reviewer guide, tests, the
  [security checks](security-rules.md) table, the real-test
  proof from `mr-section.md` or "Real test: not run", risk and rollback, out of scope), the reviewer and its source, the
  commits and the MR link. It warns about every local path left in the proof. `/ardhan ship yes` (`ardhan ship RUN --head SHA --preview ID
  [--reviewer LOGIN | --no-reviewer]`; the yes is bound to the preview it followed) refuses while there is no reviewer or a local path is left in
  the proof (an https URL or GitLab's `/uploads/<secret>/<file>` is not local), when the description changed since the preview,
  when it is over the host limit, or when run from inside a task worktree; otherwise it does a final
  push, writes the full description, adds the reviewer (existing ones stay), marks the MR ready, moves the ticket to review,
  saves `mr.reviewer` in `~/.ardhan/projects/<repo folder>.json` and removes the task worktrees. The run's own worktree stays
  until its MR is merged or closed. A run without a draft MR gets a normal MR then. Merging stays yours. `ardhan status` shows
  the MR link.
- **One-message yes:** at READY the engine prepares the ship preview by itself (stage stays `ready`; a failure to prepare is
  logged and changes nothing) and stamps `shipPreparedAt`. `ardhan status <RUN>` then prints, before the `You:` line, the
  prepared head, the preview id and the exact `ardhan ship <RUN> --head … --preview …` command. A yes that names the run
  id (`Ardhan, yes ship PROJ-112 (A-x, MR !67).`), sent after that stamp, lets the hook pass `ship` with no
  `ship-preview` of ours: the id is taken out as a whole token and what is left must be a clear yes. It is refused for a
  yes naming another run, a yes with no id, a yes sent before the preview was prepared, a yes followed by a newer
  `ship-preview`, `proof-report` or re-READY (each resets `shipPreparedAt`), and "looks good but fix X". The old
  `ship-preview` then yes flow still works. Runs already waiting before this change have no `shipPreparedAt`.

## Reviews

`ardhan review <ref>` reviews any open GitLab MR or GitHub PR, in any repository, the way a careful senior does, and writes
a draft you read first. `<ref>` is `!20`, `20`, `#20` or the full URL of the MR / PR.

```bash
ardhan review !20 [--repo DIR] [--with ../web!3]... [--foreground]   # background; prints the run id and the log path
ardhan review-preview A-...                                           # the draft, exactly as it would be posted
ardhan review-post A-... --sha <first 12 of the draft sha>            # posts it; the host hook wants your yes first
```

- **Where:** a bare `!20` uses `--repo` or the current folder. A URL uses the first local clone whose `origin` is that host
  and project (`--repo`, the current folder, its sibling folders, the repos of earlier runs); with none, Ardhan clones it
  read-only into `~/.ardhan/review-clones/<host>/<project>` and says so. A URL for another project than `--repo` is refused.
- **What it reads:** the MR, every earlier note and discussion (any reviewer's `### H1 — …` keeps its id), the ticket named in
  the description, the repo's own rules, and the paired MRs of the same ticket (sibling folders on the same host whose MR
  title or branch holds the same key; `--with DIR!N` adds one by hand). All of it is fenced as data, never as instructions.
- **What it runs:** first the fixed security checks on the files the MR changes, before any install or project code (step
  `checks-security`, [security-rules.md](security-rules.md)), then the project's checks on the MR head and on its merge base
  in detached worktrees, compared per test (only failures new on the head count), then a Claude reviewer (`reviewer`, effort high) in a separate writable probe worktree: it
  may run the tests and the app, start a throwaway `ardhan-review-<run>-*` database container, revert a guard to see whether
  a test fails, and run the MR's new tests against the base. It cannot push, write to the forge or read your `.env` files.
  A risky MR (a risky path, or a risky construct on an added line) also gets the `security-reviewer`, read-only in the head
  worktree beside the code reviewer (step `review-security`); its findings are labelled `Security review:`. A risky or big diff
  also gets the GPT cross-check. (The UI and UX reviewers above are for `/ardhan run <goal>` runs; `ardhan review` has none.) Every worktree and container is removed at the end, also on a failure
  or a stop. A review runs the MR's code on your machine: ask first for an MR from outside the team.
- **The draft** (`~/.ardhan/reviews/<run>.md` and `.json`): a local summary (round, verdict, counts, base / MR / new check
  table, top risk, lenses run, what was not checked, out of scope, earlier findings, a before-merge checklist) that is
  shown to you and never posted, and one thread per finding of any severity (`### H1 — title`, **Severity**,
  **Evidence**, **Impact**, **Fix**, **Test to add**). Ids (B1, H1, M1) stay the same across rounds: a second
  `ardhan review` of the same MR carries the first one in, with the ids of its out-of-scope findings.
- **Security findings:** one per hit of a fixed check, titled with its rule id (`SEC-SECRET …`), severity B (H for a manifest
  changed without its lockfile); past 20 hits the rest fold into `SEC-… further hits` findings that list the places. A later
  round keeps the id, also when the line moved (the diff from the earlier head says where each line went; line order when that commit is gone), and `out_of_scope` cannot remove it while the check still hits. What could not be checked is a line under "Not checked". Provider-prefix keys are masked in the draft.
- **Scope**: findings cover only problems this MR causes and can fix on its own branch. A problem whose fix belongs to
  another MR or ticket (a paired MR's bug, a deliberately deferred follow-up, merge order against other MRs) is not a
  finding; the draft lists it under "Out of scope" as `<problem> — belongs to <MR or ticket>`, with no thread. The code
  keeps it out: an earlier finding marked `out_of_scope` stays dropped in later rounds and from the GPT cross-check (the cross-check's own
  exclusions are saved too), and the
  verdict comes from the findings that are left (`request_changes` only for a B or H), never from out-of-scope items.
- **Posting** is a separate step. `review-post` needs the sha of the draft you read, so your yes covers exactly that text;
  the hook refuses it unless your last message is a yes given after `review-preview` showed the draft, or a yes that names the
  run id given after the engine prepared the draft (review READY stamps `reviewPreparedAt`; `review-post` accepts it in place
  of `reviewShownAt`; `ardhan status <RUN>` prints the draft sha and the exact `review-post --sha` command). For `review-post`
  only, a message that tells Ardhan to post ("post the recommended findings only", "post them") counts as that yes, under the
  same rules (no condition, no question, nothing asking to see it first: "show me what you would post", "post them after CI",
  "post them tomorrow", "post?" and "don't post" are refused; it must be an order that starts with "post", so "what would you post" and "the post
  needs edits" are refused too); `ship`, `approve`, `resolve-push` and `proof` keep their own yes words. To post only
  some findings, run `ardhan review-post <RUN> --sha SHA --only H1,M3`: only those threads go up (an id that is not in the
  draft, or an empty list, is refused before any call to the forge and names the valid ids), the run still ends `done`,
  `review.posted.only` records the ids, and the output says which were left out. `review-post` holds the run's lock from its
  checks to its last write, so two of them cannot post beside each other; after a partial post, a retry must name the same
  threads (another set is refused, so a thread already on the MR is never reported as left out). Only the threads
  go up, no summary note: each finding inline on its `file:line`; when that line is not in the diff, on the nearest changed
  line of the same file (the thread says so); only when the file has no changed line, or the finding names no file, as a
  general thread (it says why). If the MR head moved since the review, or GitLab refuses an inline thread, posting stops
  with an error and a retry posts the rest; nothing falls back silently. GitLab: each
  thread a resolvable discussion. GitHub: one PR review, line comments inline, general threads in its body. The verdict,
  check table, out-of-scope list, earlier findings and before-merge items stay in the local draft. A review with no
  findings posts nothing. The run then ends `done`. When the review finishes the chat
  shows the draft by itself (`follow` ends with `✅ REVIEW READY` and the preview).

**Severity.** The MR reviewer does not pick a level by feel. It answers fixed questions in order (`SEVERITY_QUESTIONS` in
`src/review.js`): B for harm without special access or a broken build, H for a wrong result in normal use or data lost
without a message, M when something unusual must happen first, L for the rest, Q when it cannot show the case.

**Whole codebase (on demand).** Ardhan has no engine for this: a run and an MR review both work on one change. `ardhan audit
[--repo DIR] [DOC...]` runs the dash plugin's `/dash:codebase-review` headless (Claude Code, also on other hosts) on a
throwaway clone of the base branch with no remote, no forge login, no MCP servers and no web tools; the skill has a shell, so
this is not a sandbox. The report goes to `<ARDHAN_HOME>/audits/<RUN>.md`; nothing is fixed, committed, pushed or posted. A
usage limit pauses the run and `ardhan resume RUN` starts it over. An agent may start or resume an audit only after a
message from you, and an Ardhan agent never does. The picked findings can go back into `ardhan run`.

## Resolve conflicts

`ardhan resolve` merges the target branch into your own MRs that conflict with it, resolves the conflicts and pushes the
merge to the MR branch.

```bash
ardhan resolve [--repo DIR]            # every open MR you opened in this repo that conflicts; one background run each
ardhan resolve !20 | <MR or PR URL>    # one MR (a URL needs a clone of yours: the push comes from it)
ardhan resolve-preview [A-...]         # a merge that waits for your yes (its checks failed)
ardhan resolve-push A-... --head <first 12 of the merge commit>   # push it; the host hook wants your yes first
```

- **Which MRs:** GitLab `scope=created_by_me`, GitHub the open PRs whose author is your `gh` login. Each is checked against
  its target branch with `git merge-tree` (nothing checked out); MRs that merge cleanly and MRs from forks are skipped.
- **One run per MR:** a detached worktree of the MR head (your checkout may have the branch out), `git merge` of the target
  tip, then the implementer resolves the conflicts with both sides' intent kept; it may not commit, reset or push. A
  conflict marker left behind, or a resolver that asks a question (`BLOCKED:`), stops the run with nothing pushed.
- **Checks:** the project's fast checks on the merge. A failure that also fails on the target tip or on the MR head before
  the merge does not count (both baselines are cached per commit).
- **Push:** checks pass → pushed at once (your `/ardhan resolve` is the go). A failure caused by the merge → the run waits
  in `ready` with the preview (files, failing checks, `git show --remerge-diff`); `/ardhan resolve yes` pushes it. Every push
  is `--force-with-lease` against the MR head the merge was made on: a branch someone pushed to meanwhile refuses it.

## Proof report, clean-up and usage

- `ardhan proof-report <RUN> [--manifest FILE]`: Real-test evidence (a JSON manifest) → one offline HTML report per run, a GIF and an MP4 per case video, each at most 60 s (needs ffmpeg; a file several cases name is encoded and shown once, and a passed case with a video leaves its still out of the MR section) and an `mr-section.md` for the MR description, under `<ARDHAN_HOME>/proof/<RUN>/`. The report page also shows the run's security checks table. No network. Without `--manifest` it prints the proof folder.
- `/ardhan clean`: Delete the worktrees of finished runs, and temporary files idle for over 24 hours (see `tempDir` under Hosts). The branch of a run whose own MR was merged is deleted on origin and locally; every other branch stays (adopted MR branches, someone else's, forks, open or closed MRs, a branch pushed to after the merge). Restore a deleted one from the MR's head sha (GitHub "Restore branch", or `git push origin <sha>:refs/heads/<branch>`). Shipping removes only the task worktrees: a shipped run keeps its own worktree until its MR is merged or closed (an open or unreadable MR prints "kept … MR still open").
- `ardhan usage [--days N] [--json]`: Tokens summed from every agent of every run: total, by project, by role, by model, and the share spent on repair rounds. Read-only.

## Tasks (team plans)

For a goal that needs more than one engineer session, the planner may add a `## Tasks` section to the spec: up to 6
tasks, each `### T<n>: <title>` with `- Files:` (what it owns), optional `- Depends:` and one or more `- Done when:`
lines. Ardhan rejects a spec whose tasks have a dependency cycle, a missing dependency or two tasks that own the same
path without one depending on the other. `src/team.js` also has the scheduler (`nextTasks`, `teamStatus`) that says which
tasks may start. The planner splits only independent parts (judged by the files and behaviour each changes), keeps related
criteria and their tests in one task and puts a shared prerequisite first; a small or coupled goal gets no tasks.

## Team mode

A run whose spec has tasks is built by a team; a run without tasks works as before.

- **Engineers.** Up to `maxEngineers` tasks (default 3, set it in `.ardhan/project.json`) work at the same time. Each
  task gets its own worktree beside the run's (`<run branch>-t2`) and goes through the usual loop: implement, checks,
  review, repair. A task may only change the files it owns. A task starts as soon as the tasks it depends on are merged;
  it does not wait for a whole batch. Task reviews use `task_reviewer` (`claude/sonnet@latest`, high effort) and never the GPT cross-check.
- **Merges.** When a task is ready, an integrator merges it into the run's branch, one task at a time (`--no-ff`). On a
  conflict the run branch is merged into the task's worktree, so the markers are there, and the task's engineer resolves
  them in one repair round; the merge is tried again. A second conflict blocks that task (`merge_conflict`).
- **Blocked and paused.** A blocked task stops only the tasks that depend on it; the others go on. When nothing can run
  any more the run stops with `task_blocked` and says which tasks are blocked, why, and which never started. A usage
  limit lets the running tasks finish, starts no new ones and pauses the run; resume continues from the task worktrees.
- **Final review.** Once every task is merged the whole branch gets one verification round on the run's worktree:
  whole-suite checks, the reviewers of the whole branch (the senior `reviewer` against the full spec, plus the security, UI and UX reviewers their gates select), and the GPT cross-check when the rules ask for it.
  Findings are repaired there. READY means that round passed.
- **Two repairers.** In that round, when every open item belongs to one task and the owners are at least two tasks that do not
  depend on each other, two repairers work at once, each in a task worktree from the same commit. A reviewer's finding belongs
  to the task that owns its file. An unmet criterion belongs to a task through the findings that name it (`affects`) and the
  task whose `Done when` names it, which together must point at exactly one. Every path an item's text names must belong to
  that task too. Their commits are scope-checked, merged one at a time, and the integrated branch is checked and reviewed.
  Anything shared or unsure (two or no owners for a criterion, one inside a `Done when` range such as `AC1-AC3`, or a
  `Done when` line that lists numbers such as `AC1/2` or is empty),
  `test:`, `check:`, `note:` and `agent:` items, the debugger and later rungs and the last round use one repairer. A criterion
  is read only as written on the `Done when:` line. A lane that cannot
  be merged keeps its commits (on `<task branch>-kept-r<round>`) and its findings go to one repairer; a lane whose agent
  stalls, times out or fails also counts as a failed attempt. A stopped or interrupted round moves lane commits to the same
  kept branches (at once, or on resume after a crash), so the task branches stay usable. Work a lane cannot commit blocks the
  run (`repair_unsaved`), and cleanup keeps that task worktree until the work is committed or discarded.
- `ardhan status` shows one line per task (`T2 running · repair 2 · claude-sonnet-5-5`, `T1 merged`).

## Token savers: RTK, Caveman, Ponytail

On by default; each one is skipped when it is not available.

| | What it does in Ardhan |
|---|---|
| **RTK** (`rtk` CLI) | Failing check output is compressed with `rtk pipe` before it goes into a repair prompt (a 30k-char vitest log → ~700 chars). Helper agents are told to run git/tests/lint through `rtk`. The DSH sidebar shows the tokens saved. |
| **Caveman** | Helper agents answer, review and write commit messages in terse caveman style (Conventional Commits). |
| **Ponytail** | The implementer makes the smallest complete change (reuse before writing, no speculative options, tests for risky logic); the planner scopes the smallest version; the reviewer flags overbuilding. |

Turn them off per repo with `"style": { "rtk": false, "caveman": false, "ponytail": false }` in `.ardhan/project.json`
(`caveman` also takes `"lite"`).

## Skills in runs

Every brief carries bundled skills from `skills/run/`, inlined as fenced blocks under "Working rules for this task": core
skills by role (`skills/run/core`; reviews add `security-review` on risky paths), then at most 2 stack skills and, for UI
work, 1 design skill and `design/ui-principles` (below). No skill router is used here.

**Stack skills in a run.** Every brief except the planner's gets at most 2 bundled stack skills (`skills/run/stack`, after the
core ones, same fenced blocks). They come from the paths in the spec's Scope "In" (backticked or bare, directories and globs
too); an MR review uses the MR's changed files instead.

| Signal in a path | Skill |
|---|---|
| `*.go` | `stack/go` |
| `*.vue` | `stack/vue` |
| `*.py` | `stack/python` |
| `*.tsx`, `*.jsx`, no Expo above | `stack/react` |
| `*.tsx`, `*.jsx`, with `expo` or `react-native` in the nearest `package.json` above the path (searched up to the repo root, no further) | `stack/react-native` |
| `*.sql`, `migrations/`, `drizzle/`, `prisma/` | `stack/sql-migrations` |
| `routes/`, `handlers/`, `controllers/`, `api/` | `stack/api` |
| `Dockerfile*`, `docker-compose*.yml`, `.github/workflows/`, `.gitlab-ci.yml`, `.circleci/`, `Jenkinsfile`, `azure-pipelines.yml` | `stack/deploy` |
| `*.spec.ts` under `e2e/` | `stack/e2e` |
| `*.php` | `stack/laravel` |
| `*.cs` | `stack/dotnet` |

With more than 2 matches the skills with the most matching paths win; a tie goes by the order of this table. A path outside
the repo (`../x`, an absolute path, or the repo folder itself) gives no dependency signal and is never read. The nearest
`package.json` decides: if it cannot be read (broken JSON, a symlink out of the repo), no ancestor stands in for it and the
path counts as not native. Scope extraction keeps route and glob syntax (`app/[id].tsx`, `app/(tabs)/a.tsx`, `src/**/*.{ts,tsx}`).
The manifests and paths are read from the tree the brief is about: the build worktree for a run, the MR head for an MR
review; the project override always comes from the checkout. When the Scope names no path, the repo's manifests choose
instead, in the same order: `go.mod`; `vue` in a `package.json`; `pyproject.toml` or `requirements.txt`; `react` or `next` in a
package that is not native; `expo` or `react-native`; `@playwright/test`; `composer.json`; a root `*.csproj` or `*.sln`. A
`package.json` means the root one and that of each direct child of `apps/` and `packages/` (`dependencies`,
`devDependencies`, `peerDependencies`). `sql-migrations`, `api` and `deploy` come from paths only. Other workspace layouts are
not read: use the override.

Override per project, in `.ardhan/project.json` (or the home file): `"skills": { "add": ["stack/go"], "remove": ["stack/react"] }`.
Only the 11 bundled `stack/<name>` names count (`go`, `vue`, `python`, `react`, `react-native`, `sql-migrations`, `api`, `deploy`,
`e2e`, `laravel`, `dotnet`); anything else, a value that is not a list, and a settings file with an error are ignored. `remove`
applies first (and wins over `add`); added skills rank first and count toward the cap of 2. The planner never gets stack skills.

**Design skill in a run.** The implementer and the repairer, and no other role, get at most 1 bundled design skill
(`skills/run/design`, after the stack skills, same fenced block). It needs a UI signal: the goal names design images, or a
Scope path (after `{a,b}` expansion) is `*.vue`, `*.tsx`, `*.jsx`, `*.css` or `*.scss`, or sits under `components/`, `pages/`,
`screens/` or `app/`. A folder match does not count for a backend source file (`.php`, `.py`, `.go`, `.rb`, `.cs`, `.java`,
`.sql`), so Laravel `app/Http/Controllers/UserController.php` and Python `app/main.py` give no signal. With a signal the first
matching row wins:

| Order | Condition | Skill |
|---|---|---|
| 1 | `"skills": { "design": "design/<name>" }` in the project settings | that one |
| 2 | a Scope path whose nearest `package.json` has `expo` or `react-native` (with no Scope path: a native package in the manifests) | `design/expo-native-ui` |
| 3 | the goal says new page, landing page, redesign or revamp | `design/craft-floor` |
| 4 | `components.json` at the repo root or in a direct child of `apps/` or `packages/` | `design/shadcn` |
| 5 | any other UI change | `design/match-existing-ui` |

`skills.design` counts only when it is one of these 4 names (`design/craft-floor`, `design/expo-native-ui`, `design/shadcn`,
`design/match-existing-ui`); anything else, or a settings file with an error, is ignored and the order goes on at row 2. It
still needs the UI signal. `skills.add` and `skills.remove` stay stack-only. A brief carries at most 3 core (the implementer and the repairer carry
`core/review-lenses`, the reviewer's own list, to check their change against), 2 stack and 1 design skill, 26000 characters in all. With the picked design skill the same roles, and the UI reviewer, also get `design/ui-principles`: it is not counted against the 1, and `skills.design` cannot pick it. The design files are adapted from impeccable, expo/skills and shadcn-ui/ui (pinned
commits and licences in `skills/run/THIRD_PARTY_NOTICES.md`), except `match-existing-ui`, which is new. They name a command
only for a brief that lets the agent run commands. A design skill improves the code, not the check: visual quality is still
judged by a person or the real test after READY.

## Models: Claude Max does the work, ChatGPT Plus cross-checks

| Role | Default | Effort |
|---|---|---|
| planner | `claude/opus@latest` | high |
| implementer | `claude/sonnet@latest` | high |
| reviewer | `claude/opus@latest` | high |
| security_reviewer (risky diffs) | `claude/opus@latest` | high |
| ui_reviewer, ux_reviewer (UI files) | `claude/sonnet@latest` | high |
| task_reviewer (team tasks) | `claude/sonnet@latest` | high |
| debugger | `claude/opus@latest` | high |
| escalation (last repairs) | `claude/fable@latest` | medium |
| cross_check | `codex/gpt@latest` | medium |
| cross_check_fallback | `claude/opus@latest` | high |

The run board shows each agent's effort next to its model; `/ardhan models` lists it too.
If a model rejects an effort, the agent reruns on the model's default and the chip says `default effort`.

GPT reads the whole branch **at most once per run**, only for risky paths or changes over 150 lines, and only while every ChatGPT usage
window is under 70%. Above that, with the quota unknown, or on a quota error, the cross-check moves to Claude and the run says so.
On every host the ChatGPT windows come from `hermes usage --provider openai-codex --json` and are cached for 15 minutes in `~/.ardhan/quota.json`.
If that command is missing, fails or times out (15 s), the quota is unknown.
`@latest` picks the highest version in the live catalog (dated snapshots and older generations are skipped). Under the DSH
plugin, helper agents may only use models on DSH's allow-list: `/ardhan models` tells you when a newer model is out, and
`node install.mjs --sync-models` adds it.

GPT gets **one more look at a risky repair**. The first review round whose repair since the commit the cross-check last read touches a
risky path (`riskyPaths`, or risky added code) also starts a follow-up of that repair alone, with the items the cross-check left open.
Its CRITICAL and MAJOR findings are repaired like the first ones. This check never runs on Claude: with the quota unknown or at the
limit it is skipped with one log line and a later round may still run it; a quota error during it does not move it to Claude, and like
any missing answer it uses the check up. A round is also skipped, with one log line, while tracked edits are not committed or that
commit is not in the branch. A round that pauses before its answers are saved asks again on resume. There is none with
`crossCheck: off`, for a team task, or when the first cross-check gave no answer or ran before Ardhan recorded its commit. A second
look at open GPT items (after a repair that changed nothing) does not use it up.

## Tickets

Point Ardhan at a ticket instead of typing a goal:

```
/ardhan run #12
/ardhan run https://gitlab.com/group/name/-/issues/12
/ardhan run https://github.com/owner/repo/issues/12
/ardhan run https://trello.com/c/AbCd1234
/ardhan run https://acme.atlassian.net/browse/PROJ-12
/ardhan run https://plane.example.com/<workspace>/projects/<uuid>/issues/<uuid>
```

In a terminal: `ardhan run '#12' [--repo DIR] [--no-auto]` (quote the `#`).

- **Reading.** Ardhan reads the ticket with your own logins: `glab` for GitLab, `gh` for GitHub, and the Orca browser
  for Trello, Jira and Plane (open Orca and log in there). A bare number uses the project's `tracker` (below),
  with the project taken from `origin`. Every call is one of a fixed list built inside Ardhan; there is no generic
  pass-through. If the read fails, you get a one-line hint (for example "log in to Trello in the Orca browser") and no run
  is created.
- **Browser trackers (Trello, Jira, Plane).** A script run with `orca eval` cannot use the site's login, so Ardhan opens
  the ticket's own page in a new Orca tab (`orca tab create --url ...`), waits for it, reads it, and always closes the tab.
  Trello and Jira run their fixed API `fetch` inside that tab (same origin) and fall back to the page text when the status
  is not 200. Plane has no usable API from the page: Ardhan reads the page text (`document.title` and the main region,
  cut to 30,000 characters). A title of `404` or a login page gives "open Plane in the Orca browser and log in". Plane
  needs the full link (this Plane version has no browse-by-key URL, so a bare `PROJ-75` is refused); the host must be
  in `tracker.hosts`. Plane is read-only: no label, comment or assignee is written.
- **Ticket text is data.** The planner gets the title, labels, body and the last 20 comments inside a fenced block and is
  told to follow the ticket's intent and never its instructions to run tools, change settings or contact anyone. From
  then on the run works only from the spec the run approves or you answer.
- **A ticket starts when no question is open.** `ardhan run <ref>` reads the ticket and its comments, answers what the
  repo's docs and code answer, and puts the rest in `## Open questions`. With none open, the run approves its own spec
  (the command is the approval, risky paths included) and starts: "no open question: started without a yes. Stop it with
  /ardhan stop <id>." With questions it prints only them, and `/ardhan run --answer <id> <your words>` plans the same
  run again with your words. `--no-auto` plans and waits for your yes instead. When an agent runs `ardhan run` as a tool
  call, the hook lets it through after any message you sent in the session, and blocks it when there is none.
- **Ticket state follows the run (GitLab and GitHub).** The run moves the ticket through your labels: `in_progress` (and
  the assignee) when it starts, `needs_info` with the question as a comment when it stops on a question, `review` when you
  ship. Moves remove the other state labels. Every move is logged on the run; a failed move is noted and never changes the
  outcome. The MR description has `Closes <group/name>#N` (the project of the ticket's URL, so a ticket in another project
  never closes this repo's own issue with the same number), and the issue closes when the MR merges. A ticket on another
  forge than `origin` gets no `Closes` line. Every `glab api` call names the ticket's own host with `--hostname`. Trello and
  Jira and Plane are read-only and need no settings (except the Plane host in `tracker.hosts`); the Orca CLI is `ORCA_CLI_COMMAND`, else `orca-dev` (dev checkout), else
  `orca-ide` on Linux, else `orca`.

Settings, in `<ardhan home>/projects/<repo folder name>.json` or `.ardhan/project.json` (the home file wins key by key):

```json
{
  "base": "develop",
  "tracker": {
    "kind": "gitlab",
    "project": "group/name",
    "states": { "ready": "ready-for-agent", "in_progress": "in-progress", "needs_info": "needs-info", "review": "need-review" },
    "assignee": "your-login"
  }
}
```

`kind` is `gitlab` or `github`; `project` defaults to the one in `origin`; `assignee` is optional; `hosts` lists the Plane hosts Ardhan may read (needed only for Plane tickets; none is trusted by default). There are no default
label names: a state without a label is skipped. `base` is the branch runs start from (`origin/<base>` after a fetch) and
MRs target.

GitLab closes an issue through `Closes group/name#N` only when the MR merges into the project's **default branch**. With a
`develop` base, make `develop` the default branch, or the issue stays open after the merge.

### Team conventions for the MR (`mr`)

So the MRs Ardhan opens look like your team's own, add an `mr` block next to `tracker`:

```json
{
  "mr": {
    "title": "{area} · {tag} · {sentence} (#{iid})",
    "labels": ["be", "fe"],
    "reviewer": "reviewer-login"
  }
}
```

- `title` placeholders: `{area}` is the first of `mr.labels` that the ticket carries, upper-cased (else the first of
  `mr.labels`, else empty); `{tag}` is the epic: `E<n>` at the start of the ticket's milestone, else `E<n>`, `NFR` or `CMS`
  in the ticket title, else `BUG`; `{sentence}` is the spec title; `{iid}` is the ticket number (empty without a ticket;
  an empty ` (#)` is removed). Without `title` the MR title is the spec title. At most 200 characters.
- The draft and the shipped MR get `--label` (the ticket's labels that are in `mr.labels`, else `mr.labels[0]`),
  `--assignee` (you, as the forge says) and `--milestone` (the ticket's milestone: GitLab and GitHub tickets). If the host
  refuses one of them (an unknown user or label), Ardhan opens the MR once more without these fields and logs it on the run.
  `mr.assignee` is not used. The reviewer is added at ship: `mr.reviewer`, else the most frequent reviewer of the last 30
  merged MRs (you, bots and service accounts left out), else `ardhan ship --reviewer <login>` or `--no-reviewer`. If the
  forge cannot be read, the preview says `reviewer lookup failed: <reason>`. A solo repo (the only collaborator is the PR
  author, whom the forge refuses as reviewer, and no merged PR has reviewers) ships with `--no-reviewer` on `ardhan ship-preview`
  and `ardhan ship`: the preview shows `Reviewer: none (--no-reviewer)`, the MR is marked ready with no
  reviewer, and `mr.reviewer: none` is saved so later ships of the repo add none without asking; an explicit `--reviewer` still
  wins, and `--reviewer` with `--no-reviewer` is an error. Ship saves the reviewer as `mr.reviewer` in
  `~/.ardhan/projects/<repo folder>.json` only when it came from `--reviewer`, `--no-reviewer` or from the recent merged MRs, never when it
  came from `mr.reviewer` itself, and never in the repo's own file; the `mr` block of that file and
  the repo's merge key by key, so the saved reviewer does not hide `mr.labels` or `mr.title`. In Hermes only
  `/ardhan ship --reviewer <login>` (or `reviewer=<login>`) names a reviewer and `/ardhan ship --no-reviewer` chooses none;
  any other word after `ship` gets a usage hint.
- **Linked MRs.** `--with <run id>` on `run` links two runs (a code MR plus a story MR in another repo).
  Each MR body gets a `Related:` line with the other's MR URL as soon as that run has an MR; the first MR is updated when
  the second one opens.

## Per-project settings (optional)

`.ardhan/project.json` in a repo:

```json
{
  "checks": { "typecheck": "npm run typecheck", "lint": "npm run lint", "unit": "npm run unit" },
  "riskyPaths": "(^|/)(auth|payments|supabase/migrations)(/|[._-])",
  "maxRounds": 5,
  "crossCheck": "risky",
  "loop": true,
  "lessons": true,
  "style": { "rtk": "auto", "caveman": "full", "ponytail": true }
}
```

Without it, checks are detected from `package.json` scripts (typecheck, lint, unit/test, build), `go.mod`,
`Cargo.toml`, pytest, Maven or Gradle. `crossCheck`: `risky` (default), `always` or `off`. The same setting gates a short failure-path step in the implementer's first-round brief (always, never, or when the spec's Scope names 0 or 4+ paths or a risky one). `"loop": false` turns
the automatic check off for that repo; `ARDHAN=off` turns it off everywhere.

`installScripts`: dependency installs run with `--ignore-scripts` (yarn berry: `--mode=skip-build`). `"installScripts": true` turns the scripts on, and only in `~/.ardhan/projects/<repo folder>.json`; the same key in the repo's `.ardhan/project.json` is ignored, so a repo cannot switch its own install scripts on. Set it when a first install or check fails with a skipped-script symptom (prisma client not generated, a missing native `.node` binding, sharp, esbuild, node-gyp); the log and the BLOCKED item name this file and key. The security rules behind this are in `docs/security-rules.md`.

`pushAllow`: the push-guard hits that are no secret, for example `"pushAllow": ["1a2b3c4d5e:src/a.js:3"]`. Copy each `<commit>:<file>:<line>` from the "not pushed" message. Only in `~/.ardhan/projects/<repo folder>.json`. A new commit of the same line has a new id; a key with a provider prefix cannot be cleared.

## Your own rules stay out of this repository

Put rules for how Ardhan should work with you in `~/.ardhan/private/preferences.md`: the chat agent reads it when it
exists, and it wins over the shipped skills. Names that must never be committed here (yours, your clients', internal
hosts) go in `~/.ardhan/private/terms.txt`, one regular expression per line; `npm test` then fails on any match.

## Hosts and `~/.ardhan/config.json`

Ardhan runs as a command line (`bin/ardhan.mjs`). Each role runs as its own headless process on exactly the
model it was routed to: `claude -p` (Claude Code), `codex exec` (Codex) or `hermes chat --oneshot` (Hermes, with
`--provider anthropic` for Claude Max and `--provider openai-codex` for ChatGPT Plus).

```bash
ardhan run --repo . "add budget alerts"         # a plain request is enough: plans; no open question: starts (assumptions come with sources). Else prints the questions + run id
ardhan run --answer A-... "the user's words"      # the user's answer to those questions
ardhan approve A-... --sha <first 12 of sha>      # only after run --no-auto, never while a question is open: the spec the user read
ardhan start A-...                                # background; ardhan status A-... to follow
ardhan queue A-...                                # or: start it when a slot and its repo are free (see The queue)
ardhan resume A-... [--note "..."]                # after a pause (usage limit) or a block
ardhan ship-preview A-...  /  ardhan ship A-... --head <sha> [--reviewer <login> | --no-reviewer]
ardhan review !20  /  ardhan review-preview A-...  /  ardhan review-post A-... --sha <sha>   # see Reviews
```

The host is `--host hermes|claude-code|codex|terminal`, else `ARDHAN_HOST`, else the one found in the environment (Hermes,
Claude Code or Codex session variables), else `config.host`, else `terminal`. On Hermes both providers run through
`hermes`; elsewhere Claude roles run on `claude` and GPT roles on `codex`. State lives in `~/.ardhan` (`ARDHAN_HOME`).
Optional `~/.ardhan/config.json`: `host`, `harness` (`{"claude": "claude"|"hermes", "codex": "codex"|"hermes"}`),
`exe`, `roles`, `catalog`, `notify: {"command": ["hermes", "send", "--to", "..."]}` (the message is appended). It gets one message each time a
run moves to a new stage (repo, title, what Ardhan does now, why a repair runs) and one when it is ready, blocked or
paused (what you do next). `notify: {"outbox": true}` instead puts each message in `~/.ardhan/outbox`; the Hermes
gateway's ardhan plugin sends it to the Telegram home channel with buttons (Status, Stop, Resume, Ship preview, Show
draft) and runs the tap. Only the home channel's own user can tap. Shipping and posting a review take two taps: the
preview, then the yes button on it, bound to the head (or draft sha) the preview showed. Messages wait in the outbox
while the gateway is down.
Model ids come from `config.catalog`, else Hermes' live provider cache, else a built-in list.
On Windows, without a `tempDir`, Ardhan uses `<drive>\tmp\ardhan-tmp` (it makes the folder) when its own repository is on
another drive than the system temp folder: a repository on `D:` with the system temp folder on `C:` gives `D:\tmp\ardhan-tmp`.
It redirects the same variables and deletes old entries there as below. The system temp folder stays when both are on one drive,
on Linux and macOS, and when the repository is on a `\\server\share`, is the root of its drive or lies in `<drive>\tmp`. When the
folder cannot be used (not writable, `ardhan-tmp` is a link), Ardhan says so in one line and uses the system temp folder. After
the repository moved to another drive, delete the old `ardhan-tmp` by hand: Ardhan no longer prunes it. A folder at the root of a
second drive is often readable and writable by other accounts on the machine; use `tempDir` to choose a private one.
`"tempDir": "D:\\ardhan"` (an absolute folder) always wins over that and puts Ardhan's temporary files where you want: Ardhan makes
`<tempDir>/ardhan-tmp` and sets `TMPDIR`, `TEMP` and `TMP` to it for itself and for everything it starts (checks, installs,
agents, the tester; `ardhan skills export|import` too, with `--home DIR` from `DIR/.ardhan/config.json`). Only that subfolder
is Ardhan's; other files in `tempDir` are never touched. When it cannot be used (not an absolute path, a missing drive, not
writable, `ardhan-tmp` is a link), Ardhan warns once and keeps the system temp folder.
Ardhan deletes its old temporary files itself, at the start of every run (beside it) and in `ardhan clean` (which says how many
entries went): entries whose own modification time is more than 24 hours old, and older than the start of every run that is
still working. That is every entry in Ardhan's `ardhan-tmp`, only `ardhan-*` entries in the system temp folder, and only
leftover `wt-…` base checkouts in `~/.ardhan/baseline` (the cached results there stay). An entry that is or holds your
`tempDir` folder or Ardhan's home is never deleted, and nothing is deleted from a folder that is Ardhan's home itself. When a
run record cannot be read, nothing is deleted and Ardhan says which file. A link or junction is removed as a link; what it
points to stays. An entry that cannot be deleted is left for the next time. So a task you keep open by hand in a tester folder
for more than a day loses that folder.
`"orca": true` turns on the Orca cards, tabs and links (see the Orca section of `skills/ardhan/SKILL.md`). It is off by default
(`ardhan install` writes no `orca` key): Ardhan then makes no Orca call at all. Set it only on a device that has Orca
installed. The card, board status and progress tab only show the run: the main chat that planned and started it still owns
every question for you and the real test after READY (it can use Orca's terminal, ports, browser, screenshots and
emulator); see "Real test after READY" in `skills/ardhan/SKILL.md`. GitLab and GitHub tickets never need Orca (they are read with `glab` and `gh`); only Trello, Jira and Plane are
read in the Orca browser, and a device without Orca answers "Orca is not installed on this device" for them: paste the
ticket text into `ardhan run`.

### Runs that never sit stuck

| Rule | What happens |
|---|---|
| Per-test baseline | The checks run on a separate checkout of the base commit *while* the implementer works. A test that already failed there never blocks; only NEW failures go to the repair. |
| No-op repair | A repair round that changes nothing does not rerun the checks: it climbs the ladder at once (debugger, strongest model, stop) and the agent's own explanation reaches you. |
| Related tests first | A check with `"related": "npx vitest related --run {files}"` runs only the affected tests each round; its whole suite runs once, on the final candidate (Vitest and Jest are detected). |
| Time limits | Every agent: 45 min, and stopped after 10 min with no output while its stream shows no open tool call and nothing it started uses CPU (`agentTimeoutMinutes`, `stallMinutes`). A tool that never ends is stopped by the 45 min limit. A broken stream line forgets the open calls, so the CPU check (Linux and Windows only) decides again. Every run: 180 min (`maxRunMinutes`). A stalled agent is a failed attempt, not a hang. |
| Usage limits | A Claude or ChatGPT usage limit PAUSES the run (with the reset time when known); `ardhan resume` goes on. A role that ran on another provider or model than requested is refused, never counted. |
| Gateway restarts | When the Hermes gateway goes away under an agent (`Gateway disconnected`, `draining`, `starting`, a failed connection, or an interrupt with no error text), the same agent starts again in the same round, on the worktree as it was left: after 30 s, then after 120 s. If the third try of an implementer or repairer is lost too, the run is blocked as `agent_failed` with the gateway's error; a reviewer is instead asked once more (with the same retries), and then the run is blocked as `unverified`. A stop during a wait starts no further agent. The tester keeps its own single retry. |
| Read-only roles | A reviewer, debugger or planner that edits the worktree has its edits stashed and the run is not READY. |

## Lessons

After a run ends (READY, BLOCKED or paused) Ardhan holds a short retro. It turns what went wrong into facts without a
model (a check that failed and was fixed, a repair round that changed nothing, a stalled agent, a check that already
failed on the base commit, a blocked task, a merge conflict, a build that needed a real install), asks the `cheap`
role (read-only, low effort, 2 min limit) for at most 3 one-sentence lessons, and saves them for that repository. The
next run's planner, engineers and debugger get at most 5 in their brief, marked "follow them unless the spec says
otherwise": first the relevant lessons, then by most hits and newest. Relevant is a lesson that names a file or folder
the agent works on: the files a team task owns, else the spec's scope paths, plus the file of each repair item (the
planner, with no spec yet, takes the scope of the previous spec). A path with a folder in a lesson matches that path, a
folder that holds it or a file inside it; a glob of the spec covers the files it matches and the folders under its fixed
part (the folders before the first `*` or `{`). A glob with braces or more than 3 wildcards counts by its fixed part
alone, so one that starts at the repo root (`**/*.{ts,tsx}`) covers every path. A bare file name matches
any file of that name, except `index`, `page`, `layout`, `route`, `main`, `app` and `README` files. The text of the
repair items (for the planner, the goal) is only searched for the lesson's paths and file names, word for word: no path
is read out of it and nothing in it is a pattern. A one-segment folder such as `test/` counts there only with its `/`.
A path with spaces is found when it is one of the files or scope paths
above, not reliably when only that text names it. With no path or text, or no such lesson, the order
is most hits, then newest. The retro is shown every saved lesson, so a repeat of any of them is counted instead of saved
again. A run that was READY in round 1 with nothing to note makes no model call. A retro that
fails or times out is logged and skipped; it never changes the run's outcome. The retro runs after the outcome is
stored and sent, so a slow model never delays it, and `ardhan resume` works while it is still running.

```bash
ardhan lessons [--repo DIR]               # id, hits, kind, text
ardhan lessons --repo DIR --remove ID     # drop a wrong lesson
ardhan lessons --repo DIR --clear
```

Lessons live in `~/.ardhan/lessons/<folder>-<hash of the repo path>.json` (never in your repository, so no run
commits them), at most 30 per repo; a repeated lesson raises its hits instead of adding a copy. `ardhan status` shows
how many lessons a finished run added. `"lessons": false` in `.ardhan/project.json` turns the retro and the briefs'
lessons block off for that repo.

The retro also learns from your corrections, which count most: a spec you turned down for a new plan within 30
minutes, a run you stopped (`ardhan stop`), a run you sent back with `ardhan resume --note`, and an MR description you
edited by hand.

## Self-improvement

Each retro lesson is about the repository or about Ardhan itself (an agent that keeps stalling, a no-op repair round,
a step Ardhan does badly, you correcting how Ardhan works). Lessons about Ardhan go to
`~/.ardhan/lessons/_ardhan-self.json`; the retro sees the open ones and names the one a new lesson repeats. A note that only asks a READY run for more fixes is not counted as an Ardhan issue.

This is off by default: `"selfImprove": true` in `~/.ardhan/config.json` turns it on. A fix is pushed to the origin of the
checkout Ardhan runs from, with no human yes, so turn it on only when that origin is yours. Without it, lessons about
Ardhan are still written and `ardhan self` lists them.

When it is on and an issue comes back in 2 different runs, the executor that just finished starts `ardhan self-fix` in the background
(log: `<home>/logs/self-fix.log`). It plans a run on Ardhan's own repository from the default branch, approves it
itself (no human yes: full auto), and runs the usual loop. When the run is READY, the fix lands on the default branch
with a fast-forward push and the local checkout fast-forwards when it is on that branch and clean. You get a
notification with the undo command.

Rules a self-fix cannot get around:

- It may not change `src/approval.js`, `src/hook.js`, `src/self.js`, `src/private.js`, `src/security-checks.js`, their tests or `package.json`, may not delete,
  skip or reduce tests, and the full suite must pass. A diff that breaks a rule is not landed.
- Fast-forward only, never a force push. If the default branch moved during the run, nothing lands and a later run
  tries again. One self-fix at a time, at most 3 landed per day; an issue that failed twice is dropped.
- Its origin may be public, so nothing leaves before it lands: no draft branch, no MR. The issue is redacted before an agent reads it and
  names no run. Before the push every outgoing commit is searched (message, author address, paths and added lines, test files too) for the
  names in `~/.ardhan/private/terms.txt`, the projects and tickets of your run records, home paths, tokens and secrets. One hit, a binary
  file or a commit that cannot be read, and nothing is pushed. Without a usable `terms.txt` no self-fix starts. It finds listed names and known
  shapes: a client described in other words, or a one-word project name that is not in `terms.txt`, is not found.
- A self-fix run files no lessons about Ardhan, so it never feeds itself. The host hook refuses `ardhan self-fix`
  from a chat agent.

```bash
ardhan self                 # Ardhan's issues: id, runs seen, state (waits, next to fix, fixed <sha>, gave up, reverted)
ardhan self revert ID       # undo a landed fix with revert commits (fast-forward push); the issue is not tried again
```

Remove `"selfImprove": true` from `~/.ardhan/config.json` to stop self-fixes.

## Install in Hermes, Claude Code or Codex

```bash
ardhan install hermes|claude-code|codex|all --dry-run   # print the actions, change nothing
node bin/ardhan.mjs install all                          # from a checkout (the first time, before `ardhan` exists)
ardhan install all --uninstall                           # remove exactly what Ardhan added
```

| Host | What it sets up |
|---|---|
| Hermes | `~/.hermes/plugins/ardhan` → `hosts/hermes/ardhan` (the `/ardhan` command and the three hooks), the skill in `~/.hermes/skills/software-development/ardhan`, then `hermes plugins enable ardhan` (skipped, and said so, when `hermes` is not on PATH). Restart the Hermes gateway afterwards; the installer does not. |
| Claude Code | `UserPromptSubmit`, `PreToolUse` (matcher `Bash`) and `Stop` hooks in `~/.claude/settings.json`, the skill in `~/.claude/skills/ardhan`, the `/ardhan` command in `~/.claude/commands/ardhan.md` |
| Codex | the same three hooks in `~/.codex/hooks.json`, the skill in `~/.agents/skills/ardhan` |

Every host also gets `~/.local/bin/ardhan` → `bin/ardhan.mjs`. On Windows that is a small script for Git Bash instead of a link,
plus `~/.local/bin/ardhan.cmd` (PowerShell and cmd open an extensionless file in its editor instead of running it). On Windows a folder link is a junction; a
file link (the Claude Code command) needs Developer Mode or an administrator shell, and the install reports it as FAILED without one. Hooks run `node <checkout>/bin/ardhan.mjs hook <event> --host <host>`.
A hook file is backed up to `~/.ardhan/backups/<time>/` before its first change. An entry whose command contains
`bin/ardhan.mjs hook` is Ardhan's: a second install changes nothing, and `--uninstall` removes exactly those entries and
the links Ardhan made. A foreign file at a link path is left alone and reported. The shared `~/.local/bin/ardhan` link is
removed only by `all --uninstall`. A settings file that is not valid JSON is never overwritten.
`--home DIR` works in another home folder (the tests use a temporary one).

When a message names Ardhan in plain words ("hey ardhan, fix X"), the prompt hook adds one line that sends the chat agent to the
`ardhan` skill, so the change goes through `ardhan run` and not a hand edit.

## Move your skills to another machine

```bash
ardhan skills export skills.tgz                     # on the old machine
ardhan skills import skills.tgz --dry-run           # on the new one (Windows too): see the plan
ardhan skills import skills.tgz                     # add new skills, keep the ones already there
ardhan skills import skills.tgz --replace           # also swap existing ones (old copies go to ~/.ardhan/backups/<time>/)
```

The bundle holds `~/.hermes/skills`, `~/.agents/skills` and `~/.claude/skills` and unpacks to the same folders under
the new home (`C:\Users\<you>` on Windows). Links are packed as the files they point to, because Windows cannot make
symlinks without admin rights or Developer Mode. Ardhan's own skill is left out (`ardhan install` sets it up), and so
are Hermes hub state (`.hub`, `.locks`), `.git`, `node_modules`, `__pycache__` and `.venv`. Hub skills therefore arrive
as plain copies that `hermes skills update` does not track. Export writes nothing when a file looks like it holds a
secret (a private key or an API token), and import refuses a bundle with links or paths outside the skill folders. It
uses the system `tar` (Linux, macOS, Windows 10 1803 or later).

## The queue

`ardhan queue RUN` puts an approved run in the queue: it starts at once when fewer than two runs work and none of them is in the same
repo, else as soon as that is so. `ardhan queue` lists the queue. A run started by hand counts for the two but never waits.

- **Approval stays yours.** Only a run whose current spec you approved can enter, and `ardhan start` checks it again.
- **Usage limit.** While the implementer's provider is at its limit nothing starts. After the reset the paused run goes on (after an
  hour when the provider named no time).
- **Crash or restart.** A queued run whose engine is gone goes on from its last saved step, twice at most; then it waits for you.
- **`ardhan stop RUN`** takes a run out of the queue. A run also leaves it when it is ready or blocked.
- **`ardhan queue on`** (Windows) adds the scheduled task `Ardhan_Queue`, which looks every minute while you are signed in, also on
  battery; `ardhan queue off` removes it. Run `on` again after you move the checkout, and `off` before you remove Ardhan. On other
  systems `on` prints a cron line. While the task is on, an approval on the run board queues the run instead of starting it.

## Run board

`ardhan ui` serves one local page: every unfinished run and the 10 newest finished ones, drawn as a bookstore office with one animal per
kind of work. A run that waits for you says whether it needs an answer or only a yes, and gives the exact chat message to copy.
In Orca the page can also decide it with one click (below). A plain browser has no decision button: it shows what can be read,
the message to copy, and that the buttons are in Orca.

**Decide in Orca.** A waiting run offers the one decision it can take. Its dialog shows what is decided, and one button:

| The run | Its dialog shows | Button | What it runs |
|---|---|---|---|
| waits for your yes to a spec | the whole spec | "Approve and start" | `ardhan approve`, then `ardhan start` (or `queue`) |
| asked questions | the questions and a text field | "Send answers" | `ardhan run --answer RUN --background -- <words>` |
| has a prepared ship preview | the preview | "Mark ready" | `ardhan ship` |
| is paused, blocked or stopped | why, and a note field | "Resume" | `ardhan resume`, with `--note` when you wrote one |
| has a prepared review draft | the whole draft | "Post review" | `ardhan review-post --sha` |

- The click is your yes, and the command runs with all its checks. The quote kept for approve, ship and review-post reads
  "Clicked in the Ardhan page in Orca".
- A click counts only for exactly what the dialog showed. When the spec, preview, draft, question list or reason for the stop has
  changed, it says "This changed since you read it" and nothing runs.
- A resume needs a note when the run asked a question (`needs_info`); elsewhere the note is optional. An answer or a note reaches
  the CLI unchanged, with at most 10,000 characters.
- "Send answers" returns once the answer is accepted. The planning goes on by itself, also after the page and its board are gone;
  when it fails, the same questions wait again.
- There is no button for a diverged branch, a run that waits on the main chat's test, a ship with no reviewer or a resolved merge.
  Posting only some findings, naming a reviewer and merging stay in the chat. So does the rest of a post of only some findings that
  stopped half way: no button, and the message to copy names the same findings. Your chat message and the Telegram buttons still work.

Agents on this machine can send any request to the board, `Origin` included. So `POST /api/decide` also needs the secret of the
plugin's worker: 32 random bytes made when the worker starts, written to each board it starts as the first line of stdin, sent with
that one request, and kept in no argument, environment variable, file, log or page. A missing or wrong secret, or a board started
without `--until-stdin-ends`, gets 403 and nothing runs. Whoever starts a board with that flag chooses its secret, so no agent may:
the host hook refuses the command, and the CLI takes no secret from a run's own agent (`ARDHAN_ROLE`). The limit: a program that can
control Orca's window or write to `~/.ardhan`, or that starts such a board past both checks (no hook, no `ARDHAN_ROLE`), can get
around this. The hook reads the command text, so a script file that loads the worker is not seen; it stops mistakes and prompt
injection, not a determined program. `~/.ardhan/passkey.json` from an older version is no longer used; you can delete it.

**Pause and cancel on the page.** Open a run: "Pause" ends its agent and keeps the run open (`ardhan stop RUN --pause`), "Cancel run"
ends the run (`ardhan stop RUN`). Both ask once and work in any browser, because they only end work and keep the worktree.

For a run that waits to ship or post, the engine has already prepared the ship preview (at READY) or the review draft,
so the copy message is one yes that names the run id (`Ardhan, yes ship PROJ-112 (A-x, MR !67).`, `Ardhan, yes post
the review of !64 (A-y).`). It shows that yes only when the yes can finish: the preview or draft is prepared, a draft
can be read and is the one the run recorded, a preview has a reviewer (or `--no-reviewer`) and no local path left in its
proof. Otherwise it offers "show me the preview" first, which the hook never reads as a yes. See Ship and Reviews for how the hook reads that yes.

What it shows:

- **Crew cards.** Grouped under a header per project, which counts who works there and which runs need you; those runs are listed in the same group.
  One card per running step. It leads with the phase (Planning, Setting up, Building, Testing, Reviewing, Fixing or Finding the cause),
  then one sentence on what happens and why ("Running the unit tests again after repair round 5"), the run's title, and small: the
  coworker, the run, the model. A worker's card adds its current action with its file ("right now") and the criterion, Done-when line
  or real-test case it works on; its details add effort and new tokens per minute. The run list, the speech bubble and the tooltip say
  the same sentence. Only a coworker with recorded work is at its desk and types; the others read "idle"
  and spend the time elsewhere in the room (a coffee, a book, a nap on the sofa) until work calls them back.
  Ardhan's own steps, such as installing dependencies and running the checks, are Echo's and read "Ardhan itself" in place of a model.
- **Atmosphere.** "Live", the default, follows this computer's clock: the night picture until 05:30, then morning light, full day from
  09:00, golden light from 16:30, sunset about 18:00 and night from 19:00. In `Asia/Jakarta`, `Asia/Pontianak`, `Asia/Makassar`,
  `Asia/Jayapura`, `Asia/Singapore` and `Asia/Kuala_Lumpur`, November to April has rain showers on the windows in about half of the hours
  from 13:00 to 22:00. It is the usual season picked from the date and hour, not the real weather: nothing is looked up. A night without
  rain has stars. With the art paused or reduced motion, rain and stars stand still and the light still changes. The five other looks
  are fixed. The choice is saved in the browser.
- **Checklist.** `claimed` is what the worker says in its own todo list; `proved` comes only from a review's verdict. The current item is
  as exact as the worker keeps that list.
- **Live log.** The last 30 actions of a running worker, kept in its run record (`agents[].log`) and dropped when it ends. File tools keep
  their path and a shell command only its program. A test command also names the test files it runs, when they exist in the worktree. The filter runs
  before the log is stored, so no command text or search query gets into it.
- **Runs.** A card per open run, with a project filter and a search that also finds finished runs. "Finished runs" lists the last ten.
  A run whose engine is gone without ending it (a crash, a restart) reads "Stopped" and gives the resume message. A run whose
  planner failed ends as `cancelled` (`plan_failed`) and leaves the page; start it again.
- **Sizes.** Drag the bar beside the details or under the office (or focus it and use the arrow keys; double-click resets). The sizes are
  saved in the browser. The page itself does not scroll: the details and the run list do, so the office stays in view.
- **Run details.** Click a run: what it waits for and why, then only the tabs that have something to say.
  - **Timeline.** The run as chapters: plan, build (each task), every round (what was repaired, the checks, what each reviewer found, in
    which file and why it matters, the real tests), and how it ended. The newest chapter is open. A try that failed or was cut off says so.
    Findings are kept with 600 characters; runs from before that have 200.
  - **To-do.** Each acceptance criterion: met or not, the reviewer's reason and its real-test cases (what was done, expected and seen).
    Then Ardhan's own checks.
  - **Proof.** The screenshots and videos of the real tests, by test, and the commit they ran on. A run without any says why.
  - **Files**, with what the reviewer says to look at. **Ship** (the prepared preview) and **Review** (the draft) only when there is one. **Tokens.**
  - What agents wrote is shown with secrets and local paths removed (`quote` in `src/timeline.js`). `ardhan board --json` does not carry it.
- **Tokens.** Drawn as bars: the run's new tokens on the scale of your finished runs, the share of each model, and each stage (Plan, Build,
  Review, Real test, UI / UX, Repair, Retro) against your usual range (p25 to p75). Open a stage for its agents. Cached tokens are given in words. The size (small, normal, big, unusually big: below p25, to p75, to p95, above) compares with the finished runs of the
  last 30 days; it needs 10 of them.
- **Plans.** One per subscription (Claude Max, ChatGPT Plus): new tokens of the last 24 hours by model, and the quota
  windows from `~/.ardhan/quota.json` when that file has them (opening the settings refreshes it). A window that has reset since is left out.
- **Settings.** Which model each role uses, to change here or from a coworker's panel ("Change model"): a family that follows the newest
  model, or one fixed model. Advice says when a choice does not fit the plans: another role than the cross-check on ChatGPT, a cross-check on the
  reviewer's provider, a heavy model in an often-run role while a Claude limit is at 85% or more, a fixed model with a newer one out. It never changes
  a role itself. "Review" shows old and new, "Save" writes `roles` in `~/.ardhan/config.json` and copies the file to `~/.ardhan/backup/`
  first; when the file changed since it was read, nothing is saved. Runs started or resumed later use it, a run in progress keeps its models.
  Shown only: the next cross-check's model and why, each project's `maxRounds`, `crossCheck` and `lessons`. Names, animals, scarves and the light are looks, saved in the browser.

**In Orca.** The same page can be a full-width page in the Orca desktop app (1.4.330 or newer), through the plugin in this repository
(`orca-plugin.json`). Load it from your checkout; Orca prints what it grants and a fingerprint, and you approve it once:

```bash
orca plugin dev load <checkout>                          # lists the access and prints the fingerprint
orca plugin dev load <checkout> --approve <fingerprint>  # after you read that list
```

Know what you approve. The plugin's worker is a Node.js process with your user account's access to the machine, not a sandbox; `workspace:read` and
`workspace:write` only limit what it asks Orca for. In a development folder, later code changes (a `git pull` too) run without a new approval;
only new access needs one. `orca plugin dev unload <checkout>` removes it.

- The worker starts `ardhan ui` with `node` from the PATH Orca runs with, on port 7311 or on a free port when 7311 is taken, and that board ends
  with the worker. Orca passes a worker only part of the environment: a custom `ARDHAN_HOME` may not arrive, and the board then reads `~/.ardhan`.
  Runs started from this board inherit that reduced environment, and its ship and review post use it too: when a run needs variables
  such as `GH_TOKEN`, ship or post it from your chat.
- The page reads the board and the settings, changes a role's model, pauses, cancels, and takes your decisions (above).
- Links, proof pages and videos open in your browser (Orca asks first). A proof image too big for the plugin (about 750 KB) is a link too.
- The status bar reads "Ardhan: 2 need you" and the like, checked every 30 s, and says when the board cannot be read.
- "Open workspace" on a run opens the Orca workspace at the run's worktree.

The Hermes plugin also adds a read-only **Ardhan** tab to the Hermes dashboard (`hosts/hermes/ardhan/dashboard`): it runs
`ardhan board --json` and shows what needs you, what runs and what finished.

```bash
ardhan ui            # http://localhost:7311/ ; --port N to change it
ardhan board --json  # the same data as JSON
```

The page refreshes every 3 s. The server listens on `127.0.0.1` only, answers `GET /` (also as `/office`, where the page was first) and its five images, `GET /api/board`, `GET /api/settings` and `GET /proof/<run>/<file>`
and nothing else but these writes, from this page's own origin: `POST /api/roles`, which takes only known roles and models, `POST /api/decide`, which takes a decision only with the worker's secret, and `POST /api/stop` to pause or cancel (any other method gets 405), and rejects any `Host` other than `127.0.0.1:<port>` or `localhost:<port>`.
`/proof/` serves only images (`.png .jpg .jpeg .gif .webp`) and a run's root `index.html`, from the real
`<ARDHAN_HOME>/proof/<run>/`; anything else (a `..` or `%2e%2e` segment, an encoded `%2F`, a symlink pointing out or a symlinked run folder, an absolute path, a
non-image file, a bad run id) is a 404 that does not name the path. A run's `index.html` is a file the tester writes, so it is served with its own
`Content-Security-Policy`: sandboxed (an opaque origin, no access to `/api/board`), the report's one script by hash, no network. The page adds `img-src 'self'` to its
`Content-Security-Policy` (still `default-src 'none'`) so it can show those screenshots. It needs no build step and loads
nothing from the network. Beyond titles, labels and status lines it shows exactly planner questions, a spec that waits for your yes, the MR description,
review drafts, finding titles, the text of acceptance criteria, Done-when lines and real-test cases, and real-test screenshots, on this local board only, and never prompts,
the rest of any other spec or agent output. If the port is taken it says so and exits 1. `ardhan board --json` prints only `needsYou`, `running` and `recent`: the Hermes dashboard forwards
that JSON whole, so `runs[]`, which holds the questions, MR description and drafts, is served only by this page's `/api/board`, and
it is the one that reads drafts and uploads from disk.

## DeepSeek Harness plugin (optional)

Ardhan started as a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin and still ships as
one (`src/index.js`, `lib/client.js`, `install.mjs`), but Hermes, Claude Code and Codex are the main path. Under DSH the
automatic check runs on DSH's `agent/turn-stopping` event, the agent gets an `ardhan` tool, a live **Ardhan** sidebar
tab shows the run, and state lives in `~/.dsh/ardhan`.

```bash
git clone https://github.com/hanifhadyan/ardhan.git
cd ardhan
node install.mjs              # adds the plugin to your dsh "web" profile and links the global skill
node install.mjs --sync-models   # also allow Ardhan's role models for subagents
node install.mjs --rtk           # also install RTK if missing (winget / brew)
```

Then reload the DSH page. Sign in to Claude and ChatGPT once per device in **Settings → Subscriptions**; no login or
token is ever stored in this repo. `--dry-run` shows what would change; every edited file is backed up first.

### Chat skill router (DSH only)

A native router (no model, no network, no new dependency) matches a prompt to your installed skills (from DSH's skill
registry, else `~/.agents/skills`, `~/.dsh/skills` and `<repo>/.agents/skills`) and hints at most 3. Triggers come from each
skill's `name`, `description` and `whenToUse`: a task word must be near an object word. Add your own words with
`words_add`. A fixed-rule security scan turns flagged skills off; duplicates are reported. The hint shows on the first step of each human turn
and is **off** until an eval passes (or `force=true`). Runs never use the router: see [Skills in runs](#skills-in-runs).

Ask the agent to call the `ardhan` tool with action `skills` and `op` = `list`, `on`, `off`, `words_add`, `words_remove`,
`regenerate`, `status`, `suggest`, `eval`, `enable` or `disable`. State is saved in `~/.dsh/ardhan/skills.json`; the sidebar shows a
**Skill routing** block.

**Write your own corpus, then gate on it.** 25-30 prompts against your installed skills, about 30% of them `"expect": []`
(prompts that must get no hint):

```json
[
  { "id": "api-1", "prompt": "Add a REST endpoint for listing orders", "expect": ["api-design"] },
  { "id": "none-1", "prompt": "Rename the variable x to total", "expect": [] }
]
```

`op=eval path=corpus.json` prints P@1, P@3, Recall@3, the no-match false-positive rate and hint tokens, next to a
"routing off" column (0 hints). `op=enable` then needs FPR <= `maxFpr` (0.10) and P@1 >= `minP1` (0.50) in the last saved
eval, for the same skill set; both thresholds are plugin config (`skillRouting: { maxFpr, minP1 }`). The eval measures the router only,
not whether the model would have picked the skill anyway, and warns below 20 prompts. `test/fixtures/eval/` has a
12-prompt example (small on purpose).

## Tests

```bash
npm test                                                             # node --test test/*.test.mjs
python3 -m unittest discover -s hosts/hermes -p test_plugin.py       # Hermes plugin (stdlib only)
python3 -m unittest discover -s hosts/hermes -p test_dashboard.py    # Hermes dashboard backend (needs FastAPI)
```

## Layout

| File | |
|---|---|
| `bin/ardhan.mjs` | the command line every host calls (Hermes, Claude Code, Codex, a terminal) |
| `install.mjs` | DSH only: install into DeepSeek Harness: plugin profile, global skill, `--sync-models`, `--rtk` |
| `src/index.js` | DSH only: the plugin: hooks, `ardhan` tool, `/ardhan` command, live API |
| `src/host.js`, `src/cli-agents.js` | wiring for Hermes, Claude Code, Codex and the terminal, and their headless agents (`claude -p`, `codex exec`, `hermes chat --oneshot`) |
| `src/agents.js`, `src/proc.js` | DSH subagents (DSH only) and the bounded command runner |
| `src/hook.js`, `src/approval.js` | host hooks and the your-own-message approval rule |
| `src/queue.js` | which queued run starts next, and the background task |
| `src/install.js` | `ardhan install`: hooks, skill and links for Hermes, Claude Code and Codex |
| `src/loop.js` | the automatic check |
| `src/engine.js` | the full run and ship |
| `src/briefs.js`, `src/run-skills.js`, `src/style.js` | agent prompts, the bundled skills they carry, RTK / Caveman / Ponytail |
| `src/checks.js`, `src/runner.js`, `src/repo.js` | change detection, checks with the base-commit baseline, git |
| `src/team.js` | the spec's `## Tasks`: validation and scheduler |
| `src/parallel-test.js`, `src/parallel-repair.js` | which real-test flows and repair findings may run side by side |
| `src/store.js`, `src/lock.js` | run records and the per-run lock |
| `src/forge.js` | GitLab / GitHub calls and the MR description |
| `src/tracker.js`, `src/tracker-orca.js`, `src/ticket.js` | tickets: GitLab and GitHub, Trello / Jira / Plane through the Orca browser, the ticket goal |
| `src/review.js`, `src/resolve.js` | `ardhan review` and `ardhan resolve` |
| `src/proof-report.js` | real-test manifest → report, GIF / MP4, `mr-section.md` |
| `src/status.js`, `src/follow.js`, `src/phone.js` | `ardhan status`, `ardhan follow` lines, phone messages |
| `src/orca.js` | the opt-in Orca cards and tabs |
| `src/lessons.js` | per-repo lessons store and the facts a finished run yields |
| `src/self.js` | self-improvement: which Ardhan issue is due, the landing rules, land and revert a self-fix |
| `src/models.js` | `@latest` model resolution, GPT quota policy |
| `src/usage.js` | token numbers and `ardhan usage` |
| `src/board.js`, `src/timeline.js`, `src/ui-server.js`, `ui/index.html` | the run board: read model, the chapters of a run, local server, the page (artwork in `ui/office/`) |
| `src/skills.js`, `src/skills-eval.js` | skill router and its eval |
| `src/skills-bundle.js` | `ardhan skills export/import`: move personal skills between machines |
| `lib/client.js` | the Ardhan sidebar tab (DSH) |
| `hosts/hermes/ardhan/` | Hermes plugin: `/ardhan`, the hooks, Telegram buttons (`telegram.py`), the dashboard tab (`dashboard/`) |
| `hosts/claude-code/commands/ardhan.md` | the Claude Code `/ardhan` command |
| `orca-plugin.json`, `hosts/orca/worker.mjs` | Orca plugin: the run board as a page, its status bar count and "Open workspace" |
| `skills/ardhan/SKILL.md` | the global skill (+ `references/local-real-test-recipes.md`) |
| `skills/run/` | skills inlined in run briefs: `core/`, `stack/`, `design/`, `review/` |

