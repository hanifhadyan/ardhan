# Stall recovery, scripted store edits, follow-ups after merge

- A stalled implementer may already have committed all its work (a long silent full-suite run trips the 10-minute idle limit). Since PR #47 (engine `from` on agent: items), a no-op repair after such a stall goes to checks + one re-review. Run records made before that fix have an `agent:stalled` pending item without `from` and will still climb the ladder on resume: before `ardhan resume`, set that item's `tree` to a different value (e.g. `pre-fix-<old>`), then resume with a note. That is the old-record path the tests cover.
- Scripts that use `Store` from src/store.js must set `ARDHAN_HOME=$HOME/.ardhan`; the default home is `~/.dsh/ardhan` and gives `no run <id>`.
- `orcaHiddenWarning({config, run, repo})`: `run` is the runner (`nodeRunner()` from src/proc.js), not a run record. Without it the call fails silently and returns null.
- `ardhan ship` only accepts the user's literal "ship it" (or /ardhan ship). "merge it" alone is refused; do not route around the guard. Merge afterwards with `gh pr merge N --merge` only when the user asked for the merge.
- `ardhan plan --continue RUN` on a run whose MR is already merged would push to a merged branch that never reaches main. Plan the follow-up as a new run (new branch and PR) instead, and tell the user why the one-MR-per-ticket rule cannot apply.
- Use `ardhan ship-preview RUN` for the preview; `ardhan ship RUN --preview` does not exist.
