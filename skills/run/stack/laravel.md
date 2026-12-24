Sources: ECC skills/laravel-patterns @ 4adeee67 (MIT), merged and shortened.

# Laravel

Read `composer.json` (Laravel and PHP versions, packages), the route files, the test framework and a neighbouring controller first. Repo conventions beat the advice below.

HTTP boundary:
- Thin controllers, in the project's style. Form Requests or the project's validator for input shape and authorization.
- Never trust route ids, tenant ids, owner, price, role or mass-assigned fields from the client. Never pass `$request->all()` to a model.
- Route-model binding is not authorization. Nested and tenant routes need scoped binding or an ownership check. Policies and gates guard resource actions, middleware guards broad access.
- Return API Resources in the existing envelope. Do not return Eloquent models directly: hidden, appended and relation data can leak. Keep pagination metadata, status codes and error shapes.

Structure: reuse existing actions, services, jobs, events and repositories. No repository or interface layer around Eloquent if the project has none. Put business invariants in the domain layer, not only in validation rules.

Eloquent:
- Declare casts, relations, `$fillable` or `$guarded` and serialization. Mass assignment is a trust boundary.
- No N+1: eager-load only the relations and columns used. Filter in the query before `get()`. Paginate, never load an unbounded collection into memory.
- Global scopes, observers, accessors and model events change queries and writes invisibly. Add one only on purpose, and use query scopes for reusable filters.
- Wrap multi-write invariants in a transaction. Events and jobs dispatched before the transaction ends can see rolled-back or missing rows: use the project's after-end dispatch option.
- Contested updates (balance, stock, one-time state change) need a row lock or optimistic check, not read-then-write.

Jobs and scheduling:
- Slow retryable work goes to the existing queue. Jobs must be safe to run twice (unique job, idempotency key). Set timeout, tries and backoff. Tell permanent from transient failure.
- Do not serialize secrets or big model graphs into a job. Use the existing locks to stop scheduled tasks from overlapping.

Cache and config: cache only with a clear key owner, tenant scope, TTL and invalidation. Never cache authorization results or sensitive data without a safe design. Read `env()` only inside `config/*` files, or cached config breaks the app.

Security: use Laravel's CSRF, escaping, auth, signed URLs, encryption, rate limiting, hashing and parameter binding. Uploads: check size and content type, store under generated names, private by default. No untrusted values in raw SQL, shell commands, raw Blade output, headers or redirects. Block open redirects and path traversal.

Migrations: project naming and style (anonymous classes). Expand and contract for live schemas. Check table size and lock behavior before indexes, defaults, foreign keys or column changes. `down()` cannot bring back lost data.

Tests: PHPUnit or Pest as the repo uses. Cover status and payload, validation, policy denial, tenant isolation, persistence, queued jobs and events. Use existing factories and the configured database reset. Fake only external boundaries or facades.

Avoid: authorization only in a controller or the UI, `env()` in app code, retry-unsafe jobs, scaffolding layers with no domain value.

Checks: the configured formatter (Pint, check mode when read-only), static analysis (Larastan or PHPStan), the affected test suite, and the route and config checks. Never run a migration against a database you were not given for this task. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead.
