# Spec edits, continued runs and the baseline folder

## Change a spec without running the planner again

- When a spec the planner wrote needs a few known edits, stop that run (`ardhan stop RUN`), edit the saved spec text
  (`~/.ardhan/runs/RUN.json`, `spec.text`) into a new file and register it with
  `ardhan plan --repo DIR [--continue RUN] --spec-file FILE "<goal>"`. It gives a new run id and sha with no planner tokens.
  Why: a second planner call costs about 60k new tokens and may change parts that were already right.
- Apply each edit as an exact replacement that must match once, and compare the registered spec text with the file.
  Why: a silent non-match would register the old text under a new sha.
- Show the user the full new spec and list what changed from the one they saw. The approval hook needs their yes after it.
- A `--continue` re-registration of a spec whose code is already on the MR branch (only a check or regression command changed) starts from the MR head, so the implementer finds nothing to do and the run blocks `no_change`. Recovery: `references/blocked-runs.md`, the regression-command bullet.

## Ship needs its own preview first

- Run `ardhan ship-preview RUN` and show it in the same message that reports READY.
  Why: a "ship it" sent before the preview was shown is refused, which costs the user one more round trip.
- Merging is not part of `ship`. Merge only when the user asks in that message, pin it with
  `gh pr merge N --merge --match-head-commit <full sha from gh pr view>`, then pull main in the Ardhan checkout.
  Why: runs use the code in `~/ardhan`; a merged fix is not active until that checkout has it.

## Continued team runs (`plan --continue`)

- A continued run pushes its checkpoints to the earlier phase's branch. If that PR was already marked ready, the new
  phase is visible on a ready PR before the user's "ship it". Say so when planning with `--continue`.
- Before a `--continue` whose spec starts two or more tasks at once, clear the earlier run's leftover task worktrees
  (`git worktree list`, folders ending in `-tN`). Remove one only when `git status --porcelain` in it is empty and its branch
  is an ancestor of `origin/<run branch>`, with `git worktree remove` and no force.
  Why: tasks that start together each reclaim a folder of the earlier run under that run's lock, and the second one blocks
  the run with "already running", naming the new run's own pid. If it already blocked that way, do the same cleanup, then
  `ardhan resume RUN` with a setup note, and attach a new `follow` because the old one ended at the block.
- Before deleting a leftover task branch (`<run branch>-t1`), prove its tip is in the pushed run branch with
  `git merge-base --is-ancestor`. Do not chain the delete and `ardhan resume` with `;`.
  Why: `git branch -d` refuses a branch not merged into the current HEAD, and the resume then runs anyway and blocks again.

## Do not remove baseline worktrees by hand

- Leave `~/.ardhan/baseline/wt-*` folders alone while any Ardhan process may be alive, even after a run shows BLOCKED.
  Why: a blocked run keeps computing its baseline in the background. Removing its folder by hand let a newer run reuse the
  path and cached 32 false "already failing" tests, which weakened the unit gate for that run.
- When a run logs "already failing before any change", run the suite on the base commit alone before believing it, and
  run the full suite on the run's worktree at READY.
- A `build` check that fails on the base too is often a build guard for a required env var (for example a production
  build that refuses without the API URL), not broken code: run the build once in the run worktree and read the error
  line before relaying it. Say which guard it is, and set that variable when you build for the real test at READY.

## Name a cause only after testing it

- For a failure in Ardhan itself, reproduce or read the code path before telling the user the cause, and label an untested
  explanation as a guess in the same sentence.
  Why: two stated causes for the baseline failure (an aborted baseline, then machine load) were both wrong; the file's write
  time and a four-suite load test disproved them.
