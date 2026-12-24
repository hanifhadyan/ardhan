Sources: ECC skills/database-migrations @ 4adeee67 (MIT); supabase/agent-skills skills/supabase-postgres-best-practices @ c9be0e93 (MIT). Merged and shortened.

# SQL and migrations

Read the migration tool, the database engine and version, and the last few migrations and schema before editing. Engine syntax below is Postgres unless the repo says otherwise. Confirm the engine first.

Migration rules:
- Every production schema change is a migration made with the repo's own tool and naming. Review the generated SQL: ORM output does not prove safe locking or data preservation.
- Never edit a migration that is already deployed to a shared environment. Add a new one.
- Never run a production migration or destructive command unless the user asked.
- Never put secrets or production data in migration source. Frozen migrations must not import current model code when the framework has a historical schema API.
- Schema-push and reset commands are not production migrations.

Expand and contract, when old and new app versions overlap:
1. Add compatible schema: nullable column, new table, constraint not yet validated.
2. Ship code that works with both states.
3. Backfill in bounded batches.
4. Check counts and invariants.
5. Switch reads, stop old writes.
6. Make the column required or drop the old schema in a later release.
A direct rename, retype or drop breaks any binary still reading the old schema.

Lock safety:
- Before adding a default, `NOT NULL`, foreign key, unique constraint or index, find out whether the engine rewrites or scans the table and which lock it takes.
- Large live table: `create index concurrently` (cannot run inside a transaction). Add a constraint as `not valid`, repair data, then `validate constraint`. Remove duplicates before a unique constraint.
- `add constraint if not exists` is not valid Postgres. Use a `do $$` block that checks `pg_constraint`.
- Keep transactions short. Call external APIs outside them. Set `statement_timeout` and `lock_timeout` for DDL.
- Backfills: bounded batches, keyset iteration (no big OFFSET), resumable, idempotent, throttled. Never one huge transaction, never DDL and a big backfill in the same transaction.

Rollback: prefer a roll-forward fix. A `down` migration is only worth keeping when it is safe. Say so when a change loses data. Define the backup and the point of no return before destructive work.

Schema and query rules (Postgres):
- Index every foreign key column and every column used in frequent `WHERE` or `JOIN`. Postgres does not index foreign keys for you. Use partial, composite or covering indexes where the query shape fits.
- Types: `bigint generated always as identity` (or UUIDv7) for keys, `text` over `varchar(n)`, `timestamptz`, `numeric` for money, `boolean`, `jsonb`. Lowercase snake_case identifiers.
- Paginate with keyset (`where id > $last order by id limit n`), with a unique tie-breaker in the order.
- No N+1: join or batch (`where id = any($1)`). Batch inserts, upsert with `on conflict`.
- Row level security for tenant data: enable it and write policies per role. Wrap per-row functions as `(select auth.uid())` so they run once. Index the policy columns. A `security definer` function needs `set search_path = ''`, an explicit identity check and `execute` revoked from roles that must not call it. Grant least privilege.
- Profile with plain `explain` first. `explain analyze` executes the statement, including `insert`, `update`, `delete` and functions with side effects: use it for those only on a disposable database, or inside a transaction you roll back. It is safe on a `select` that has no side effects.

Avoid: required column added with no population plan, drop before every reader stopped selecting it, blocking index on a hot table, claiming rollback safety for a lossy change, testing only on an empty database.

Check: the migration from the previous schema with realistic rows, and on a clean database from all migrations, on a disposable database only. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead. Check lock time, constraint validity, row counts and old-app compatibility. Name any check that needs staging or production-size data and was not run.
