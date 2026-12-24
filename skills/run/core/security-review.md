Sources: ECC skills/security-review (MIT) via the local security-review copy, shortened; bug classes from getsentry/skills skills/find-bugs (Apache-2.0, pinned a582c51ee29d0f35e6ac321340796f77d43da733).

# Security review

Repo auth, secret and data conventions win over this text. Hard rules and their register: docs/security-rules.md (ids SEC-SECRET, SEC-CLIENT-SECRET, SEC-RLS, SEC-CI, SEC-DEP). A `sec:` item names one of them.

Trust boundaries. Treat as untrusted: HTTP input, headers, cookies, webhooks; CLI arguments and env-driven paths; uploads and archives; values other code wrote to a database, cache or queue; third-party responses; any client-sent id, role, price, redirect or ownership claim. Follow each value to where it is used (query, command, path, template, redirect, deserializer, log). A check at the boundary does not make every later use safe.

Authentication and authorization:
- Check identity and the exact resource and action on the server, on every path, including jobs, webhooks and internal calls.
- Re-derive role, tenant and owner from the session, never from client fields. Deny by default.
- Keep 403 versus 404 consistent so existence does not leak.
- JWT: verify signature, expiry, issuer and audience with a fixed algorithm list. Never decode-only, never accept `alg: none`.
- Cookies: `HttpOnly`, `Secure`, `SameSite`. Use the project's CSRF token for state-changing browser requests.
- Row-level policies: every table has RLS on; no `using (true)` except an intended public read.

Injection and output:
- Parameterized queries only. No string-built SQL, NoSQL or LDAP.
- No shell with untrusted strings; use argument arrays and fixed executables.
- No eval and no unsafe deserialization of untrusted data.
- Encode output for its real context: HTML, attribute, URL, JS, shell, template.
- Keep file access inside intended roots. Reject path traversal and zip-slip. Allowlist redirect targets.

Secrets and data:
- Never write secrets, tokens, keys or connection strings to code, logs, errors or responses.
- Redact sensitive fields in logs and telemetry. Collect and return only what the feature needs.
- Client bundle: only public keys behind NEXT_PUBLIC_, VITE_ and similar prefixes. A service or secret key there is a leak.
- Use the project's existing secret storage. Env files stay out of version control.

Bug classes (look for each in every changed path):
- TOCTOU: a check, then a use, with a gap another request can enter. Flag read-then-write without a lock, transaction or unique constraint: balance, stock, quota, "create if missing", one-time tokens.
- Unbounded loops, queries, uploads and pagination: no limit, no page-size cap, no body-size or file-size cap, a loop driven by client input.
- State-machine violations: a transition reachable from a state it should not be (pay a cancelled order, reuse a used token, skip a step).
- Numeric overflow, rounding and sign: money as float, int wrap, a negative or huge quantity.

Abuse and dependencies:
- Auth, reset and costly endpoints need the project's rate limiting; flag it if absent.
- A new dependency must be needed, maintained, licence-compatible and not a typosquat or a name a model invented. Install scripts stay off. No remote code without the project's integrity checks.
- CI: no `pull_request_target` that runs PR code, no `${{ github.event.* }}` text inside `run:`; pin actions; least-privilege tokens.
- LLM feature: model output and retrieved text are untrusted input. No tool call, query or shell built from them unchecked; no secret in a prompt.
- Use TLS. Server-side requests to user-chosen URLs need an allowlist that blocks internal and metadata addresses (SSRF).

Report each finding with the trust boundary, a concrete exploit path, realistic impact and the smallest safe fix. Rank exploitable issues over style. Keep existing security checks intact. When the intended access rule is unclear, ask instead of guessing.
