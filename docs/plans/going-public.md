# Release: publish agent-ardhan as a public repository

Status: the tree is ready. Not published: steps 1 to 4 below are the owner's and are not done. The working repository
stays private; the public one gets snapshots of its tree and never its history.

## What the tree guarantees

| # | Rule | Kept by |
|---|---|---|
| 1 | The user's own rules, projects and decisions are not in this repository | they live in `~/.ardhan/private/preferences.md`, which the skills read when it exists |
| 2 | No name of the owner, a client, a colleague or a company host; no home path; no access token | `test/publishable.test.mjs`, with the names in `~/.ardhan/private/terms.txt` |
| 3 | A commit without a git identity names the operating-system user, not the owner | `osIdentity` in `src/proc.js` |
| 4 | No company host is trusted by default | a self-hosted Plane host must be in `tracker.hosts` |
| 5 | Ardhan does not change or push its own code unless the user turned that on | `"selfImprove": true` in `~/.ardhan/config.json` |
| 6 | Bundled skill texts carry their licence and notice | `skills/run/THIRD_PARTY_NOTICES.md` |

`ardhan install` never applied the owner's persona: it links only the CLI, the hooks and three skills, and role agents
start with `--ignore-rules`, so `SOUL.md`, memory and `USER.md` do not reach them.

## Publish

1. Get the sign-off your company asks for (infosec), when any of this work was done for or at a company.
2. On a clean, up-to-date `main`, on a device that has `~/.ardhan/private/terms.txt`: run `npm test` and check that
   "no file names the owner, a client or a company host" passed and was not skipped. Then scan the tree for secrets:
   `git archive HEAD | tar -x -C <empty folder>` and `gitleaks dir <that folder>`.
3. Replace `<owner>` in the clone URL (`README.md`, `docs/reference.md`) by the account that will hold the public repository.
4. Create an empty public repository, then push one commit that holds the tree and no parent. Use an e-mail address
   you want to be public (GitHub's `noreply` address):

   ```bash
   git remote add public <public repository URL>
   git config user.email                      # the address the commit below would publish
   sha=$(git -c user.email=<public e-mail> commit-tree 'HEAD^{tree}' -m "Ardhan: first public release")
   git log --oneline "$sha"                    # must print exactly one line
   git push public "$sha:refs/heads/main"
   ```

Never run `git push public main`, `--all`, `--tags` or `--mirror`: each one publishes the private history.

## Later releases

Repeat step 2, then add one commit on top of the public branch:

```bash
git fetch public
sha=$(git -c user.email=<public e-mail> commit-tree 'HEAD^{tree}' -p public/main -m "<what changed>")
git push public "$sha:refs/heads/main"
```
