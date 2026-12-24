Sources: ECC skills/golang-patterns @ 4adeee67 (MIT), merged and shortened.

# Go

Read `go.mod` (Go version, module path, dependencies), the package layout and a neighbouring file first. Repo conventions beat the advice below.

Design:
- Small cohesive packages, concrete types, standard library first, useful zero values. No `util`, `common` or `helpers` packages. Respect `internal`.
- Define an interface at the consumer, for behavior the consumer needs. Do not wrap a single implementation "for testability". Accept interfaces, return concrete types.
- Return a value, not a pointer, unless the value is mutated through the reference, wraps a shared resource (pool, mutex, large buffer), or `nil` is a real state.
- No mutable package globals, no `init` that does network or database work. Inject dependencies. No functional options until optional parameters are many.
- New dependency only when the standard library cannot do it.

Errors:
- Handle every error. Wrap with short operation context and `%w`. Check with `errors.Is` and `errors.As`, never by string.
- Sentinel or typed errors only for conditions callers branch on. Do not leak storage or transport errors through a public API.
- Panic only for broken programmer invariants. Do not log and also return the same error at every layer.
- Close and flush errors count. Keep the first failure.

Context and I/O:
- `context.Context` is the first parameter for request-scoped or cancellable work. Never store it in a struct, pass nil, or swap it for `context.Background()` mid-chain.
- Pass it to HTTP, database, queue and blocking calls. Set client and server timeouts. Limit request body size. Check the HTTP status before reading the body. Close bodies.
- Parameterized queries only. Run processes with an argument array, never a shell string.
- Bound concurrency, input size, retries and decompression.

Concurrency:
- Before `go f()`, name its owner, stop condition, cancellation, error path and wait path. No fire-and-forget in request handlers.
- Only the sender closes a channel. Buffering does not fix a missing lifecycle.
- Guard shared state with a mutex or stop sharing it. Small lock scope, never copy a value that holds a mutex, no unknown callbacks under a lock.
- Check loop-variable capture against the Go version in `go.mod`. Use `errgroup` only if the project already depends on it.

Data and APIs:
- Make nil versus empty slice or map intentional where JSON output depends on it.
- Keep exported API small. Public packages stay backward compatible.
- Validate config at startup and never log secrets.

Tests:
- Table-driven subtests with names that say the case. Deterministic fixtures, `t.TempDir`, `t.Cleanup`, `httptest`. No sleeps: use channels, an injected clock, or a bounded wait.
- Mock external boundaries only.
- Changed concurrent code needs `go test -race`.

Checks: `gofmt`, `go vet ./...`, the configured linter. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead. Do not run `go mod tidy` for unrelated churn.

Avoid: ignored errors, goroutines nobody joins, `sync.Pool` or reflection without a measurement, interfaces next to their only provider.
