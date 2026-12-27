# Working in a public repository

This repository is both the one Ardhan is developed in and the public one. Whatever is pushed, a draft branch included, can be read by anyone at once.

## What must stay out

| # | Rule | Kept by |
|---|---|---|
| 1 | The user's own rules, projects and decisions | they live in `~/.ardhan/private/preferences.md`, which the skills read when it exists |
| 2 | Names of clients, colleagues and company hosts, home paths, access tokens | `test/publishable.test.mjs`, with the names in `~/.ardhan/private/terms.txt` |
| 3 | The owner's identity in a commit made without a git identity | `osIdentity` in `src/proc.js` |
| 4 | Private data in a self-fix (`"selfImprove": true`), which is pushed to `main` with no human read | `src/private.js`: see `reference.md`, "Self-improvement" |

`terms.txt` is the weak point: a name that is not in it can pass. Add each new client, colleague and host the day it first comes up.

The test reads files only. A commit message, a PR description and the spec Ardhan puts in it are yours to read before they go out.

## Once per clone

Refuse a push while a file breaks rule 2:

```bash
printf '#!/bin/sh\nexec node --test test/publishable.test.mjs\n' > "$(git rev-parse --git-common-dir)/hooks/pre-push"
chmod +x "$(git rev-parse --git-common-dir)/hooks/pre-push"
```

Without `~/.ardhan/private/terms.txt` the name check is skipped, so copy that file to each device you push from.

Ardhan's earlier private repository is an archive. Never add it as a remote here or fetch from it: a push could then carry its history.
