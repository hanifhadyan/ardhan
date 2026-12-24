# Real test for a backend API change (Go + Postgres, Swagger screenshots)

Use at READY of a backend run when the change is HTTP endpoints, a background job or a migration. Pair with
`real-test-web-ui.md` (sibling checks, report shape, re-test after new commits).

## 0. Before you start

- Sibling check (real-test-web-ui.md step 0): `ls -t ~/.ardhan/briefs | grep <RUN>`, `ps` for `./app`/vite, scratch
  folders `rt*-<run>`. A web run's chat often runs THIS backend's head on its own ports at the same time.
- Reuse earlier working setup commands from `~/.hermes/state.db` (read-only, `?mode=ro`): rows whose `tool_calls`
  mention an earlier `rt-*` scratch folder for the same repo. Secrets there are masked: regenerate them.
- Compare `git rev-parse HEAD` of the run worktree with `run.ready.head` at start and before ship-preview.

## 1. Stack (nothing written to the run worktree)

1. `git -C <worktree> archive <ready.head> | tar -x -C $RT/be`; build `go build -buildvcs=false -o $RT/app ./cmd/app`
   (an extracted tree has no `.git`).
2. Throwaway DB: `docker run -d --name ardhan-rt-<run>-pg -e POSTGRES_PASSWORD=$(openssl rand -hex 16) ...
   -p 127.0.0.1:<free port>:5432 postgres:16-alpine`. Generated env in `$RT/env.sh` (both `DATABASE_URL` and the
   `PG_*` vars, `APP_ENV=dev`, free `HTTP_PORT`, matching `BE_URL`). Pick ports no sibling uses (`ss -ltn`).
3. Migrations with goose bookkeeping, so a live down/up is possible: put a 30-line runner in the EXTRACTED tree
   (`$RT/be/cmd/rtmigrate/main.go`: `sql.Open("pgx", DATABASE_URL)`, `goose.SetDialect("postgres")`,
   `goose.Up` / `goose.DownTo(db, dir, N)`, print `goose.GetDBVersion`). It uses the repo's own goose version.
4. Data: the repo's own seed command, then shape it in ONE transaction. Trimming per day keeps the job's real input:
   `DELETE FROM t USING (SELECT id, row_number() OVER (PARTITION BY day ORDER BY id) rn FROM t WHERE <days>) x
   WHERE t.id = x.id AND x.rn > N`.
5. Admin session: insert allow-list + session row (`token_hash = sha256(convert_to('<token>','UTF8'))`, check the
   backend's HashToken) and label it "seeded session, no IdP sign-in" in the report.
6. Start the app in the background; its startup job writes the derived rows.

## 2. Proofs that beat spot checks

- SQL oracle: compute every derived row independently in SQL (e.g. per period: sum of the daily totals, rounded)
  and LEFT JOIN the stored rows. Report periods checked, mismatches, closed periods missing, and any row for an open
  period. One query covers hundreds of periods; curl then only needs the edge cases.
- curl matrix in a scratch `probe.py` saving `ev-<tag>.json`: default (no param), mid-period date resolving to the
  period start, each rule-driven state (ok / too few rows), cross-boundary period, before-first-data 404, current-period 404,
  future 404, malformed 400, no/bad cookie 401, and the unchanged sibling endpoint.
- Re-run / concurrency: delete the derived rows, start TWO app instances at once on the same DB (second on another
  port), then `count(*) = count(distinct key)`, oracle again, and the curl matrix identical to the first run.
- Determinism: md5 of row CONTENT (exclude `created_at`) before and after a rebuild must match.
- Guards: UPDATE rejected by the immutability trigger; misaligned keys rejected by CHECKs; a hand-inserted row for the
  open period still answers 404 (label it hand-inserted, delete it after).
- Live migration: `rtmigrate down-to <N-1>` then `up`: kept rows' content md5 unchanged, only the new kinds deleted,
  the old CHECK back (`pg_get_constraintdef`). Restart the app to rebuild, compare md5.
- Integration suite: `CREATE DATABASE rt_it` in the same container, then `go vet ./...` and `go test -count=1 ./...`
  with `PG_DB`/`DATABASE_URL` pointing at it; count `--- PASS`/`--- FAIL` in `-v` output for the integration
  package. This closes a reviewer's "integration suite not run" gap; correct that reviewer-guide line in chat.
- Clock boundaries (midnight, grace) and roles the DB cannot hold (403) are not reachable live: name the integration
  tests that cover them under "Not covered live".

## 3. Swagger UI screenshots (the required proof images)

- Use a named browser session (`session="rt-<run>"`) so sibling chats' tabs are untouched.
- Set the session cookie (`Network.setCookie`, domain `localhost`, httpOnly) at the START of every browser call,
  after `ensure_real_tab()`: a reconnect drops it and every request silently turns 401.
- Start the backend with `ERROR_INCLUDE_STACK_TRACE=false ERROR_INCLUDE_DETAILS=false` for the shots: dev defaults put
  a stack trace with local home paths into every 4xx body.
- Per case: reload `/swagger/index.html`, click the op's `.opblock-summary-control`, `.try-out__btn`, then fill the
  date with a real mouse click on `.parameters input` and `Input.dispatchKeyEvent` per character; click `.execute`.
  Swagger often drops the typed value on re-render, so retry the whole case until `.request-url pre` ends with
  `date=<value>` (usually 0-3 retries). A JS value setter alone does not stick.
- Read status from `.live-responses-table tbody .response-col_status` and body from
  `.response-col_description pre`; save them to JSON next to the PNG; scroll `.request-url` to the top before the shot.
- Run 3-4 cases per call and write the JSON after each case: the browser socket can drop mid-batch.
- 401 shot last: `Network.clearBrowserCookies`, then the case.

## 4. Teardown

- Kill only your own processes: sibling stacks run the same `./app` name, and `pkill -f $PWD/app` does not match a
  relative `./app`. Select by cwd: `for p in $(pgrep -f '^\./app'); do [ "$(readlink /proc/$p/cwd)" = "$RT" ] && kill $p; done`.
- `docker rm -f` the container, delete `env.sh`, token file, binaries and the extracted tree; `ss -ltn` for the ports.
- Report (`report.html`, PIL JPEG q72, max 1100 px, under ~1 MB): header (head sha, how it ran, seeded parts), API
  change table, data-check bullets, curl matrix in `<details>`, one Swagger shot per step with PASS line, Not covered
  live. Keep it local; upload to the MR only after the user's yes.
