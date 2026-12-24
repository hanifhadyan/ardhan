# Real-test recipes: local Supabase + Next/Node API + Orca browser

Working methods for the "Real test after READY" step when the app is a Supabase-backed web/API project (Windows host, git-bash).

## Local Supabase without touching the repo or other projects

- Never run `supabase start` in the repo checkout when its default ports can be blocked or shared. Copy `supabase/` (minus `.temp`, `.branches`, `.env*`) to a scratch workdir, rewrite every `port`/`shadow_port` in the copy's `config.toml` (for example 543xx -> 153xx) and change `project_id`, then run `supabase start --workdir <scratch>`. Windows reserves port ranges (`netsh int ipv4 show excludedportrange protocol=tcp`); a bind error on 54322 means the range is excluded, not that something is running.
- Use the CLI binary directly (`node_modules/@supabase/cli-windows-x64/bin/supabase.exe`) when `npx supabase` or a repo script cannot launch it.
- New migrations: copy them into the scratch `supabase/migrations` and `supabase db reset --local --workdir`, or restart; tests: `supabase test db --local --workdir <scratch>` (pgTAP).
- Keys: `supabase status --workdir <scratch> -o env` (`API_URL`, `PUBLISHABLE_KEY`/`ANON_KEY`, `SECRET_KEY`/`SERVICE_ROLE_KEY`, `MAILPIT_URL`).
- Allowlisted apps: insert test emails with `docker exec supabase_db_<project_id> psql -U postgres -c "insert into <schema>.<allowlist table> ..."`.
- Stop with `supabase stop --no-backup --workdir <scratch>` and kill the app processes you started.

## Run the stack

- API: build, then `node apps/api/dist/server.js` with the app's env vars (`NEXT_PUBLIC_SUPABASE_URL`, key, site URL, API URL, allowed emails). Web: `next dev -p 3000` from `apps/web` with the same env. The Auth `site_url` and redirect allowlist in `config.toml` fix the web port (3000); do not move it.
- Start both from one small node launcher that writes logs to files, as a background terminal process; kill it afterwards. `git checkout apps/web/next-env.d.ts` if `next dev` rewrote it.
- Live API proof without a browser: create users with the admin API (service key), sign in with `signInWithPassword`, import the app factory from the built `dist` and call it with real bearer tokens. This exercises real Auth, RLS and RPCs; keep the script outside the repo.

## Signing in with a magic link (no real email)

- Request the link through the app's own login form (or the API route), then read the newest message from Mailpit: `GET <MAILPIT_URL>/api/v1/messages`, then `/api/v1/message/<ID>`; take the `token_hash` and open `<site>/auth/callback?source=magic-link&token_hash=<hash>&type=email`.
- A link that renders as `#ZgotmplZ&token_hash=...` means GoTrue's HTML template sanitised a non-http redirect (a mobile deep link). Rebuild the web callback URL yourself and report the template as a bug; the deep link will not work from that email.

## Driving the Orca browser (CLI) reliably

- Wrap `orca` in a small Python `subprocess` helper (`snapshot`, `fill`, `click`, `select`, `goto`, `exec --command read`, `eval`, `screenshot`, `dialog accept`); git-bash quoting of long commands breaks, Python does not.
- Refs change after every re-render: re-run `snapshot --interactive` and look refs up by label each time; with repeated forms take the last match for the "new" form.
- `<details>`/summary content is absent from `--interactive` snapshots: open it with `eval --expression "document.querySelectorAll('details').forEach(d=>d.open=true)"` then snapshot again.
- `window.confirm` surfaces as `browser_dialog_opened` on the click: run `dialog accept` right after.
- `orca viewport` / `set device` do not change `innerWidth` in the embedded browser, and the app's `X-Frame-Options` blocks iframe tricks. For phone-width layout checks run headless Chromium through the repo's `playwright-core` (`chromium.launch({executablePath})` with the Hermes-installed chrome under `~/AppData/Local/hermes/tools/chromium-*/`), `viewport 360x740, isMobile: true`; read `getBoundingClientRect()` of nav items and `scrollWidth > innerWidth` for clipping, and take screenshots.
- `orca screenshot --page <id>` prints a PNG path; copy it into the proof folder right away.

## Android real test

- Check `orca emulator devices --json` first. An empty list (no adb/AVD) means the Android check cannot run: say "not tested" with the reason, list what unit tests cover, and do not substitute a web check. An emulator also needs hardware acceleration; on Windows that is the Windows Hypervisor Platform feature (admin + reboot), which is the user's decision to enable.
- With a device: build or install the app, grant nothing by default, sign in by sending the deep link with `adb shell am start -a android.intent.action.VIEW -d "<scheme>://auth/callback?source=magic-link&token_hash=...&type=email"`, point the app at `10.0.2.2:<port>` for host services.
