Sources: ECC skills/search-first (MIT), merged with the local search-first copy, shortened.

# Search first

Look before you write. Repo rule files and local conventions win over this text.

Before editing:
- Find the target files from the goal and repo layout.
- Search for the behavior, symbol, endpoint, type or error text: definitions and usages, including tests, fixtures, config, generated types, migrations and docs.
- Read the target file with its imports, callers, tests and the nearest similar code.
- Read the dependency manifest before using a package. Confirm it is declared and used, not just present in node_modules.
- Find the real test, lint and type-check commands in package scripts or config. If none exist, say so; do not invent one.

Reuse in this order:
1. Existing project code and the pattern already used for this problem.
2. Standard library.
3. Native platform or framework feature (database constraint, HTML, CSS).
4. An installed dependency, used the way the project already uses it.
5. A new package, chosen on purpose (maintained, licence fits), never the first search hit.
6. New custom code, only when the rest do not fit.

Do not assume a library exists because it is well known. Do not wrap a library until its benefit is gone. Do not add a large package for a few lines.

Start narrow: a named file, symbol or folder. Widen only when the answer is missing. If a search channel was unavailable, say so; "nothing found" is not "nothing exists".

Establish before deciding: current behavior versus wanted behavior, the smallest surface affected, the conventions to keep, and whether a test already covers it. Edit the existing implementation rather than adding a parallel one.
