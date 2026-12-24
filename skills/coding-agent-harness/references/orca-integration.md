# Ardhan in Orca: run cards, progress tab, needs-you chat

The user's design for following many parallel runs inside Orca. Read this before you spec or change anything that touches Orca from Ardhan.

## Decided design

1. **The run worktree IS the Orca card.** Orca already lists Ardhan's run worktrees under `~/.ardhan/worktrees` as external worktrees of the repo (check: `orca worktree show --worktree path:<run worktree> --json`). Do not create a second Orca worktree per task: it doubles the checkout, and a run planned from an Orca worktree folder reads the wrong `~/.ardhan/projects/<folder>.json`, because `projectConfig` keys on the folder's basename.
2. **Plan and approve stay in the main chat.** After `start`, the engine carries the task (`src/orca.js`, opt-in `"orca": true` in `~/.ardhan/config.json`; every Orca call is bounded and never changes a run's outcome):
   - Card: `orca worktree set --worktree path:<wt> --display-name <ticket + title> --comment <one line> --workspace-status <id> [--unread|--read] --json`, written from `Engine.stage()` beside `Engine.progress`, only when the card changed. Card writes cost no tokens.
   - Progress tab: one `orca terminal create --worktree path:<wt> --title "Ardhan <RUN>" --command "node <repo>/bin/ardhan.mjs follow <RUN> --every 600"` per run, no `--focus`.
   - SUPERSEDED (user rule, 2026-11-26): no needs-you chat. Questions for the user and the real test belong in the main chat that started the run; the worktree and its tabs only hold the branch changes. Until `src/orca.js` stops opening it, close the tab and work from the main chat. The old design follows for history only.
   - Needs-you chat: on entering ready, ship, blocked or paused, one tab per episode: `orca terminal create --worktree path:<wt> --title "Ardhan <RUN> needs you" --command "<exe.hermes or hermes> chat --cli --yolo --query-file <brief file>"`, no `--focus`. The user chose `--yolo`. Open it only while the run is not running: an agent editing the worktree beside a running implementer is a second writer and blocks the run.
     Why a terminal tab and `--cli`: `orca agent launch --agent hermes --prompt ...` opens Hermes but the brief is lost (empty chat), and Hermes' TUI ignores a `-q`/`--query-file` seed too. The classic REPL runs the brief as its first turn and stays open for the user. `orca agent launch` also has no extra-arguments flag, so `--yolo` can only be passed this way.
3. **Columns:** running stages → `in-progress`; waiting → `needs-you` (a custom column the user adds in Orca; `--workspace-status needs-you` is accepted) plus the unread dot; done → `completed`. Each run has its own card, so two needs never overlap.
4. **Executable:** `ORCA_CLI_COMMAND`, else `orca-ide` on Linux (`orcaCli()` in `src/tracker-orca.js`). Bare `orca` outside an Orca terminal is the GNOME screen reader.
5. **Finding a tab again:** `orca terminal list` reports the shell's own title in `terminals[].title`, not the `--title` you set (a chat tab shows `Hermes ready`). Rows have `handle`, `title`, `preview` (the last screen text), `lastOutputAt` and, for agent tabs, `agentIdentity` (`hermes`). They have no command field.
   - A needs-you chat tab's `preview` often holds the run id ("…Ardhan run <RUN>…") without the words `hermes chat`. A match on "preview has the run id" therefore picks a chat tab as the progress tab. Exclude rows with `agentIdentity` set.
   - The progress tab's preview usually shows only the newest `follow` lines, with no run id.
   - `orca terminal read --terminal <h> --json` returns `result.terminal.tail` as an ARRAY of lines, not a string. Join it with `\n` before matching `follow <RUN>`. A fake runner that returns a string tail hides this. The `follow` command line drops out of the tail once a long-running tab has printed enough.
6. **`ardhan watch`** (deferred): polls each open run's MR on GitLab and GitHub as `settleClosedMrs` does (merged → done, pipeline failed or a new reviewer note → needs-you). It never resumes a run on someone else's words. If it gets scheduled, use an Orca automation `--precheck` so the agent turn runs only when the check exits 0, instead of a new systemd unit.

## Leftover needs-you chats (installs that still open them)

- The main chat owns every question and the real test (user rule). A needs-you tab that opens anyway is a second agent in the run worktree: read its tail at once (`orca terminal read --terminal <h> | tail -60`). If it already finished the real test and ends with a question (proof attach, "Mark the MR ready?"), bring that question to the main chat and act from there. A spinner in the tab title does not prove it is still working.
- Each wait (READY, ship, READY after a repair) opens another tab in the same worktree, sharing its test ports. Keep at most the one already mid-test on the run head, close the others (see the table: no `--tab`), and say so to the user.

- When a run blocks, a leftover needs-you chat may start on the same question by itself (with `--yolo`). Read its screen (`orca terminal read --terminal <run.orca.episode.terminal> --screen --json`) before you act, so two chats never both resume or decide; then answer from the main chat and close that tab.
- `ardhan stop` and Hermes agents: the `hermes chat` agent process dies on abort, but its tool commands run under the long-lived systemd `hermes gateway run` process, in their own session, so a group or tree kill of the agent cannot reach them (proven with a `ps -eo pid,ppid,pgid,sid,args` probe). A one-time sweep of processes in the worktree is no fix either: if the gateway still owns the turn, the next tool call starts a new process, and the sweep can kill a dev server the needs-you chat started there. The real fix is a cancel on the Hermes side. Until it exists, treat a stopped Hermes run as still writing (see SKILL.md, "Never stop a run while its implementer is writing").

## Orca bots: skipped, with the reasons

Orca bots (`orca bot ...`, `~/.orca/bots/<name>`, event automations via `orca automations create --bot <name> --on ...`) have GitHub, Linear, Slack, Gmail and webhook triggers, with no GitLab, Trello, Plane or Telegram ones. The user chose not to use one: it adds a second main chat, a token cost per wake, an unproven approval guard and one more layer. Do not propose a bot again unless the user raises it.

## Orca feature map for Ardhan (use for "integrate Ardhan fully with Orca")

Adopt (gaps in `src/orca.js` as designed above):

| Orca feature | Ardhan use | Why |
|---|---|---|
| `worktree set --gitlab-mr/--pr/--gitlab-issue/--issue/--linear-issue` | link the run worktree to its draft MR and ticket when they exist | sidebar then shows pipelines, MR comments and checks for that card; `--gitlab-*` accept self-hosted URLs when host/project match the remote |
| `reference add <url> --worktree ...` / `reference find KEY` | attach Plane, Trello, Jira URLs | no native field for those trackers; `find` locates the run by ticket key. Cannot combine with the linked-issue flags in one command |
| `--parent-worktree path:<repo>` on `worktree set` | nest run worktrees under the repo, and team subtask worktrees (`-t1`, `-t2`) under their run | without it subtask worktrees show as orphan `feat/...` rows with no card |
| `terminal close --worktree <sel> --all` | in `stop`/`clean` before removing a worktree | otherwise the run's tabs outlive the worktree |
| `terminal close --terminal <h>` (no `--tab`) | closing a leftover needs-you chat | `--tab` only removes the tab: the PTY keeps running as `orphaned` (a busy Hermes keeps working). Close the terminal itself, then check `terminal list` |
| `repo list --json` (`externalWorktreeVisibility`) | preflight at plan time; warn with the one fix | a repo set to `hide` gets no card, and the note only arrives mid-run. Ardhan still never changes Orca settings |
| `ports --worktree`, `tab create` + `screenshot`, `emulator ...` | real test after READY: find the app's port, screenshot the real app in the worktree's browser, drive Expo apps on the Android emulator | proof images come from the real app, as the ardhan skill requires |
| Annotate AI Diff → Send to agent; `tab annotations` | the user's batched diff/browser notes reach the needs-you chat; pass them on as `ardhan resume --note` | batch notes are the user's own words |
| `orca jira issue/comment ...` | read Jira through Orca when `orca jira connection --json` lists a site; else the browser path | saved connection beats a browser fetch |
| Mobile companion | phone push + reply to the needs-you chat tab with no code | the chat is already an Orca tab |

Do not adopt (say why when proposing a plan):
- Orca orchestration in place of the engine: experimental, and it lacks Ardhan's approve/ship/proof gates and repair ladder. Fine from Hermes for ad-hoc fan-out outside Ardhan.
- `orca worktree create` in place of `git worktree add`: runs would need Orca up; Ardhan runs must work headless and from Telegram.
- Orca usage tracking: no CLI export; Ardhan already reads quota windows from the CLI output.
- `artifacts share`: publishes outside the company.
- Orca sidebar "Mark ready for review" on a draft MR skips `ardhan ship`: agents never use it; tell the user it bypasses the ship preview.

## Researching Orca before advising

1. Local, version-matched first: `orca-ide --help`, `orca-ide skills list`, `orca-ide skills get orca-cli --full`, `orca-ide skills get orchestration --full`, `orca-ide <group> --help`. Save each to `$TMPDIR/orca/` and read the files, not the chat.
2. Web docs: `curl -sL https://orca.dev/llms.txt` (index) and `https://orca.dev/sitemap.xml` (about 60 `/docs` pages). Fetch all pages in parallel with Python `urllib`, cut to `<main>`, strip tags, save one file per page, then list title + first line per file and read only the pages that matter (worktrees, cli_reference, orchestration, automations, worktree-checkpoints, review_github, mobile, notifications). The GitHub README: `curl -sL https://raw.githubusercontent.com/stablyai/orca/main/README.md`.
3. Live state before a plan: `orca-ide worktree ps --json` (cards, comments, orphans), `orca-ide repo list --json` (visibility per repo), `orca-ide agent hooks status --json`, `orca-ide jira connection --json`, and `git log HEAD..origin/main` in agent-ardhan.

## Reaching the user's other device through Orca

Use this when the user asks to copy or check something on another machine. A paired Orca runtime already gives a shell there, so do not set up SSH first: that adds a listening service and a standing key to a machine for a one-time job.

1. Find it: `orca host list --json`. `kind: environment` is a paired Orca runtime (target it with `--environment '<name>'`), `kind: ssh` is an SSH target, which may be a client server and not the user's device. Confirm with `orca status --environment '<name>'`.
2. Open one titled tab: `orca terminal create --environment '<name>' --worktree path:<home> --title '<what>' --json` → `result.terminal.handle`. Pass the same `--environment` to every later `send`, `read` and `close`, because a handle belongs to the server that issued it.
3. Look before writing: read-only commands first (does the target exist, `git status`, only the config keys you need, never whole config files). Read with `orca terminal read --screen`; the default output is stacked repaint fragments. Start each command with `clear;` so the screen holds only its output.
4. Private files: the pairing address can be plain `ws://`, so encrypt. On the target, make a throwaway key in a `mktemp -d` folder with `umask 077` (`openssl req -x509 -newkey rsa:3072 -nodes -subj /CN=x -days 1 -keyout k -out c`) and print only the certificate. Here: `tar -czf - <folder> | openssl cms -encrypt -binary -aes256 -outform PEM -out p.pem cert.pem`.
5. Send only the base64 body, without the `-----BEGIN/END` lines, in chunks of about 40 lines, each line with a leading space, into `stty -echo; cat > b; stty echo`, then `\x04`. The CLI reads text that starts with `-` as a flag, and the space also stops MSYS from rewriting a line that starts with `/`. Wait 2-3 s after starting `cat`: sends are queued, and early text lands in the shell.
6. Compare the sha256 of the body with whitespace removed on both sides, then `tr -d ' \r' < b | base64 -d > der` and `openssl cms -decrypt -binary -inform DER`. List the archive and refuse an existing target before unpacking, then compare one hash over all files on both sides.
7. Clean up: delete the remote temp folder (it holds the private key) and the local one, then `terminal close` the tab. Report what was copied, that it is a one-time copy with no sync, and what still differs on that device (settings, uncommitted edits, commits behind). Change those only on the user's yes.

## Probing Orca

- Read what this build offers before advising: `orca --help`, `orca <group> --help`, `orca skills get orca-cli`, `orca automations trigger-options`.
- A run's first Orca call can come before Orca has noticed the brand-new worktree, so it answers `selector_not_found` and the run gets the note "show external worktrees for <repo>" although later calls succeed. Before telling the user to change an Orca setting, check `run.orca.card`/`run.orca.terminal` and `orca worktree show --worktree path:<wt> --json`: a written card means the note was this race, not a hidden worktree.
- Probe a card change on the run's own worktree and put the old value back straight after: `orca worktree set ... --workspace-status needs-you --json`, then back to `in-progress`.
- Live-test `src/orca.js` at READY on a COPY of the run record in a scratch `ARDHAN_HOME`: import `Store`, `orcaCards` and `nodeRunner` from the run worktree, drive stages through the hook (pass `prev` undefined to skip the chat launch), read back with `orca worktree show` and `orca terminal read --screen`, then close smoke tabs and delete the scratch folder. To test reconcile logic (lost reply, tab matching) with no side effects, give `orcaCards` a wrapping runner: pass `terminal list` / `terminal read` to the real `nodeRunner()`, and return a fake `{ok:true}` for `terminal create` and `worktree set` while recording their argv. Set `run.orca` on the copy to the state under test (e.g. `terminalAsked` with no `terminal`). Run it against the base code (`git archive`) and the run's code. Test a chat launch with a harmless brief ("reply only OK") in its own tab, never with the real brief: that chat would start acting on the real run.
- Never grep or cat `~/.config/orca/profiles/*/*.json`: Orca keeps its whole state in one huge single-line JSON file, and a match prints hundreds of KB into the context. Use `orca ... --json` reads instead.
