# Parallel speed: independent testing, planning and repair

Goal: shorter runs, same evidence and review coverage. One engine, one coordinator, one integrated result. Anything unsure
runs serially. No new setting turns any of this on or off.

## The four phases

### 1. Real tests on two independent flows

Android flows and the rest get a tester each, at the same time (never more than two): one takes the web, plain HTTP, API
docs and database cases, the other the Android cases. Viewport, size, theme and motion words, also joined by `and` or
commas, do not stop a split. The planner is asked to write each flow for one platform, to name the surface plainly and to
keep a flow that needs both platforms as one flow; nothing checks that it did. Each tester has its
own detached checkout of the revision under test, port, data folder, database and evidence folder, and may write only its
own evidence and data folders. The two checkouts install their dependencies at the same time; a failed or stopped install
leaves neither behind, and one tester runs. A side that does not answer is asked once more in a new checkout on fresh
resources; the other side keeps its proof. The answers merge into one manifest in spec order.

One tester runs everything when: the cases are all on one side; a flow or a case's surface mixes the two; a surface is not
plainly one of them (a physical phone, a device name, bare "mobile", iOS, CLI); a case mentions shared or earlier state,
another case or the other side (an Android case that mentions the web, HTTP, the API or the database, or writes a call such
as `POST /login`, counts, and so does an
HTTP or database case that mentions an "app" that is not the web app); the worktree is not committed at the revision under
test; it has submodules; or a clean checkout cannot be made.

Limits: the tie between cases is found by words, so a dependency the case text does not name is not seen. Two testers use
more CPU, memory and tokens at once.

### 2. The planner splits only independent work

The planner judges independence by the files and behaviour each part changes, keeps related criteria and their tests in one
task and puts a shared prerequisite first. Small or coupled goals stay one task. The team scheduler and its cap
(`maxEngineers`, default 3) are unchanged.

### 3. Two repairers on separately owned findings

Only in a team run's combined verification round, on the plain repair step, with `maxEngineers` above 1. Every open item
must belong to one task: a reviewer's finding by its file, an unmet criterion through the findings that name it and the
task whose `Done when` names it, which together must point at exactly one. Every path an item's text names must belong to
that task too; the owning tasks are at least two and none depends on another. Each of the two repairers takes one or more
whole tasks and works in a task worktree, both from the same commit. Scope is checked at each lane's commit, and those
commits are merged one at a time. The checks and the review then judge the integrated result.

One repairer takes: `test:`, `check:`, `note:` and `agent:` items, shared or unsure ownership (a criterion with two or no
owners, or inside a `Done when` range), the debugger or stronger-model rungs, the last round, and partial work of a stopped
run. A lane that fails, changes nothing or a file it
does not own, or conflicts keeps its commits (on `<task branch>-kept-r<round>`), and its findings go to one repairer. A
stalled, timed-out or failed lane also counts as a failed attempt. A run worktree that changed meanwhile blocks the run
(`repair_base_changed`), and so does work a lane cannot commit (`repair_unsaved`).

### 4. When to run the expensive tests

Question: on a revision the review blocks, the tester's run is often repeated after the repair. Should the tester wait for
a clean review?

Today the tester and the reviewers start together. A failed check, regression test or local security check already starts
neither, and that revision is never counted as tested.

After a repair, a passed case is also kept when every item worked on is tied to known criteria, none of them the case's,
and, with a finding among them, the repair changed no code file but those the findings name. In every other case the
changed-file rule alone decides. The tie is the reviewer's word: one that leaves out an affected criterion can let a broken
case keep an old pass.

## The comparison

Reproduce it with `node --test test/scheduling.test.mjs`. The real engine runs each scenario with controlled agents in a
temporary repository. "Today" is what was observed. "Deferred" is derived, because the engine has no deferred mode: blocked
rounds drop the tester, and a failure the tester would have found on a blocked revision is first answered on the next clean
one. Units: a review is 10, a repair is 10, a real test is 5 or 30. Each cell is today / deferred.

| Scenario | Rounds | Tester runs | Time, test 5 | Time, test 30 |
|---|---|---|---|---|
| clean | 1 / 1 | 1 / 1 | 10 / 15 | 30 / 40 |
| review blocks once | 2 / 2 | 2 / 1 | 30 / 35 | 70 / 60 |
| review and real test fail one revision | 2 / 3 | 2 / 2 | 30 / 60 | 70 / 110 |
| only the real test fails | 2 / 2 | 2 / 2 | 30 / 40 | 70 / 90 |
| review blocks twice | 3 / 3 | 3 / 1 | 50 / 55 | 110 / 80 |

With R for a review and T for a real test:

- Time: deferring costs min(R, T) on a clean build. After b blocked rounds in which the test would have passed, it saves
  time only when T > R × (b + 1) / b (twice the review for one blocked round).
- Tester runs: deferring saves one for each such blocked round. This is its one clear gain.
- Extra rounds: when the test also fails on a blocked revision, the failure is found late. That is one more repair out of
  `maxRounds`, and more time at any T.
- Coverage: both orders end with each case passed on the READY head, or kept from an earlier head because no later repair
  was judged able to change it (a docs- or test-only one, for example). The UI and UX reviewers wait for the tester's
  screenshots, so deferring would also hold them back or let them judge blind.
- State: the engine never re-runs a `not-run` case. Deferral would need its own state; recording a deferred case as
  `not-run` would drop it from later rounds.

Not modelled: later rounds are follow-up reviews and may re-run fewer cases, so R and T are not equal across rounds; a
repair that touches only docs or tests keeps a passed case, and then today's order runs the tester no more often than
deferral would; UI and UX reviewers add time after the tester.

## Decision

Keep review and real testing concurrent. Deferral is slower on a clean build, can add a repair round, and needs a new case
state. Its saving depends on how often reviews block and how long tests take, and neither has been measured.

Look again only if the measurement below shows that, in most builds, T is more than twice R, reviews block while the test
would pass, and the test rarely fails on those same revisions.

## Measurement plan

Take ten comparable builds before and ten after: same repository, models and checks, specs with a similar number of criteria
and real-test cases. For each run record:

| Measure | Where |
|---|---|
| Elapsed time | `ready.at` minus the `startedAt` of the first `implementer` agent, both from `ardhan status <RUN> --json` (pauses included, planning not). Not the time `ardhan status` prints: every resume restarts it |
| Repair attempts | `repairer` agents in `ardhan status <RUN> --json` |
| Failed tester attempts | lines with `tester did not answer (` in `<ARDHAN_HOME>/logs/<RUN>.log` |
| New tokens | the `tokens:` line of `ardhan status <RUN>` |
| Missed defects | real defects found after READY: the main chat's check, a `resume --note`, the MR review (count by hand) |

Report the median and the range of each, and how many builds used a second tester or repairer. Ten builds show a direction,
not a proof. No saving is claimed until they are measured.
