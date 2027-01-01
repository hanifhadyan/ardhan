# Ardhan security posture

Use for "is Ardhan covering security?", "make our code secure", and any run that changes a security gate.

## Where each gate lives (check before you claim coverage)

| Gate | Owner | Note |
|---|---|---|
| Risky-diff level (starts the Opus `security-reviewer` and the GPT cross-check) | `DEFAULT_RISKY` + `levelOf` in `src/checks.js` | Originally filename-only (`auth|security|permissions|migrations|payments|billing|secrets|crypto`): routes, webhooks, SQL, manifests and CI slipped past. Extend this one gate; never add a second. |
| Security lens of the code reviewer | `reviewLenses` in `src/briefs.js` | One lens of five, "only when the diff touches it": not a substitute for the specialist. |
| Security checklist the reviewers get | `skills/run/core/security-review.md` | Keep short; link the risk register instead of growing it. |
| Severity gate | `SEVERITY_RUBRIC` in `src/briefs.js` | CRITICAL/MAJOR block READY. |
| Secret redaction | `redact` (`src/proof-report.js`), `redactCommand` (`src/engine.js`) | Reuse for any new secret scan; never print the value. |
| Dependency install | `installCommand` (`src/checks.js`), `installDeps` (`src/engine.js`) | Install scripts are the npm-worm entry point. |
| Env of checks and agents | `src/proc.js` spawn, `src/cli-agents.js` spawn, `testerEnv` | `testerEnv` is the allowlist pattern to reuse. |
| Project settings | `projectConfig` (`src/checks.js`) | Merges `<repo>/.ardhan/project.json` (repo-controlled) and the home file. |

Audit order: grep `security|risky|secret|redact|ignore-scripts|process.env` across `src/`, read the gate rows above, then answer as a table: layer, where (`file:line`), what it does, gaps.

## Decided rules (user)

- Security items are hard rules: a hit is a `sec:` repair item through the normal ladder, not advice.
- Install scripts are off by default (`--ignore-scripts`); only the HOME settings file can turn them on per project.
- Checks, installs and role agents run without forge/cloud tokens; only the engine's own git/gh/glab calls keep them.
- Prefer fixed local checks (milliseconds) over more AI reviewers. A network check (registry lookup) runs only when a manifest changed, has a short timeout, and fails open with "not checked". The user wants the security work to add little time per run.
- `selfImprove` may stay on for a public origin, but only with the private-data guard below. Offer a guard the engine enforces before you recommend switching a wanted feature off.
- Out of scope until asked: an OS sandbox, semgrep/gitleaks/npm audit or any new dependency.

## Private data in a push nobody reads (self-fix)

Check that `src/private.js` exists first: a checkout without it publishes a self-fix unguarded.

1. Trace every way out before you design the guard, not only the final push: the draft branch at the start checkpoint, the PR title and body (they hold the spec), the goal text, commit messages, author addresses, file paths, test files. `publish` in `src/engine.js` sends long before `landFix` does.
2. Close channels before you filter them: a self-fix publishes nothing until it lands, so one check in `landFix` covers everything.
3. Redact the input, refuse the output. Redact the issue before an agent reads it; never strip finished commits, because an edit after the checks ships untested code.
4. Leave run ids out of any text that can be published: an id is built from the project or ticket name.
5. Read every outgoing commit, not the final diff: a name that a later commit removed is still sent. `pushBlocker` skips test files, so it does not cover names there.
6. Fail closed: a missing, empty or invalid `terms.txt`, an unreadable log or a binary file means no push. The reason names the place, never the matched text.
7. Add the project and ticket names from the run records to the listed terms; the hand-kept list misses some. One-word project names are too generic to derive and must be listed.
8. Put the guard and its tests in `LOCKED` (`src/self.js`), or a self-fix can weaken it for the next one.
9. Test one leak per channel, and run the guard read-only on the real records and the branch you want to push. A capped hit list can hide a name behind binary files: scan the text files apart and read image metadata chunks.

Say the limit in the report: it finds listed names and known shapes, not a client described in other words.

## A yes given outside the chat (page button, new channel)

Check for `src/passkey.js` first: where it exists the page takes a yes to a spec, a ship or a resume as a Windows Hello (WebAuthn) signature, and this replaces "approvals stay in chat" for those.

Sort a new page action by what it can start. One that only ends work and keeps the worktree (pause, cancel) needs the same-origin check and one question, no signature: any local program can already run `ardhan stop`. One that starts work or spends tokens (resume) needs the signature, bound to the approved spec sha. Offer no button where the run needs more than a yes (a question to answer, a diverged branch).

1. A plain button or POST route is never an approval. Role agents run on the same machine with the user's rights, so they can send any request, `Origin` header included. Ask for proof an agent cannot make: the user's own chat message, a tap from their Telegram account, or a signature that needs their face, finger or PIN.
2. Guard the enrolment as strictly as the yes. A key the page offers does nothing until the user's own message names its code (`ardhan passkey CODE`, a guarded verb in `src/hook.js` and in the Hermes fallback regex), or an agent adds a key of its own.
3. Bind each challenge to one decision (action, run id, spec sha or preview id), once, for a short time. Check that the run still offers exactly it before the question and again after the signature.
4. Carry the yes out through the same CLI commands as the chat and Telegram (`approve` + `start`, `ship --head --preview`), so no check is copied or skipped.
5. Verify type, challenge, exact origin with its port, the hash of the site name, both the user-present and the user-verified flag, and the signature. One test per refusal.
6. Browsers give keys to `localhost`, not to `127.0.0.1`. Looks saved in the browser belong to one address, so tell the user they do not carry over.
7. Let a button read the run's current decision at click time: `sync` keeps a node while its text is equal, so a captured sha goes stale.

Proof: a throwaway `ARDHAN_HOME` and repository, `exe` entries that name no real program (the start is proven and no model runs), and the browser's `WebAuthn.addVirtualAuthenticator`. Bring the tab to the front and turn on focus emulation first: without focus, key creation fails with `NotAllowedError`, which looks like a page bug. Report as unproven what this cannot show: the real Windows Hello device and a successful ship to a forge.

State the limit: a program that can write `~/.ardhan` can get around every approval, the chat one included.

## Pitfalls

- Read a key that weakens security (install scripts, skipping a check) from the home settings file only: the repo's `.ardhan/project.json` comes from the repo under review, so a hostile MR could switch the protection off for itself.
- `redact` alone is the wrong secret detector for a diff: it flags env reads (`password = process.env.X`, `token = req.headers.authorization`) and misses a bare `'sk_live_…'` literal. A diff rule needs a quoted literal that `redact` changes, or a fixed provider prefix (`sk_live_`, `ghp_`, `AKIA`, `xox[bp]-`, `BEGIN … PRIVATE KEY`), with test and fixture paths exempt.
- Code that clears a saved security hit (a re-check on resume, a corrected rule) must only ever drop hits, never replace the open list with a fresh scan. Three rules, each with its own test:
  1. Drop a hit only when the check finished. Any "not checked" note (registry offline) keeps every saved hit, because an empty result then means unknown, not clean.
  2. Scan from the earliest base the hit can come from (`worktree.firstBase ?? baseCommit`). A continued run's hit can sit on an earlier phase's code, and a scan from the current base misses it and drops a real secret.
  3. A hit the check still gives stays open and goes to the repair ladder. The full gate still runs again before the review.
- Env scrubbing does not stop a process reading `~/.config/gh` or other files on disk. Say so as a known limit, never as full protection.
- When answering "are we secure against current breaches", map each real breach class (open RLS/IDOR, install-script worms, CI workflow injection, hallucinated packages, hard-coded or client-bundle secrets, AI CLIs abused by malware) to the gate that stops it, with a cited source per breach and "no" where nothing does.
