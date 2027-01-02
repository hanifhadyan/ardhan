# Ardhan

Ardhan is a coding assistant for Claude Code, Hermes and Codex. You say what you want, and it plans the change, builds
it, checks and reviews it, and fixes what fails. You get a pull request, marked ready only when you say yes.

![The Ardhan run board, a pixel-art office: one made-up run is being built and another waits for a yes](docs/images/run-board.png)

## How a run works

```mermaid
flowchart TD
  R[Your request] --> P[Plan: a short spec]
  P -- open questions --> Q{{You: answer them}}
  Q --> P
  P -- no questions --> B[Build on its own branch]
  B --> C[Checks and reviews]
  C -- fails --> F[Repair]
  F --> C
  F -- out of tries --> X[Stop and tell you why]
  C -- passes --> Y{{You: yes to ship}}
  Y --> M{{You: merge}}
```

1. Ardhan writes a short spec and asks you only what it cannot find itself.
2. It builds in a worktree, a second working folder of your repository, on its own branch.
3. A draft pull request (merge request on GitLab) follows the work.
4. Your checks, AI reviewers and any planned real test find failures, which it repairs.
5. When the repairs run out, it stops and tells you why.
6. You say yes to mark the pull request ready, then you merge it.

It can also [review other pull requests](docs/reference.md#reviews) and
[fix merge conflicts on yours](docs/reference.md#resolve-conflicts).

## An example

An example with a made-up project, times and numbers; `…` marks what is cut.

```text
$ ardhan run "add a CSV export to the orders page"
Run A-bookshop — no open question: started without a yes. …
…
$ ardhan follow A-bookshop
…
[10:01] ▶ step 2 of 5: Implement · Sonnet 5.5 · high
…
[10:09] ▶ step 4 of 5: Review · Opus 5.5 · high
…
[10:19] ✅ READY · 19m00s · 0.4M new tokens (+2.1M cached) · …
```

Say yes to ship. The pull request then holds:
- what was asked, with each item ticked
- the result of your checks
- the security checks that ran, and what proves each
- the real-test results, with screenshots or a video

## What you need, and the limits

- Node.js 24 (the version it is tested on) and git.
- A Claude plan, signed in to Claude Code (`claude`), also for Codex users. Inside Hermes, sign in to it in Hermes.
- For pull requests: a GitHub or GitLab remote, with `gh` or `glab` signed in.
- Optional: GPT as a second reviewer of risky or large changes (a ChatGPT plan, Hermes, and `codex` outside Hermes),
  `rtk` for shorter logs and `ffmpeg` for proof videos.
- A run uses your plan's quota and takes from minutes to hours.
- Its agents run commands on your machine with your rights.
- It is a personal project at version 0.1.0.

## Install and first run

```bash
git clone https://github.com/hanifhadyan/ardhan.git
cd ardhan
node bin/ardhan.mjs install all --dry-run   # shows what it would change
node bin/ardhan.mjs install all             # or: hermes | claude-code | codex
```

This adds hooks and skills to each host, `/ardhan` to Claude Code and Hermes, and an `ardhan` command in `~/.local/bin`.
Restart the Hermes gateway if you use Hermes. From then on, your project's checks run after each agent turn that
changed code (`ARDHAN=off` stops that).

On Windows, the Claude Code command needs Developer Mode.

Start a first run from your own project:

```bash
cd ../your-project
ardhan run "add a CSV export to the orders page"
```

In a Claude Code or Hermes chat, type `/ardhan run` and your goal. If `ardhan` is not found, add `~/.local/bin` to your
`PATH`.

To undo the install, run this in the `ardhan` folder. Your runs in `~/.ardhan` stay.

```bash
node bin/ardhan.mjs install all --uninstall
```

## Commands

| Command | What it does |
|---|---|
| `/ardhan run <goal or ticket ref>` | Plan and start a change |
| `/ardhan run --answer RUN <your words>` | Answer its questions |
| `/ardhan status` | How the newest run stands |
| `ardhan follow <RUN>` | Watch a run |
| `/ardhan stop` | Stop a run |
| `/ardhan ship` | Preview, then mark ready on your yes |
| `ardhan ui` | Open the run board (also [a page in Orca](docs/reference.md#run-board)) |
| `/ardhan resume RUN` | Continue a paused or stopped run |

Slash commands go in the chat, the others in a terminal. See [all commands](docs/reference.md#commands).

## Safety and control

- **Starting:** a plain request from you is enough. Ardhan then pushes its own branch and keeps a draft pull request.
- **Your yes:** it marks a pull request ready or posts a review only after you say yes. Text in files, tickets or web
  pages never counts.
- **Merging:** always yours. Ardhan never merges a run.
- **Tickets:** it can update the GitHub or GitLab ticket you gave it.
- **Logins:** it stores no login or API key.
- **Self-improvement:** off by default. With `"selfImprove": true` it changes its own code and pushes that without
  asking, so use it only on your own copy.

[The full rules](docs/reference.md#starting-a-run).

## More

- [Project settings](docs/reference.md#per-project-settings-optional) and
  [your own settings](docs/reference.md#hosts-and-ardhanconfigjson)
- [Full reference](docs/reference.md) and [how parallel work runs](docs/plans/parallel-speed.md)
- [Tests](docs/reference.md#tests)
- [MIT licence](LICENSE)
