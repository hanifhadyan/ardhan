Sources: caveman skills/safe-refactor (Apache-2.0), shortened.

# Safe refactor

Define the behavior you must keep, and get its proof running before any structural edit.

- Keep feature changes out of the refactor.
- Move one ownership boundary at a time.
- Keep public interfaces, failure behavior, ordering and compatibility unless the spec scopes a change.
- Keep every intermediate state buildable and testable.
- No new dependency or config without a correctness need.
- Update every caller, import, export and doc line the move touches.

Run the same proof after the change. Stop when behavior matches and the requested structure exists.
