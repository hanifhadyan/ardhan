Sources: ECC agents/silent-failure-hunter.md, agents/pr-test-analyzer.md and commands/orch-review.md (MIT), merged and shortened; evidence rules rewritten; bug classes from getsentry/skills skills/find-bugs (Apache-2.0, pinned a582c51ee29d0f35e6ac321340796f77d43da733).

# Review lenses

Read the changed code, then look through each lens. Report only what applies.

1. Does it do what was asked? Trace each criterion to code and to a test. An unmet criterion is a finding.
2. Silent failures. Look for:
   - an empty catch, or an error turned into null or an empty list with no context;
   - a default or fallback such as .catch(() => []) that hides a real failure;
   - a log with no context, or log-and-forget where the caller needed the error;
   - a lost stack, a generic rethrow, an unawaited promise;
   - no timeout or error handling around network, file or database work, and no rollback around multi-step writes.
3. Tests. Map each changed function to its test.
   - Is a new path, edge case or error path untested?
   - Does an assertion check behavior, or only that nothing threw?
   - Is a test flaky (real clock, order, network) or too coupled to the implementation?
   - Would the test fail if the change were reverted?
4. Reach. Are all callers, exports, fixtures, docs and sibling code paths updated? Two paths that should agree (mock and real, old and new) must return the same shape.
5. Bug classes. Look for each in the changed paths:
   - TOCTOU and read-then-write without a lock, transaction or unique constraint (two requests can both pass the check);
   - unbounded loops, queries, uploads and pagination (no cap on size, count or page size);
   - state-machine violations (a transition allowed from a state that should refuse it);
   - numeric overflow, rounding and negative or huge values.
6. Compatibility. Is a public API, file format, stored data or CLI output changed without a migration or a test?
7. Risky construct where a safer owner exists. A construct that does damage when copied (a `useEffect` fetch, `dangerouslySetInnerHTML`, `eval`, SQL or shell built from strings, `@ts-ignore`) while the repo has its own rule or helper. The finding names that owner. For `useEffect`, see `stack/react.md`. Default: a criterion or the spec that asks for the construct wins.
8. Comments. A comment that narrates or restates the code, or only repeats the signature, is a finding. A comment for a reason the code cannot show (why, a limit, a trap) stays. Default: a criterion or the spec wins.
9. Duplicated logic. The same logic written twice, or a copy of a helper the repo has. The finding names the existing function, or the place to extract a shared one. Default: a criterion or the spec wins.
10. Lost rules. A check, limit, default or order that a deleted line kept, gone without a reason, is a finding.
11. Config claims. Before calling a setting wrong, `git grep` it in every env, container, CI and deploy file.

A finding blocks only with evidence: file and line, the input or sequence that breaks it, and what goes wrong. If you cannot show that, say you could not verify it and do not block on it. For each finding give location, the issue, its impact and the smallest fix. The brief sets the severity scale and what blocks.

Judge the repair, not the whole file, when the brief says it is a follow-up. Say what you checked, not only what you found.
