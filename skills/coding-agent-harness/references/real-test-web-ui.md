# Real test for a web UI change that needs a backend MR

Sign-in order: try a real sign-in first, then `scripts/fake_oidc_provider.py`; a session row inserted in the DB is the
last resort and must be labelled as such. The report shape is at the end of this file.

## Re-test after new commits on the run

Evidence older than the run head (`git log -1 --format=%ci` vs the evidence mtimes) does not cover the head: a repair
round after the last real test needs a fresh stack. Work in a new scratch folder (`rt2-<run>`) so the earlier evidence
stays for comparison. Reuse the earlier session's exact working commands instead of rebuilding them by trial: read them
from Hermes' session DB, read-only:
`sqlite3 'file:~/.hermes/state.db?mode=ro'` → `select session_id,id,substr(tool_calls,1,3000) from messages where
tool_calls like '%<old scratch folder>%' order by id` (write the rows to a scratch file and read it). Logged commands
mask secrets as `***`; regenerate them (`openssl rand`) in the new `env.sh`. Focus the new screenshots on what the new
commits changed, then re-run every state once, because a style fix in one state can break another.

## Setup without touching the run worktree or shared state

0. First check whether another session is already testing this run: `ps -eo pid,etime,cmd | grep -E 'vite|<run>|remote-debugging'`,
   `readlink /proc/<vite pid>/cwd` (does it serve this worktree?), and fresh screenshots or `*-run-report.json` in the
   scratch/screens folders. A Hermes gateway parent in `pstree -sp <pid>` does not prove another chat: your own tool
   commands run under the same gateway (`pstree -sp $$` shows it). Count it as a sibling's stack when you did not start
   it (its scratch folder, DB name or ports are not yours).
   The main chat often runs the real test through `delegate_task` instead of its own tools, and then no process or
   scratch folder shows yet in the first minutes: check `~/.hermes/cache/delegation/live/deleg_*/manifest.json`
   (newest first) for a goal naming this run and `status: running`, and read its `task-0.log` for the ports, DB name
   and screens folder it chose. Poll the manifest's status with a bounded `sleep` loop (about 30 s steps, 10 min cap);
   its evidence lands in the screens folder it names (`run-report.json` plus PNGs), even after it removes its stack.
   `task-0.log` cuts the child's final summary (`…(+N chars)`). Read it whole from `~/.hermes/state.db` (read-only):
   the child's session is the `Subagent: …` row whose `started_at` matches the manifest's `started`; take its last
   `role='assistant'` message with non-empty `content`. That summary carries the measured values, the heads, the ports
   and the cleanup claim; verify the cleanup yourself (`ss -ltnp` on its ports, `git status` in the worktree) and look at
   one or two of its screenshots before reusing them.
   A retake into the same screens folder overwrites the PNGs but leaves an older HTML report (base64 images) and an
   older measured `run-report.json` next to them: compare each file's mtime with the run head's commit time, and call
   such a report stale in your summary. The screens folder can sit outside the scratch dir (e.g. `~/<project>-screens/`):
   take its path from the child's goal or `task-0.log`, not from a scratch listing.
   When the measured JSON (or an earlier sibling's full test) ran on an older head and only the screenshots were
   retaken, run `git diff --stat <evidence head> <run head>` before reusing its numbers: a diff of copy and CSS only
   leaves the request counts and state results valid, so reuse them and label each step with the head it ran on;
   a diff touching request, guard or date logic needs those steps re-run.
   The newest sessions in `~/.hermes/state.db` (read-only; the Python `sqlite3` module with `?mode=ro` works when no
   CLI is installed) show what the other chats last did, e.g. a dispatched test or a `resume --note`.
   A sibling that is mid-test: wait for it (poll its scratch and screens folders with a bounded `sleep`), but read its
   setup files (seed SQL, run script; never the token/DB-URL files) while they exist: a finished sibling deletes its
   whole scratch folder, and then you cannot say whether the data came from the real job or hand-inserted rows. If its test ran on the current
   run head, reuse its results and only add the missing steps in your own browser tab (read-only GETs with the same seeded
   cookie). Do not start a second stack, kill its servers or alter its DB: a parallel stack fights for ports and the
   other session's next step breaks. Name the other session's evidence in the report.
   Quick tells: `ls -t ~/.ardhan/briefs | grep <RUN>` lists one brief per needs-you chat (a `ready` one before your
   `ship` one means a sibling chat already owned the READY real test); compare the evidence files' mtimes with
   `git log -1 --format=%ci` of the run head (newer = tested on this head). Before re-running its setup scripts, check
   that its throwaway DB and token file still exist (`psql -Atc "select datname from pg_database"`): a finished
   sibling drops them, and a backend started on a dropped DB answers every call with 401. If the evidence covers the
   head, build the report from its saved JSON and screenshots instead of a second stack, and list the states it did
   not reach under "Not covered". Map each AC state to a top-level key of its JSON (`load`, `fewer`, `none`, `hover`,
   ...): a state with no key (typically the 500/network alert and the endpoint's own 401) was not exercised, so name
   the unit tests that cover it instead of calling it passed. Check any "what changed in the API" line against the base
   code (`git show <baseCommit>:<client file>`), not the spec text.
1. Find the backend branch that serves the endpoint: `git log --all -S'<route>'` in the backend clone, then
   `glab mr list --source-branch <branch>` to confirm it is the MR the spec names. Use its existing worktree read-only.
   When another Ardhan run owns that backend worktree (`ardhan list`, or an `_exec <RUN>` process), do not build there:
   its repairer may edit mid-build. Extract the pushed head instead: `git -C <backend clone> archive <origin sha> | tar -x
   -C $SCRATCH/be`, and build with `go build -buildvcs=false` (an extracted tree has no `.git`, so VCS stamping fails
   with `error obtaining VCS status`). Name that backend sha in the report.
2. Throwaway DB: `docker run -d --name ardhan-rt-<run>-pg -p 127.0.0.1:<free port>:5432 postgres:16-alpine`, with a
   password from `openssl rand -hex 16`. Keep generated env (DB URL, dummy OIDC secret, app keys) in a scratch
   `env.sh`, never in a worktree, and delete it at the end.
3. Migrations when the goose CLI will not build (`go run .../cmd/goose` stops on missing go.sum entries for unrelated
   drivers): for each file in order, take the text between `-- +goose Up` and `-- +goose Down`, drop the
   `-- +goose StatementBegin/End` markers, and pipe it to `docker exec -i <pg> psql -v ON_ERROR_STOP=1`.
   Alternative that keeps goose's own bookkeeping: a scratch folder with copies of the backend's `go.mod`/`go.sum` and a
   10-line `main.go` that opens `sql.Open("pgx", dsn)` (import `github.com/jackc/pgx/v5/stdlib`) and calls
   `goose.SetDialect("postgres")` + `goose.Up(db, <worktree>/db/migrations)`; run it with `GOFLAGS=-mod=mod go run .`.
   It needs only the goose library the backend already depends on, not the CLI's extra drivers.
4. Build backend binaries into scratch (`go build -o $SCRATCH/app ./cmd/app`, same for the seed command), so nothing
   is written to the backend worktree.
5. Ports: `ss -ltnp` each port first. Another agent's backend may hold the default port; requests then reach the wrong
   server and a valid seeded session gets 401. Pick free ports and change every URL that names them (HTTP_PORT, BE_URL,
   WEB_URL, CORS origins).
6. Web: start Vite from the run worktree with the API URL in the process env:
   `VITE_API_BASE_URL=http://localhost:<be>/v1 pnpm exec vite --port <web> --strictPort`. Process env beats `.env`
   files, so the worktree stays untouched.
7. Fake OIDC sign-in: read the backend's sign-in policy first (`grep -rn NotAllowed internal/auth`). It may require a
   company email domain and match the allow-list on the IdP `sub`, not the email. The fake provider's sub is
   `fake-` + the first 24 hex of sha256(email): insert the allow-list row with that `idp_sub` and a made-up address in the
   company domain. A `login?error=not_allowed` redirect means this policy, not a broken flow. The provider makes a new
   signing key on every start, so restart the backend after restarting the provider (it caches the JWKS).
8. Browser cookie for a seeded session: CDP `Network.setCookie` (domain `localhost`, path `/`, httpOnly) before the
   first navigation. A session row's `token_hash` is usually `sha256(convert_to('<token>','UTF8'))` in SQL; check the
   backend's HashToken first.

## Covering every UI state

- Empty / 404: fresh DB before any seed.
- All states on one stack, made by the real job (fastest path): before the backend's first start, run the backend's own
  seed command, then in one transaction trim one day's raw rows below N ("fewer than N") and delete every raw row on or
  before the day you want as 404. Then start the backend: its startup job writes the snapshots. Read the job's
  missing-days rule first: a job that fills every day from the earliest raw row onward writes a "fewer" snapshot for an
  empty day INSIDE that range, so only a day before the earliest row stays 404. Pick ok / fewer / 404 days in the same
  week so one date strip reaches all of them. Check `select * from <snapshot table>` before opening the browser.
- Week and month reports (job fills periods from `date_trunc(<kind>, min(raw date))` onward): in the same
  transaction, delete raw rows before a Monday that is also the first Monday of a month boundary you want (every earlier
  week and month is then 404), keep only N-1 rows in one closed week and in one closed month ("fewer"), and leave the
  last closed week and month whole ("ok"). Then `select period_kind, count(*), min(period_start), max(period_start),
  sum(<too few flag>::int) from <snapshot table> group by 1` and curl each kind with `?date=` for ok / fewer / 404 / the
  open period before opening the browser.
- Rare states added later (stack already running): in one transaction delete that period's derived row and trim its raw
  rows below N, then restart the backend so the startup job rebuilds it. Insert a derived row by hand only when no job
  writes it, and label it.
- Data-format change on restored or unchanged base styles (a number became a range like `100-199`, a short value became
  a sentence): screenshot every state at desktop width and look for text that wraps onto two lines or pushes a
  neighbour. A style diff of zero against base does not prove the layout holds, because the content is longer than the
  base was designed for. When the fix needs a style edit that an AC forbids ("style diff vs base is empty"), report it
  as a defect, name the AC it conflicts with, and offer a "fix" reply; on that reply resume with the user's approval of
  the style change quoted in the note, so the reviewer does not revert it.
  A fix that swaps `white-space: nowrap` for `flex-wrap: wrap` to stop the widest state overflowing makes the
  next-widest state wrap onto two lines instead (card taller than the others): re-measure every state after it, not
  only the one it targeted.
  To prove such a fix holds, measure each state in JS, not by eye: card `getBoundingClientRect().height` equal in every
  state, `scrollWidth == clientWidth` on the text block and the card, and the neighbour tiles' `left` per state (a
  few px shift is a MINOR, an overflow is a defect). Repeat at 390 px, where `white-space: nowrap` overflows first.
- Browser-timezone ACs (dates must not shift for a negative UTC offset): `cdp('Emulation.setTimezoneOverride',
  timezoneId='America/Los_Angeles')`, reload, then read `Intl.DateTimeFormat().resolvedOptions().timeZone`, the first
  request's `date=` and the selected chip. Reset with `timezoneId=''`.
- Chart.js bars animate in from the baseline (about 1 s) and blend colours while growing: a shot taken right after
  load shows short, dull bars (a yellow highlight looks tan). Wait about 2 s after each load or day switch before the
  screenshot, and judge bar heights from the measured JSON (bar `top`/`h` against the scale px) or a close-up taken
  later, not from an early side-by-side strip. Say so in the report when a strip caught mid-animation bars.
- Chart.js tooltips fade in: after the hover, wait about 2 s before the screenshot, or it catches a blank box. If CDP
  `Input.dispatchMouseEvent` mouseMoved times out, hover from the page instead: Chart.js listens to DOM events, so
  `canvas.dispatchEvent(new MouseEvent('mousemove',{clientX,clientY,bubbles:true}))` shows the tooltip.
  Check the tooltip title against the base too: a title built from internal names (internal key vs visible label) is
  pre-existing when base Chart.vue builds `labels` the same way.
- Server-error state with the session intact: `ALTER TABLE <table the endpoint reads> RENAME TO <x>_hidden`, reload,
  screenshot the alert, rename it back at once. Auth tables stay untouched, so the full reload passes the route guard.
- 401 by clearing cookies (`Network.clearBrowserCookies`) and a full reload proves only the route guard's redirect;
  say so in the report, or use the client-side remount below to hit the endpoint's own 401.
- A row missing from the UI (one category absent): compare the API JSON and the source rows for that period first.
  The backend may omit zero-count items by design; then it is a note, not a web bug.
- Happy path: run the backend's own seed command, restart the backend so startup jobs write derived rows, check the row
  count in SQL, then load the page. Prefer the real job over hand-made rows and say which steps used which.
- Error and 401 states that the route guard would catch on a full reload: load the page signed in, then break the
  backend (stop it, or `DELETE FROM sessions`), then remount the view by client-side navigation:
  `document.querySelector('#app').__vue_app__.config.globalProperties.$router.push('/about')`, then `.push('/')`.
- Interaction states of every clickable element the change made or restyled (chips, tabs, cards that became
  `<button>`): click with a real mouse event (`click_at_xy` / CDP `Input.dispatchMouseEvent`), then read computed styles
  twice, pointer still on the element and pointer moved away. Check `aria-pressed`/selected class, `backgroundColor`,
  and `outline` with `:focus` vs `:focus-visible`. Two common regressions a static screenshot hides:
  - A hover rule beats the selected rule, so the item the user just clicked looks unselected until the mouse moves.
    Vue scoped styles append `[data-v-…]` to each selector, so `.x--inner:hover` scores higher than `.x--selected`
    whatever a code comment claims; the fix is equal-or-higher specificity on the selected state.
  - A `div` turned into a `<button>` inherits a global `button:focus` outline, shown on every mouse click; it should
    appear on `:focus-visible` only.
  Also take one narrow (390px) shot and look for clipped arrows or controls at the edges.
  Before calling any of these a regression, read the same rule on the base (`git show <baseCommit>:<file> | grep -n -A3
  ':hover'`): when the base has the same selectors, label it "pre-existing, not from this MR" in the report.
  Exception: base code that users could not reach before (a view behind a tab this MR enables) is newly exposed by
  this MR. Report its defects as MINOR of this MR ("CSS on base, now reachable"), and compare with the sibling view
  that already handles it (e.g. the daily strip that hides the click focus ring) to name the fix.
  Same for a defect in a part the spec's Out of scope names (a header owned by the stacked base MR, for example a long
  email overflowing at 390 px): report it as a NOTE naming the owning MR, never as a failure of this run, and do not
  offer a resume for it, because a repair round would edit out-of-scope code and the reviewer would flag it.
  A chart wider than its card on mobile (`scrollWidth > clientWidth`): read the card's CSS for `overflow-x: auto` and a
  `min-width` first. That is a deliberate sideways scroll, a note ("columns past N need a swipe"), not a layout bug.
- Prove the request shape with `performance.getEntriesByType('resource')` (count, path, no query string).
  Call `performance.clearResourceTimings()` before each click, so the list holds only that click's requests; a click
  on a disabled item must leave it empty.
- Period pickers in a modal (`[role=dialog]`): open them from the trigger, read disabled state from the library's own
  classes, click one disabled and one enabled item with `click_at_xy`, and measure requests each time. vue-datepicker
  v14 uses `dp--` classes (`dp--cell-inner`, `dp--cell-disabled`, `dp--today`, `dp--overlay-cell-disabled`), not the
  older `dp__`; skip `dp--cell-offset` (other-month days). A native `<select>` in a panel changes with
  `s.value=…; s.dispatchEvent(new Event('change',{bubbles:true}))`.
  Before the next step, confirm `!document.querySelector('[role=dialog]')`: an open modal swallows clicks on the tabs
  behind it, so the next "tab switch" sends zero requests and looks like a bug. Close it with a backdrop click (Escape
  may not close it) and re-run the step.
- UI text that differs from an AC's literal wording: check `git log` on the file first. A commit by the user (or the
  main chat) that changed it is a user decision: report it as a NOTE naming that commit, not a defect.
- UI copy that states a backend rule ("the report counts only shops with 5 or more orders"): check that the backend head you
  run implements it (read its count query). If the rule is still in a backend run, report a NOTE with the merge order
  (the web MR must not go live before that backend change), not a web defect.
- Add the spec's static check (grep for removed endpoints or helpers) as a report step.

## Local app on a SQLite snapshot (Streamlit and the like)

For apps with no seed path:

1. Interpreter: the one in the project's check commands (`~/.ardhan/projects/<folder>.json` -> `checks`), never a venv
   created inside the run worktree.
2. Pick the snapshot first: query each candidate DB's state keys read-only (seconds) and choose the one whose state
   reaches the changed paths (e.g. the DB with the feature flag or active account on). Apps render a different layout
   per mode, so a walk on the wrong mode silently skips the changed code. Do this before copying a multi-GB file.
3. Copy read-only into a run-specific scratch folder: `sqlite3.connect('file:<src>?mode=ro', uri=True).backup(dst)`
   (about 30 s for 2 GB; no CLI needed). Run the app's own schema initializer or migrations on the copy before starting
   the app with its DB env var pointing at it. An older copy otherwise crashes on a missing table the MR did not cause;
   mention that crash class to the user as a separate ticket candidate.
4. Read the changed screen's input values and the absence of fallback/error text from `document.body.innerText` before
   the screenshot, and never submit forms that write state.

5. States the snapshot lacks (newer rows arriving, an empty list, odd text): write them into YOUR scratch copy only,
   while the page stays open, since the app's fragments re-read the DB every few seconds. Copy a real row with a new
   id and later time and change only the probed field (e.g. text starting `=`/`+`/`@`/`-`, a comma and quotes);
   `DELETE` all rows last for the empty state. Label these steps as hand rows in the report. Never write to the live DB.
   Do these on the SAME snapshot that rendered the changed screen, and delete it only after the last state: a smaller
   or older DB (another account's file) often lacks the state the component needs (an active account), so the panel
   never renders and the empty/escape states end up "unit tests only" for no reason.
6. A server already listening from the run worktree (started by the run's own agents, parented to systemd) is not
   yours: do not reuse or kill it; start your own on a free port and name the leftover's PID and port to the user
   with an offer to stop it.

Client-side export or download button (CSV, file save) inside a component (often a `shadowRoot`, not an iframe):

1. Find the host by walking `shadowRoot`s for the button's selector and keep it in `window.__h`; selectors on
   `document` find nothing.
2. `cdp('Browser.setDownloadBehavior', behavior='allow', downloadPath=<scratch>/dl, eventsEnabled=True)`, empty the
   folder before each click, click with `click_at_xy` (real mouse, so mousedown/focus handlers run), then list it.
3. Save the rendered rows' cell text to JSON in the same browser call, then compare the file to it in Python
   (`csv.reader` on the `utf-8-sig` decode): row count, order, cell equality after applying the spec's escape rule;
   also check BOM, line ends and the file-name pattern. Proof is equality by script, not eyeballing.
4. Record focus and selection (`host.activeElement`, pinned class) before and after the click: a button click that
   steals focus or clears a pin is the usual regression. Also try keyboard (focus + Enter) and the disabled state
   (click must leave the download folder empty).

Behaviour-preserving change (refactor, shared helper, rename): the proof is "same output as base".

1. Run base and branch side by side on the same snapshot: base from the main checkout when it sits on the run's base
   commit with only untracked files, else a `git archive` copy; same venv, two ports, `PYTHONDONTWRITEBYTECODE=1` so the
   run worktree stays clean. In Hermes, start the servers with `terminal(background=true)`.
2. Diff the rendered text, not pictures: walk every tab/section and the DOM including `shadowRoot`s (custom
   chart/activity components live there; `innerText` and iframe reads miss them). Normalise relative times
   (`\d+s ago`, clock seconds, snapshot timestamps). Reload a side once before calling a one-line gap a difference
   (Streamlit fragments re-render mid-read). Assert the walk found more than zero sections, or it compares nothing.
3. Whatever the page cannot show for environment reasons and also fails on base (an external API refusing the app) is
   pre-existing: say so, then call the changed function against the real service through a scratch shim, base vs
   branch.
4. Clean up: `process_manage kill` the servers, confirm with `ss -ltn`, delete the multi-GB snapshot.

Streamlit selectors: content scrolls in `[data-testid=stMain]`, not the window; tabs are `[role=tab]` divs (a
`button[role=tab]` selector finds none); errors are `[data-testid=stException]`; a rerun is finished when
`[data-testid=stStatusWidget]` is gone. Screenshots: set a desktop viewport via `Emulation.setDeviceMetricsOverride`,
and copy each `capture_screenshot()` to a named file at once (it reuses one path).

A GitHub PR has no REST image upload, so screenshots go in through the PR web editor: list the files and the section
text, get the user's yes, else report the scratch paths.

## Pitfalls

- Run `git status` in the worktree and look for other processes using it (`ps -eo pid,etime,cmd | grep <worktree>`)
  before long browser steps. Another agent may rebuild gitignored `dist/` output, and Vite then reloads into a blank
  page (`__vue_app__` undefined). Wait for the rebuild, redo the step, and tell the user.
- The run can be resumed under you (another chat's `resume --note`). At the start and before each long step compare
  `git log -1 --format=%H` with the run JSON's `ready.head`, and watch the Vite log: `page reload <worktree file>`
  lines, or the page snapping back to its default tab, mean a repairer is editing. Stop testing then: results on a
  dirty, moving tree prove nothing. Read the new `pendingItems` (the note), report the steps done on the last committed
  head and list the rest as "not reached", stop the stack, and leave the full test to the next READY's chat.
- Bring the tab to the front (`cdp('Page.bringToFront')`) and check `document.hidden` is false before judging a canvas,
  image or animation. In a background tab `Image.decode()` stays pending and animation frames stop, so a working page
  shows a blank canvas and looks like a bug in the change.
- Walk every record and tab by script (count views, empty bodies, script errors, sideways overflow), and still look at
  one screenshot per view: the script passes a page that shows a false state, such as a dead run drawn as working.
- Media counts as shown only when it loads: for each `<video>` call `load()` and check `readyState >= 1`, for each `<img>` check `naturalWidth > 0`,
  on the linked proof page too. A server that allows only some file types answers 404 and the page still looks complete.
- A view that is empty for the user but full in your own test: list the running servers with their start time and port, and compare the
  `/api/board` fields of each, before you touch the view. An old server can serve a new page file with old data. Fix it so page and data
  load together, replace the stale server on the port the user has open, and do not leave earlier previews running.
- Layout proof is by input and measurement: send a real wheel event over the panel and check that the page and the office did not move,
  drag each resize bar, reload to see that the size is kept, then repeat at phone width and in a short window. Look at a video's first
  frame too: a recording starts blank, so load it with `#t=1`.
- For a look or motion change of the office page, serve the worktree's `ui/` from a small script that passes GETs on to the running board, adds made-up runs
  (one that works, one to approve, one with questions) and refuses every POST: real records and rare states in one walk, and nothing can be changed. Delay
  `/api/settings` there to see its loading state. Check by script that an open dropdown survives two polls, that Escape closes only the dropdown and not the
  dialog behind it, that a closed dialog ends at `display: none`, and that reduced motion has no transition.
- Buttons that act on real runs (pause, cancel, resume, ship) are tested on a throwaway home only. Say in the report which ones you did not press.
- Walk a run that is live as well as finished ones: half-written rounds and findings without a reviewer show gaps that finished
  records hide. Pick a run by its exact id (`data-key`), because a search for `A-shop` also matches `A-shop-2`.
- Time a local API through `127.0.0.1`. On Windows a client that tries IPv6 first adds about 2 s to every `localhost` call,
  which looks like a slow server. Compare with the installed version before you call it a regression.
- A page that saves settings: test it on a throwaway `ARDHAN_HOME`, and compare the hash of the real config file before
  and after. Cover the save, the backup, a save based on an old revision, and a request from another origin.
- In page JS, guard leaf-node text filters with `e.innerText &&`: SVG elements have no `innerText`, and
  `.innerText.trim()` throws on the first icon.
- `capture_screenshot()` attaches the image only when its path is printed, and the harness reuses one file: print it,
  then copy it to the scratch dir at once. Set 1280x800 with `Emulation.setDeviceMetricsOverride` first, then check
  the PNG's real size (bytes 16-24 of the file). If it is still a small default and the page is cut off, fit the page
  with `document.documentElement.style.zoom='0.5'` (re-set after each navigation) instead of a beyond-viewport capture,
  which can time out the browser daemon.
- Strip `__stack_trace__` and other debug fields from API JSON before it goes in the report.
- Mask personal data in screenshots before a share (greeting email, avatar photo; seeded accounts can be real people's):
  in the report script, `img.crop(box).filter(ImageFilter.GaussianBlur(14))` pasted back, with one box per image
  size and scroll position (desktop, 390 px mobile, a wider overflowing mobile shot, each half of a side-by-side, a shot
  scrolled to the bottom where the avatar sits half cut at the top edge). Decode one embedded
  image back to a file and look at it to confirm the blur covers the text and nothing else.
- Build the report in one Python script with base64 images and check it is under about 1 MB: re-encode screenshots with
  PIL as JPEG (quality ~72, max width ~1100 px), since a few full-page PNGs pass 1 MB on their own.
- A repo-wide `pnpm run lint` through turbo that prints `No tasks were executed` / `0 total` checked nothing (no package
  defines `lint`). Report it as "lint is a no-op in this repo", never as a pass.
- Stop every server, run
  `docker rm -f` on the container, and confirm the ports are free with `ss` before reporting.

## Report shape

One `build_report.py` in the scratch folder that reads the saved `ev*.json` and screenshots:
1. Header paragraph: web head and backend head (short shas), how each ran (Vite port, built binary, throwaway DB),
   sign-in method, where the data came from (real seed + startup job vs hand rows), what is blurred, step counts.
2. Table of API changes (new / changed / unchanged / must-not-be-called with the measured count).
3. Numbered steps, each `PASS` / `PASS (with MINOR)` / `NOTE (pre-existing)` / `DEFECT` in colour, one line of what
   it proves with the measured values from the JSON, and the screenshot. First step: side by side with the design or
   the before screenshot. Combine several states into one strip image to stay under 1 MB.
4. A closing "Not covered live" line naming the unit tests that cover those states.
In chat, also correct any reviewer-guide claim in the ship preview that the measurements contradict.
