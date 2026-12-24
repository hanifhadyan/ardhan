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
- Out of scope until asked: an OS sandbox, semgrep/gitleaks/npm audit or any new dependency.

## Pitfalls

- Read a key that weakens security (install scripts, skipping a check) from the home settings file only: the repo's `.ardhan/project.json` comes from the repo under review, so a hostile MR could switch the protection off for itself.
- `redact` alone is the wrong secret detector for a diff: it flags env reads (`password = process.env.X`, `token = req.headers.authorization`) and misses a bare `'sk_live_…'` literal. A diff rule needs a quoted literal that `redact` changes, or a fixed provider prefix (`sk_live_`, `ghp_`, `AKIA`, `xox[bp]-`, `BEGIN … PRIVATE KEY`), with test and fixture paths exempt.
- Code that clears a saved security hit (a re-check on resume, a corrected rule) must only ever drop hits, never replace the open list with a fresh scan. Three rules, each with its own test:
  1. Drop a hit only when the check finished. Any "not checked" note (registry offline) keeps every saved hit, because an empty result then means unknown, not clean.
  2. Scan from the earliest base the hit can come from (`worktree.firstBase ?? baseCommit`). A continued run's hit can sit on an earlier phase's code, and a scan from the current base misses it and drops a real secret.
  3. A hit the check still gives stays open and goes to the repair ladder. The full gate still runs again before the review.
- Env scrubbing does not stop a process reading `~/.config/gh` or other files on disk. Say so as a known limit, never as full protection.
- When answering "are we secure against current breaches", map each real breach class (open RLS/IDOR, install-script worms, CI workflow injection, hallucinated packages, hard-coded or client-bundle secrets, AI CLIs abused by malware) to the gate that stops it, with a cited source per breach and "no" where nothing does.
