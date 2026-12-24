Sources: obra/superpowers skills/systematic-debugging (MIT) via the Hermes copy (NousResearch/hermes-agent, MIT), cut from 14 KB; caveman skills/investigate-first (Apache-2.0); mattpocock/skills skills/engineering/diagnosing-bugs (MIT, pinned d65391149dbb5fe76478e76fa8d5122b2aa5a70e).

# Debugging

No fix before a root cause. Separate what you observed from what you infer. Show every secret, token and auth header as `<REDACTED>` in commands, output and captured artifacts; quote only the lines that carry the signal.

1. Read the whole error: message, stack, paths, line numbers, codes.
2. Find or name the repro command for the repairer: one command that goes red on this exact symptom and green once fixed. Order to try: an existing test at the right seam; a script or CLI call with fixture input; a replay of a captured payload or log. If none exists, name the command the repairer should add; do not write it. For a flaky bug, repeat the command until it fails often enough to study. No command, no guessing: gather more data.
3. Shrink the repro: vary the command's inputs, not files. Change one argument, flag or input value at a time until changing any one turns it green.
4. Check what changed: git log, git diff, new dependencies, config.
5. Across components, read what enters and leaves each boundary from logs that already exist, or from probes that write nothing, to see where it breaks. If new logging is needed, report where, for the repairer to add; do not add it.
6. Trace the bad value upstream to where it starts. Fix the source, not the symptom.
7. List 3 to 5 hypotheses. Each must predict something testable: if X is the cause, changing or seeing Y does Z. Rank by evidence and by how cheap it is to falsify.
8. Test the top one with the smallest probe, changing one variable at a time. Use read-only probes only: reads, greps, git history, and commands that do not edit tracked files.
9. Compare with similar working code and list every difference.
10. Name the failing test that would prove the bug, and the single root-cause change that fixes it. No "while I'm here" changes and no bundled refactor. Report both; do not apply them.
11. A regression test goes only at a seam that reproduces the real bug as it occurs at the call site (the callers, the chain, the data that triggered it). A shallow test there gives false confidence. If no such seam exists, report the missing seam as the finding; do not name a shallow test instead.
12. Say which existing test or command you ran to confirm the cause, and which wider suite should run after the fix.

Slow or heavy (performance): measure a baseline before you bisect: a timing harness, a profiler, or the query plan. Logs are not the tool for this. Change one thing, measure again, compare with the baseline.

Stop signs: "just try X", several changes at once, a fix before tracing the data, "one more attempt" after two. Go back to step 1.

After 3 hypotheses ruled out, stop guessing. Each theory exposing a new problem elsewhere points to shared state or coupling; report that as the finding.

If you cannot say why it fails, say so. Report cause and proof. Name the exact blocker when you cannot get further.
