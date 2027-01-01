# Syncing ardhan's docs with the code

Use when asked to "update the README to match the repo" or to change how Ardhan is described.

## Doc shape (user's standing preference)

- `README.md` is a short page for a stranger, in plain, easy words, at most 120 lines and 700 words (code blocks and the diagram not counted): what Ardhan is, a screenshot of the run board, how a run works (a diagram and numbered lines), an example, needs and limits, install and first run, a commands table of at most 8 rows, safety and control, and a list of links. No layout table and no rule-level detail: the user asked for a concise README they can read quickly.
- `docs/reference.md` holds the full rules (pipeline, tester, regression gate, ship, reviews, resolve, team mode, skills in runs, models, tickets, settings, lessons, self-improvement, run board, full file layout). New detail goes there, never back into the README.
- Hermes, Claude Code and Codex (the `ardhan` CLI, state in `~/.ardhan`) are the main path. DeepSeek Harness (DSH) is optional: its install, sidebar tab, `ardhan` tool and chat skill router live only in the reference's "DeepSeek Harness plugin (optional)" section. Write host-neutral paths (`~/.ardhan/...`) and tag DSH-only facts as such.
- Before reframing who the docs target, check real usage: `ls ~/.ardhan/runs | wc -l` vs `ls ~/.dsh/ardhan/runs`, `which dsh`, and per-file commit counts (`git log --since=... --oneline -- <file> | wc -l`).

## Procedure

1. Baseline: `git log -1 -- README.md docs/reference.md` and `git log --since=<that date> --no-merges --format='%h %ad %s' | grep -E 'feat|docs'`. Every `feat` with no matching `docs` commit is a drift candidate (UI and board features most often ship without docs).
2. Commands: `grep -nE "case '[a-z-]+'" bin/ardhan.mjs` lists every CLI verb; compare with the README `## Commands` table. Hidden aliases (`plan`, `ticket`, `go`, `_exec`, `self-fix`) stay out: tests refuse them.
3. Slash verbs: check `hosts/hermes/ardhan/__init__.py` help text before writing `/ardhan <verb>`; else write the CLI form `ardhan <verb>`.
4. Layout: `git ls-files | grep -v '^test/'` vs the reference `## Layout` table; take each file's purpose from its first comment lines (`grep -m3 -E '^\s*(//|#|\*|""")'`), not from guessing.
5. UI claims: read labels from source constants (`ui/index.html` `TABS`, `BANDS`; `src/board.js` `STAGE_OF`, `LANES`, `bandOf`), not from memory: column and tab names drift.
6. Tests: `npm test` (grep `^ℹ (tests|pass|fail)|^✖`) and `python3 -m unittest discover -s hosts/hermes -p 'test_*.py'`.
7. Edit with `patch` per section (batch via execute_code). When removing a README section, grep the reference for each fact it held first and move what is missing (the automatic-check rules, the `clean` and `proof-report` details once lived only in README rows).

## Pitfalls

- `test/skill-doc.test.mjs` and `test/clean.test.mjs` pin exact sentences: README holds the `## Commands` rows (`/ardhan run <goal or ticket ref>`, `/ardhan run --answer RUN <your words>`), "a plain request from you is enough" and the limit of 120 lines and 700 words; `docs/reference.md` holds the `clean` wording ("deleted on origin and locally", "every other branch stays"), the `ardhan proof-report <RUN> [--manifest FILE]` command row, the tester, waiting-state, regression, reviewer-table, `## Run board` and Reviews-posting sentences. Read those tests before rewording; when moving text between the two files, repoint the test reads in the same commit.
- `skills/ardhan/SKILL.md` is the installed Hermes skill (symlinked): a host-specific line there (for example a DSH sidebar mention) misleads every chat; fix it with the README.
- Report code/doc drift outside the docs (stale `package.json` script, stale file header comment) to the user instead of fixing it silently: it is out of the asked scope.
