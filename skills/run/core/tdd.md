Sources: ECC skills/tdd-workflow and skills/ai-regression-testing (MIT), merged and shortened; seam rule from mattpocock/skills skills/engineering/diagnosing-bugs (MIT, pinned d65391149dbb5fe76478e76fa8d5122b2aa5a70e).

# Test first

Use the repo's own runner, fixtures and style. Read package scripts and existing test imports before choosing a command. Skip the ceremony for a cosmetic one-line change.

Loop, one behavior at a time:
1. Name one observable behavior, edge case or regression, at the seam callers use.
2. Find the nearest existing test and copy its style.
3. Write the smallest test that fails for the intended reason.
4. Run it and confirm RED: it ran and failed because the behavior is missing, not because of a broken harness, import or missing dependency. A test never run is not a RED.
5. Write the smallest change that passes. Run the same test: GREEN.
6. Refactor only after GREEN, then run it again.

Test quality:
- Assert behavior through the public interface, not private state or call counts.
- Take expected values from a literal or the spec, not from the code under test.
- Mock only true boundaries (network, clock, filesystem, third-party API). Keep tests deterministic.
- Cover edges and error paths, not only the happy path. More depth for security, money, stored data and public contracts.
- One assertion focus per test, with a name that says what broke.

Blind spots when the same agent writes and reviews code. Self-review repeats the same assumption, so only a test catches these:
- Two code paths (mock and real, flag on and off, old and new) must return the same shape. Test both.
- A new field added to the response but not to the query, select or mapper.
- An error path that leaves stale data or loading state behind.
- An optimistic update with no rollback when the call fails.

Test where bugs were found. Name a regression test after the bug it stops. A regression test goes only at a seam that reproduces the real bug as it occurs at the call site: a test too shallow to replay the chain that triggered it gives false confidence. When no such seam exists, do not write a shallow test; report the missing seam as the finding. Do not chase a coverage number.

Finish by running the real test command and the lint or type check. Report what ran and what passed; never claim a result you did not see.
