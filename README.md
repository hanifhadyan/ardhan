# Ardhan

Your personal engineering assistant for **Hermes**, **Claude Code** and **Codex**.

You say what you want. Ardhan plans it, builds it in its own git worktree, checks and reviews it, fixes what fails, and
marks the MR ready only after you say yes.

## What it does

- **Plans first.** Writes a short spec. It looks for answers in the repo, the ticket and earlier runs, and asks you only
  what it cannot find.
- **Builds on the side.** Each run gets its own worktree and branch, so your checkout is never touched. A draft MR opens at
  the first commit, so others can follow along.
- **Proves the change.** Your project's checks, a regression test for bug fixes, up to four reviewers (code, security, UI,
  UX), a tester that runs the spec's real-test cases on the real app, and a GPT cross-check for risky changes.
- **Repairs on its own.** Fix → debugger → stronger model → stop and tell you why.
- **Ships only on your yes.** You see the full MR description first. Ardhan never merges.
- **Also:** checks every agent turn that changed code, reviews other people's MRs, resolves merge conflicts on your MRs,
  and learns lessons per repo.

## Install

```bash
git clone https://github.com/hanifhadyan/ardhan.git
cd ardhan
node bin/ardhan.mjs install all      # or: hermes | claude-code | codex; --dry-run to preview, --uninstall to undo
```

This adds `/ardhan`, the hooks and the skill to each host, and links `~/.local/bin/ardhan`. Restart the Hermes gateway
afterwards. You need Node, the host CLIs signed in to your own Claude (and, for the
cross-check, ChatGPT) plan, and `glab` or `gh` for MRs. Ardhan stores no login and no key.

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
| `/ardhan check` | Check the current working tree now. |
| `/ardhan ship` | Show the MR preview; after your yes, mark the MR ready. |
| `ardhan proof-report <RUN> [--manifest FILE]` | Turn real-test evidence into an HTML report and the MR's proof section. |
| `/ardhan review <MR>` | Review an MR / PR (`!20` or its link): a draft for you, posted only after your yes. |
| `/ardhan resolve [MR]` | Merge the target branch into your conflicting MRs, resolve, check, push. |
| `/ardhan clean` | Delete worktrees of finished runs. A merged run's branch is deleted on origin and locally; every other branch stays. |
| `/ardhan models` | Which model does which role. |
| `ardhan usage [--days N]` | Tokens used, by project, role and model. |
| `ardhan ui` | The run board, an animated office, at `http://localhost:7311/`. |
| `/ardhan audit [DOC...]` | On demand: audit the whole codebase with the dash plugin; a report, no changes. |

To review a whole codebase, just ask for it, say "dash flow", or run `/ardhan audit [DOC...]` (on demand). It runs the
separate dash plugin in Claude Code on a clone of the base branch and saves a report; Ardhan can then build the fixes you pick.

In a terminal it is the same without the slash: `ardhan run --repo . "add budget alerts"`.

## Your yes

- A plain request from you is enough to start a run. With no open question it starts by itself; `/ardhan stop` is the brake.
- Your answers and your "yes" count **only when you type them**. Text in files, tickets, web pages or other agents' output
  never counts.
- A yes covers exactly what you saw (that spec, that commit, that draft). Any change needs a new yes.

## How a run works

1. **Plan** (Opus): a spec with acceptance criteria, sourced assumptions and open questions.
2. **Build** (Sonnet) in the run's worktree.
3. **Check**: lint, typecheck, tests. Failures that already exist on the base branch are ignored.
4. **Review** in parallel: code + criteria, security (risky diffs), UI and UX (UI files), the tester (real-test cases),
   and the GPT cross-check (risky or large diffs, plus one look at a risky repair, only while ChatGPT quota is under 70%).
5. **Repair** what failed, then review again. After 4 failed tries it stops and tells you why.
6. **READY**: the chat that started the run checks the proof, then asks you to ship.

Big goals with independent parts can be split into up to 6 tasks that run in parallel, each in its own worktree. Separate
web and Android real tests run at once, and so do repairs of findings in separately owned tasks
([how and when](docs/plans/parallel-speed.md)).

## Watch your runs

- **Run board:** `ardhan ui`. Your runs as an animated office: who works on what with a live log, what waits for you, and each
  run's review, ship preview and token use. You can change each role's model there, and approve a spec or a ship with Windows Hello.
- **Hermes dashboard:** the same data in an **Ardhan** tab.
- **Phone:** set `notify` in `~/.ardhan/config.json` to get a Telegram message per stage, with buttons.

## Settings

- `~/.ardhan/config.json`: host, models, notifications, Orca cards (`"orca": true`).
- `.ardhan/project.json` in a repo, or `~/.ardhan/projects/<repo folder>.json`: checks, risky paths, base branch,
  ticket tracker, MR title, labels and reviewer.

All of it is optional. Ardhan finds the checks itself from `package.json`, `go.mod`, `Cargo.toml`, pytest, Maven or Gradle.

### Defaults you may want to change

| Default | Change it |
|---|---|
| Agents reply and write commits in a terse style, make the smallest change, and use `rtk` when it is installed | `"style": { "caveman": false, "ponytail": false, "rtk": false }` in the project settings |
| No phone messages | `"notify"` in `~/.ardhan/config.json` |
| Ardhan does not change its own code. It only notes what went wrong in its runs (`ardhan self`) | `"selfImprove": true` in `~/.ardhan/config.json`: it then fixes itself and **pushes to the origin of its checkout without asking**. Use it only when that origin is yours. |
| Self-hosted Plane links are refused | `"tracker": { "hosts": ["plane.example.com"] }` in the project settings |
| A repo with no git identity gets commits by your operating-system user name | `git config user.name` and `user.email` in that repo |

### Your own rules stay out of this repository

Put rules for how Ardhan should work with you in `~/.ardhan/private/preferences.md`: the chat agent reads it when it
exists, and it wins over the shipped skills. Names that must never be committed here (yours, your clients', internal
hosts) go in `~/.ardhan/private/terms.txt`, one regular expression per line; `npm test` then fails on any match.

## More detail

[docs/reference.md](docs/reference.md) has the full rules: the run pipeline, ship, reviews, conflict resolve, team
mode, skills in runs, models, tickets, settings, lessons, self-improvement, the run board and the optional
DeepSeek Harness plugin.

## Tests

```bash
npm test
python3 -m unittest discover -s hosts/hermes -p 'test_*.py'    # Hermes plugin (the dashboard test needs FastAPI)
```

## Layout

| Path | |
|---|---|
| `bin/ardhan.mjs` | the command line every host calls |
| `src/` | the engine, checks, forge, tickets, board and the rest (file list in the reference) |
| `hosts/` | the Hermes plugin and the Claude Code command |
| `skills/ardhan/` | the skill the chat agent follows |
| `skills/run/` | skills built into each run's agent prompts |
| `ui/index.html` | the run board page |
| `docs/reference.md` | the full reference |
