# Token usage of Ardhan runs: investigate, then plan savings

Use when the user asks where Ardhan's tokens go, why a run "cost" so much, or for a plan to cut usage. Investigate and report first; change nothing until asked.

## 1. Read the right numbers

- When `src/usage.js` exists in the checkout, start with `ardhan usage [--days N] [--json]`: new / cached / output / calls / agents by project, role and `provider/model`, the repair-round share and the date range, summed from per-agent tokens with `tokenSummary` (`new = input - cacheRead + output`). Without it, compute by hand as below.
- Source: `~/.ardhan/runs/*.json`. Sum the per-agent `agents[].tokens` (`input`, `output`, `cacheRead`, `cacheWrite`), not the run-level `usage`: the run level drops cache writes and its `byModel` mixes input and output.
- Check what `input` means before adding anything up. Print, per provider, how many agents have `input >= cacheRead + cacheWrite`. When all do, `input` is the whole prompt with cache inside it, and uncached input is `input - cacheRead - cacheWrite`. The meaning is set per backend program in `parseResult` (`src/cli-agents.js`), so read that function when a run used another backend.
- A board or `follow` figure built from `input + output` is mostly cache reads. Always report cache reads apart from new tokens (uncached input, cache writes, output), or the user reads a cached prompt as real spend.
- Tokens only, never a dollar figure (subscriptions). How a subscription weighs cache reads against new input is not known from the run data: say so instead of guessing a quota share.
- Print the first and last run date next to the totals. Run records are deleted by nothing, so the range is the real coverage.
- Run records leave out the Orca needs-you chats (the Hermes chat opened at READY and again at the ship preview, which does the real test). They can cost as much as the runs themselves. Sum them from `~/.hermes/logs/agent.log`; recipe in `references/run-audit-and-benchmark.md`, section 3. Say in every token report whether they are included.

## 2. Cuts that explain the total

One script, grouped by: provider, `provider/model`, project (repo folder name), run kind, role, run outcome, agent status, day; then the top runs and their share.

Then the loop cost, from each unit's `history` (the run and every `tasks[]` entry):
- Which kind of item opened each repair round: fingerprints starting `check:` (failing checks) against `review:`, `cross:`, `ac:` (reviewer). MINOR findings never become items (`findingsToItems`), so count rounds by `items`, not by `findings`.
- `noop: true` rounds (the repair changed nothing), split by the item kinds they carried.
- Later rounds that raised an item no earlier round had, against rounds that only repeated items.
- First review against later reviews per unit: calls, median and sum. A later review costing as much as a first one means the reviewer re-reads the whole change.
- Cross-check yield before proposing a higher bar: per size bucket (`levelOf` on the run's `files`), runs with at least one `cross:` item, distinct `cross:` against `review:` items, and how many rounds carrying a `cross:` item were no-op. `files` values are `{lines: N}` objects: map them to numbers first, or `levelOf` returns a string and every run lands in one bucket. MR-review runs keep findings in the review draft, not in `history`, so a zero there means not measured.
- Chats outside the runs: all `API call` lines in `agent.log*` minus the run records gives the main-chat total; needs-you chats are the sessions that start within 3 minutes after a brief file's `stageAt`. Report average and peak prompt per call of the largest sessions: a long chat near the compression threshold can outweigh every run.
- Implementer sessions above a few million prompt tokens, with whether the run had `tasks`. Do not recommend splitting into team tasks on this alone: task sessions grow large too, and every task adds a review.

## 3. Trace the mechanism before proposing a change

Read the code that produces each expensive pattern, because several savings already exist:
- The review brief (`reviewPrompt` in `src/briefs.js`) and the review step of the unit loop in `src/engine.js`: what a round-2 reviewer is told about round 1.
- The no-op branch in `src/engine.js`: it already re-runs checks once, takes one second look, then climbs the ladder. Propose only what is left after that.
- The cross-check rule (`wantsCrossCheck`, the second-look condition).

## 4. Measure the per-call base prompt

Every role agent re-sends its system prompt on each model call, so the fixed part multiplies by the call count. Measure it with a one-word prompt on the cheapest model, using the same argv shape as `buildCommand` (`src/cli-agents.js`), run from a scratch folder:

```
echo 'Reply with the single word: ok' | hermes --usage-file <scratch>/u.json chat --query-file - --oneshot \
  --format stream-json --provider anthropic -m <cheapest model> --reasoning low --accept-hooks -t file,terminal
```

Run it once per variant, one after another (the terminal tool refuses `&`): the read-only toolset, the writing toolset (`-t file,terminal,todo,skills --yolo`), and each again with `--ignore-rules`. Read `input_tokens` from each usage file. `--ignore-rules` drops the user's memory, SOUL.md and rule files from the prompt; `--ignore-user-config` and `--safe-mode` would also drop the model settings, plugins and hooks the agents need, so they are not candidates. Tell the user how many probe calls you spent.

The gap between the plain call and the `--ignore-rules` call is mostly the size of the user's memory. Read the memory size against its budget before quoting the gap as the flag's saving: an over-budget memory inflates it several times over, and pruning the memory (the `hermes-agent` skill, its profiles reference) gives most of that saving to every session, not only to role agents. Measure again after any memory change, and correct a spec that still quotes the old gap before the user approves or ships it.

A run's own agents execute the checkout's code from when it started, so the run that adds a meter field does not record it for itself; the first real values come from the next run.

Only runs executed with the token meter store `calls` per agent (older records read as 0). Before that, a per-call saving cannot be turned into a percentage: say so, and compare only runs that have `calls`.

## 5. The plan the user wants

- Order: the meter first (honest numbers plus a repeatable report), then the measured low-risk change, then the larger behaviour change. Each later step is judged with the meter, so promise no percentage before it exists.
- One spec per step in `~/.ardhan/specs/`, sized for one implementer session, each runnable with `ardhan plan --spec-file`. The user may run them with another model or with Ardhan, so each spec stands alone: the evidence numbers with their date range, exact files and functions, the tests that prove each AC, and the quality trade-off under Risks.
- State the quality cost of every saving in the reply as well (for example: a scoped later review no longer finds a bug the first review missed in untouched code).
- A lever with weak evidence gets no spec: name it, say what data would decide it, and which step produces that data.
- Name the non-code lever too when the data shows it (for example most tokens going to the harness building itself in large multi-phase goals).
- Reply shape: next action first, one table of the specs (file, what it does, evidence), the trade-offs, then numbered decisions with a one-line reply format.

## 6. Running the steps and judging each one

- Run one step at a time: plan it from its spec file, show the stored spec, start on the yes, real-test at READY, ship and merge, then plan the next. The next run must build on the merged step, because the executor and the run's agents use the checkout's code.
- Before planning a step, re-read its spec against what changed since it was written (an earlier step, a memory prune, a config change). When a quoted measurement is stale, say so before the approval question and offer a re-plan; the MR description copies the Goal.
- At each READY, measure the step's own claim on real processes (the base-prompt probe for an agent flag; one real reviewer call for a review-brief change, compared with the run's own recorded later-round review; recipes in SKILL.md under the dogfood loop). Report the measured number even when it is much smaller than the spec promised, and say whether the step is still worth shipping and why.
- State the size honestly in the ship question: per-call saving times the run's recorded `calls`, as a share of that run's prompt tokens.
- A MINOR finding the reviewers left that breaks the step's own intent on another path (a second prompt builder that lost the same context) is worth one `resume --note` round before shipping: offer "fix first" next to "ship it", with the extra minutes.
- After the last step, the proof is `ardhan usage` over the runs made since, compared with the earlier window by repair-round share and by first versus later review cost. Until enough runs exist, quote only the single-sample probes and label them so.

## 7. Savings already built (check before proposing them again)

- Hermes role agents start with `--ignore-rules` (`buildCommand` in `src/cli-agents.js`). The repo's rule files reach an agent only through the `repoRules` line exported from `src/briefs.js`: put that line in every new agent prompt, or the agent ignores AGENTS.md.
- Review rounds after the first are follow-ups (`reviewMode` in `src/engine.js`): the open items plus `git diff <reviewedHead>..HEAD`. A repair of `bigDiffLines` (150) lines or more, a risky path, a renamed-away risky file or uncommitted tracked edits falls back to a full review. Read the run log line `follow-up review: repair since <sha>` or `full review: <reason>` before judging what a later review covered.
- A second look after a no-op repair repeats the cross-check only when a `cross:` item is open.
- Not built, with the user's decisions so far: splitting big implementer sessions (waiting for `calls` data).
