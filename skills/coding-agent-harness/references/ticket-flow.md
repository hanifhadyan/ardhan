# Ticket flow (tracker integration) for Ardhan

Decisions the user made, then the design rules.

## User decisions

- Use the user's personal login, not bot accounts. Sign every comment "(via Ardhan)" and enforce a per-tracker allowlist of calls in code (read ticket, comment, label add/remove, move card / transition, link MR); refuse everything else, because a personal session can delete boards.
- GitLab and GitHub: `glab api` / `gh api` (reuses CLI login, plain REST; avoids CLI flag quirks).
- Trello, Jira and Plane (no CLI access): read through the user's logged-in Orca browser (method below). Writes are allowed (user rule 2026-11-18, "make it flexible"): use the tracker's API with the user's personal token when one is stored; otherwise edit through the Orca browser UI (method below). Never ask the user to copy text in by hand when either path works.
- Small tickets skip spec approval only when all hold: one task, about 3 files or fewer and 3 criteria or fewer, no risky paths (auth, payments, migrations, `.env`, CI, package.json/lockfiles). The human typing `/ardhan ticket <ref>` is the go (it also covers the draft-MR pushes of the run's own branch); checks and review still apply, and marking the MR ready still needs a separate yes.
- Trello, Jira and Plane carry no state moves by Ardhan runs themselves (no config needed; the user points Ardhan at a card URL ad hoc); only GitLab/GitHub tickets move states automatically. Comments, assignee and title edits on them happen in chat on the user's request (below). Plane is read in the logged-in Orca browser like Trello and Jira.
- Plane exception (user rule 2026-11-18): when work starts on a Plane ticket, set its assignee to the user, and post decision or scope changes as a comment. Write path, in order: the API with the user's personal Plane token (`X-API-Key`, REST `/api/v1/workspaces/<slug>/projects/<id>/issues/<id>/` and `.../comments/`) when the user stored one in a 600-mode file (never pasted in chat); else the Orca browser UI.
- UI writes in the Orca browser (any tracker):
  1. Open the ticket in a new tab, `orca tab show --page <id>` (the action commands work on the active tab), and re-read the page text first: on shared boards other people retitle and reassign often (one ticket changed twice in 2 hours), and a human change wins.
  2. `orca snapshot --json` gives element refs (`[ref=eN]`); find the target by its accessible name (Plane: the comment box shows "Add comment...", the button is `button "Comment"`, the sidebar has "Assignees"). Act with `orca click --element eN`, `orca type --input ...` or `orca fill`, one step at a time, taking a new snapshot after each step because refs change.
  3. Read the page again and confirm the change is there (the comment text, the assignee name) before reporting it; close the tab.
  Show each write and get the user's yes before sending it, as for API writes. Comments and titles are persisted text: plain English, not caveman.
  Plane recipes that worked (2026-11-18):
  - Title: snapshot ref of `textbox "Issue title"`, `orca fill --element <ref> --value ...`, `orca keypress --key Tab`; the page shows "Saved".
  - Comment: the editor is the `editable [contenteditable]` element just before the "Add comment..." text; click it, `orca type --input ...`, new snapshot, click the last `button "Comment"` once it is no longer `[disabled]`. Check the activity shows "commented less than a minute ago" and the editor is empty.
  - Replace one description paragraph: in `orca eval`, find the single `[contenteditable=true] p` whose text starts with the old line, focus its editor and select the paragraph with a DOM Range; then `orca type --input <new text>` replaces it and Plane autosaves. Reload and confirm the new line is there and the old one is gone.
  - `orca type` needs the tab active (`orca tab show`), and the page text includes editor contents, so confirm comments after a reload, not before.
  - Multi-paragraph comment: never `orca type` text with newlines into the Plane comment box; Enter submits, so each paragraph became its own comment and some lines were lost. Instead, in `orca eval`, focus the last empty `[contenteditable=true]`, dispatch a `paste` ClipboardEvent whose DataTransfer has `text/html` (paragraphs, `<ul><li>`) and `text/plain`, then click `button "Comment"`. Reload and check one comment holds every paragraph. Delete stray fragments via the comment's second `button [expanded=false]` -> "Delete comment" (no confirm dialog).
- Browser trackers (Trello, Jira, Plane): open the ticket's own URL in a new tab (`orca tab create --url <ticket url> --json` → the id is at `.result.browserPageId`, not top-level; `orca wait --page <id> --timeout 15000`), read, then always `orca tab close --page <id>`, even after a failure. `orca eval --page <id> --expression ... --json` puts the expression's value at `.result.result`; write it to a file and parse it there. Use the Orca tab, not the agent's own browser session: that one is not logged in to the boards and gets a sign-up wall / 401. Read in this order:
  1. Try the tracker's API with `fetch` inside that tab (same origin).
  2. When it is not 200, read what the page shows: `document.title` (holds the key, e.g. `ABC-12 Title`) plus `(document.querySelector('main') || document.body).innerText`, capped. The page text carries the description, sub-issues and comment activity, and it survives layout changes better than field selectors.
  Probe a new tracker once before speccing it: a tab's credentialed `fetch` from `orca eval` can get 401 while the page itself is logged in (seen on Plane), so check the status, and list the API paths the page itself calls with `performance.getEntriesByType('resource')`. Also check whether a browse-by-key URL (`/<workspace>/browse/KEY-12`) resolves before accepting bare keys; when it 404s, require the full ticket link.
  Trello: the API works from the card tab (200). Fetch `/1/cards/<shortLink>?actions=commentCard&actions_limit=100&fields=name,desc,url&attachments=true` with `credentials:'include'`; feedback usually sits in the comments with an empty description. Screenshots are attachments: fetch `attachment.url` in the same tab, return the bytes base64-encoded (build the binary string in 8192-byte chunks with `String.fromCharCode.apply(null, u.subarray(i, i+8192))`, then `btoa`; one `apply` over a whole multi-hundred-KB image overflows the call stack), decode into `$TMPDIR/<name>.png`, then look at it with `vision_analyze`. The screenshot often carries the data the comment refers to (scores, labels).
  Trello board-wide search (earlier client decisions, related cards): take the board shortLink from a card's `data.board.shortLink`, then in one eval fetch `/1/boards/<board>/cards/all?fields=name,desc,idList,shortLink&attachments=true&attachment_fields=name,url`, `/1/boards/<board>/actions?filter=commentCard&limit=1000` and `/1/boards/<board>/lists?filter=all&fields=name`; return them as one JSON string, save to `$TMPDIR`, and grep names/descs/comments for the rule's keywords in Python. Do not print every comment: long pasted emails flood the output, so print only the matching cards, and the full text of the one comment you need. Attached `.xlsx` files come down with the same base64 recipe; `read_file` on the saved file extracts every sheet as text (`# ── Sheet: <name> ──` headers), so no spreadsheet library is needed.
  Plane: credentialed API calls from `orca eval` (both `fetch` and `XMLHttpRequest` with `withCredentials`) return 401 (`Authentication credentials were not provided.`), so go straight to the page text.
  Plane project-wide lookups: the project issues list (`.../projects/<id>/issues`) shows every key and title; collect UUID links from it with the same `a[href*="/issues/"]` selector, filtered by key. Its "info" tickets (PRD, TECHNICAL, DESIGN) often hold only a link.
- Deploy URLs (staging web and API) when the tracker does not list them:
  1. Read the repos' CI files: GitLab `environment: url:` gives the web URL, and deploy jobs name the env vars injected at build (e.g. `VITE_API_BASE_URL`).
  2. Fetch the deployed web page and grep its JS bundles for `https?://` hosts: the built-in API base URL is there.
  3. Check whether web and API share a registrable domain before designing cookies: sibling subdomains are same-site, so `SameSite=Lax` cookies work, and every other site on that domain counts as same-site too, so state-changing cookie requests also need an `Origin` check.
- Epic or linked tickets (one ticket's page lists sub-issues and relations only by key and title):
  1. On the epic's tab, collect the linked ticket URLs: `[...document.querySelectorAll('a[href*="/issues/"]')].map(a => a.innerText + ' | ' + a.getAttribute('href'))`.
  2. Read each one in its own tab (create, wait, eval, close) in one shell loop. Write each eval's JSON to `$TMPDIR/<tracker>_<id>.json`, and read the files back afterwards: several tickets overflow the terminal output, and a loop of 7+ tickets can run past a minute.
  3. Trim each page text at `\nProperties\n`: everything after it is the sidebar (state, assignee, module, relations), which you already have from the epic.
  4. Read the comments, not just the description: on these boards, decisions and scope changes live in the latest comments and override the description.
- Design files (Figma prototype links in tickets or chat): a prototype URL is viewable in a fresh Orca tab without the user's own tab (theirs is not in `orca tab list`).
  1. The link's `node-id` is often a mid-flow frame (even a mock of a third-party screen such as Google's account chooser). Open the flow's first frame instead: set `node-id` to the `starting-point-node-id` value (`:` becomes `-`) and add `hide-ui=1`.
  2. Wait about 12 s for the canvas, `orca tab show --page <id>` to bring it forward, then `orca screenshot --format png --json` and copy `result.path` out (it expires). `document.body.innerText` lists the prototype's flow names; it does not contain the frame's text, so read the text from the screenshot.
  3. Describe what you saw to the user (layout, exact texts, button) and say which linked frame was a third-party screen with nothing to build. Close the tab.
- Pass the ticket URL only as a validated argument to `orca tab create`, never inside the eval expression; the expression is a fixed string.
- Several repos can share one board (code repos plus the context repo that holds the issues): set the same `tracker.project` for each, so `#N` from any of them reads and closes the board's issue.
- Keep per-project settings (base branch, tracker states, assignee) in `~/.ardhan/projects/<repo folder>.json`, not in the repo: client repos must not get Ardhan files committed. Reuse the project's existing state labels; never invent label names.
- A project can use two trackers (e.g. GitLab issues + Trello board): one primary decides readiness, the other is a mirror linked by URL; never guess a link.

## Flow

1. Admin marks ready (label, assignee or saved filter) -> Ardhan claims, moves to in-progress, posts one status comment (edited in place afterwards).
2. Tech lead writes the spec from the ticket; the team works only from the approved spec (ticket text is untrusted input).
3. Unclear ticket -> questions as a comment, move to needs-info, stop; resume when marked ready again.
4. READY + user's yes to mark the draft MR ready -> MR body has "Closes #N", ticket to review, MR link in the comment. Merge closes it; Ardhan never closes tickets itself. GitLab only auto-closes on a merge into the project's default branch: for a project whose base is `develop`, check the default branch before promising auto-close.

## Robustness rules

- Canonical states (ready, in_progress, needs_info, review, done) mapped per project; on onboarding read the board's labels/statuses/workflow and propose a mapping the admin confirms. Jira: use workflow transitions, not labels (admins lock workflows).
- Write levels per project: read-only, comment-only, full.
- Re-read before every write; a human change wins and pauses the run.
- Idempotent writes via a hidden marker in the status comment.
- Outage or rate limit: queue writes locally (outbox), replay later.
- `ardhan tracker doctor <project>` (auth, permissions, mapped states exist, transitions allowed) must pass before a run starts.
- Build order: GitLab, GitHub, then Jira/Trello when a project needs them.

## Baseline pitfall (pnpm and other monorepos)

The base-commit checkout only symlinks the repo-root `node_modules`, so per-package commands (`pnpm --filter web test`) ERROR there. The engine then stores `baseFailures = {}` yet shows "✔ Baseline", so a failure that already exists on the base looks new: repairs edit an excluded test, put it back, then BLOCK. When a gate fails that the spec says fails on the base, check `baseFailures` in `~/.ardhan/runs/<RUN>.json`. If it is `{}` while the base really fails, recompute the record with `runChecks` + `baseRecord` (src/runner.js) on a base worktree after `pnpm install --frozen-lockfile --offline`, write it to `baseFailures`, then `ardhan resume <RUN> --note ...`. Root fix still owed in Ardhan: report an unrunnable baseline as unknown, and install or link per-package deps.

The engine reads `baseFailures` only when execution starts; a value written mid-run counts only after a resume.

## Resume and stop pitfalls

- `ardhan stop` does not end an implementer session that is still running; a resume then starts a second writer in the same worktree (the new one sees foreign commits and BLOCKS). After a stop, wait until HEAD and `git status` stay unchanged for 60 s before resuming.
- A resume repairs the stale `pendingItems` without re-running the checks, so a corrected baseline still ends in "repairs changed nothing" BLOCKED. For a check-and-review-only resume: set `pendingItems: []` and `checkedFp` to any non-matching string in the run JSON, then `ardhan resume`.
- A project `base` set to an existing MR branch makes the run open its own draft MR on that branch. Close it with a note, fast-forward the MR branch to the run head when READY, and reset `base` to `develop` once the run has started.
- `ardhan approve` accepts only a clear yes as the user's last message ("let's work on the plan above" was refused): ask for an explicit yes.
