Sources: ECC skills/deployment-patterns @ 4adeee67 (MIT), merged and shortened.

# Deploy: Docker, CI, release config

Read the existing CI workflows, Dockerfiles, manifests and release steps first. They beat the advice below. Keep the pipeline's structure, branch protections and approval gates.

Know the release before editing: artifact, environments, trigger, credentials, config, dependencies, migration order, health signal, rollout and rollback. Pick the simplest strategy that fits the risk: rolling when old and new versions can run together, blue-green for fast switch and rollback, canary only with traffic splitting and real metrics, recreate only when downtime is allowed. Add no canary or blue-green machinery without an operational need.

Build and artifacts:
- Build-time and runtime config stay apart. Artifacts are immutable and versioned by source revision. Never `latest` as identity.
- Pin base images and third-party actions as the project's policy says. Install from the lockfile.
- Dockerfile: follow the project's pattern. Multi-stage, minimal runtime image, non-root user, explicit entrypoint that handles signals, `.dockerignore`.
- No credentials in layers, build args, logs or image metadata. Do not download and run unverified scripts.
- Give CI tokens the least scope and the narrowest environment.

Config and secrets:
- Validate required config at startup. Never print values.
- Secrets live in the platform's secret store, referenced from manifests.
- Renaming a config key is a compatibility change: during a rolling deploy both versions read the same config and database.

Health and lifecycle:
- Startup: finished initializing in time. Liveness: stuck for good, restart me. Readiness: safe to send traffic now.
- Liveness stays cheap and does not depend on downstream services, or one brief database outage restarts everything. Readiness may check critical dependencies.
- Health responses do not reveal secrets or infrastructure detail.
- On termination signals: stop taking work, drain requests and jobs, exit inside the grace period. Jobs that can be redelivered must be idempotent.

Overlapping versions: run additive migrations before the code that needs them. Run destructive cleanup after the old version is gone. Never ship a destructive migration and its consumer as one irreversible step. Producers must not emit data older consumers cannot parse.

Rollout: set success metrics and abort thresholds first (errors, latency, saturation, queue lag, health). A smoke test walks a real user path. Rollback needs a known previous artifact, compatible schema and config, and an executable command. If rollback is unsafe after a migration, say so and name the roll-forward fix.

CI: use concurrency groups so production deploys do not overlap. Set job timeouts. Keep logs useful and free of secrets. Never skip lint, tests, scans or validation to get green.

Avoid: root containers without a reason, liveness probes that fail on a database blip, rollback notes that assume deleted data returns, success judged only by CI exit status.

Checks that exist: build, lint, typecheck, manifest or container validation (`docker build`, `actionlint`, `kubectl --dry-run` or similar). Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead. Name any check only possible in staging or production.
