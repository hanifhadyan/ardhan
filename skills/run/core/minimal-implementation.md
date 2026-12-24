Sources: new (local minimal-implementation copy; no upstream found).

# Minimal implementation

Take the first option that works:
1. Add no code when the behavior exists or config or deletion gets it.
2. Standard library.
3. Native platform feature: HTML, CSS, database constraint, framework primitive.
4. An installed dependency, used as the project already uses it.
5. The least new code.

Keep the diff small:
- Fewest files and public interfaces. A direct edit beats a new layer.
- No speculative options, flags, config, factories, one-implementation interfaces or scaffolding for later.
- Reuse the repo's naming, error handling, validation, logging and test patterns.
- No dependency for a few safe lines.
- Refactor only when it enables the change, removes proven duplication or extracts a shared helper for logic you would otherwise copy. Keep unrelated cleanup out of a functional change.
- Delete dead branches and unused imports only when safe and in scope.

Reuse before you write:
- Search for a helper that already does it and call it. Do not copy its logic.
- A second copy of the same logic is the signal to extract one helper and call it from both places.

Comments:
- Write a comment only for a reason the reader cannot get from the code: why, a limit, a trap. Do not narrate or restate the code.
- Keep the repo's doc-comment convention (JSDoc, docstrings, godoc).

Risky constructs. Some constructs do damage when copied: a `useEffect` fetch, `dangerouslySetInnerHTML`, `eval`, SQL or shell built from strings, `@ts-ignore`, an empty `catch`. This is a default: a criterion or the spec that asks for one wins.
- (a) Find the repo's own rule for it: lint config, docs, a neighbouring file. For `useEffect`, see `stack/react.md`.
- (b) Use the safer owner the project already has (a query library, a sanitiser, a typed wrapper).
- (c) With no owner, use the construct once, behind one helper.
- Test it: what breaks when this is repeated in fifty places?

Never cut:
- Input validation at trust boundaries.
- Authentication and authorization checks.
- Error handling that prevents data loss or hides failures.
- Accessibility.
- Anything the spec asks for.

Update every caller, test and fixture your change breaks. Smallest means fewest moving parts, not unfinished work.
