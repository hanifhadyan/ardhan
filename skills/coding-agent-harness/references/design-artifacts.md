# Design proposal artifacts (client UI feedback -> designed HTML proposal)

Use when client feedback asks for a UI or data-display redesign ("this chart tells me nothing", "make it clearer") and the user wants a design suggestion built by Claude Code. The output is a design proposal artifact, not code.

## Procedure

1. Read the card comment and screenshot (Trello recipe in `ticket-flow.md`). List what the screen fails to tell the user: missing axes, labels or values, no reference ranges, alarm colours, no "so what".
2. Read the screen's FE contract section, any contract-gaps doc (for example `docs/fe-contract/`) and the response type. Data the API already sends but the screen does not render is the cheapest win: build the redesign on it and say so.
3. Write `BRIEF.md` in `$TMPDIR/<topic>-redesign/` with the screenshot beside it. Include:
   - the client quote and the problems;
   - the questions each role must answer (end user first; admin marked post-MVP if the spec says so);
   - the exact fields available;
   - rule values quoted from the project's rules spec (bands, thresholds; never invented targets);
   - app tokens from `theme/colors.ts`, shell constraints and accessibility rules;
   - the frames wanted (typical, new/empty, poor results, admin), with annotations mapping each section to fields.
   Forbid invented metrics, and allow at most one labelled "needs backend" callout.
4. Run Claude Code headless in that folder, in the background with notify: `claude -p "Use the impeccable skill. Read BRIEF.md and <png>, build <name>.html as the brief asks. Work only inside this folder." --permission-mode acceptEdits --allowedTools "Read,Write,Edit,Glob,Grep,Skill" > claude.log 2>&1`. `impeccable` is the installed UI/UX redesign skill, and the artifact is one self-contained HTML file.
   Read the tail of `claude.log` before relaying: the impeccable design hook may suppress a finding instead of fixing it (it writes `.impeccable/config.json` in the folder). Name any suppression to the user.
5. When it lands, check it yourself before showing the user:
   - Open the file in the agent browser and set the viewport wide (`Emulation.setDeviceMetricsOverride`, width 1800).
   - Take one full-page shot with `Page.captureScreenshot` (`captureBeyondViewport`, clipped to `scrollHeight`), then zoom on each frame with `vision_analyze` `region`.
   - Check that it uses only the listed fields and the spec's rule values, has a text label beside every colour, and has no clipping.
   - Read the annotations for flags or thresholds the design computes on the device ("needs attention" if score < X). The app rule is that the server owns such logic, so report each one as a risk, and name any threshold the spec lacks as a client question.
6. Deliver it on the channel that fits the audience (table below). Ask before any share that leaves the company, then verify the link.
7. If asked for a build estimate, follow the estimate recipe below and add it to the artifact as its own section.

## Pick the share channel by audience

| Audience | Channel | Notes |
|---|---|---|
| Client (outside the company) | `orca artifacts share <file> --json`; link at `.result.shareUrl` | Public link, 30-day expiry. Ask first, then check the link returns 200. Never put internal content (build estimates, agent tooling) in this copy. |
| Teammates (the user's preference) | claude.ai artifact in the user's company workspace, General access "Anyone at <company>" | Stays inside the org. Recommend this over sharing with named people. |
| Offline, or attached to a card | `~/Downloads/<project>-<topic>.html` | The file is already self-contained. Confirm it loads nothing external: `grep -c -E "<link\|<script src\|@import\|url\(http"` is 0. |

When the internal copy gains internal-only content, leave the client link on the old version and say so.

## Publish an HTML file as a claude.ai artifact (Orca browser, user logged in)

claude.ai has no API on a subscription, so drive the web UI in the user's logged-in Orca browser.

1. `orca tab create --url https://claude.ai/new --json` (page id at `.result.browserPageId`) and `orca wait`. Check that the page text shows the sidebar, which means the user is logged in, before going on.
2. Attach the file without a file picker. In `orca eval`, decode the file from a base64 string you interpolate (`base64 -w0 file.html`), build a `File`, put it in a `DataTransfer`, assign it to `document.querySelector('input[type=file]').files` and dispatch `change`. Confirm the file name appears in the page text.
3. Focus `div[contenteditable=true]` and type the prompt with `orca type --input "Create an HTML artifact from the attached file <name>. Reproduce the file exactly, byte for byte, with no edits, no redesign and no summary. Title the artifact: <title>."`. Then click `button[aria-label*=Send]`.
4. Wait in a background loop (every 20 s) until no `button[aria-label*=Stop]` remains. The URL becomes `/chat/<id>?artifact=<artifactId>`.
5. Verify the copy: Claude reports the published byte count; compare it with `wc -c` of the local file. A mismatch means Claude rewrote the content.
6. To update it later, use the same chat. Attach the new file (`<name>-v2.html`) the same way and ask Claude to "update the existing artifact so its content is exactly the attached file, byte for byte; keep the same artifact and title". It stays one artifact, so the share link does not change. Compare the byte counts again.
7. Share it:
   - `orca snapshot --json`, then click the artifact panel's `button "Share. Only you"`.
   - Click the `combobox "General access ..."`, then `option "Anyone at <company>"`.
   - Re-snapshot and confirm the text "Anyone at <company> can open this link".
8. Close the tabs. Give the user the chat URL with `?artifact=`, and ask them to have one teammate open it before sending it round: the agent cannot test another account's access.

## Ground a build estimate in real run history

When the user asks how long the work would take if Ardhan ran it (BE and FE):

1. Read `~/.ardhan/runs/*.json`, where `createdAt`/`updatedAt` are epoch milliseconds. Keep runs in stage `ready` or `done` on product repos (not harness dogfood runs) and compute minutes per run. State the observed range (e.g. "15-80 min per run of one to three tasks").
2. Split the work into one run per repo side (FE, BE), in dependency order. For each run, give:
   - whether it needs new backend: check whether the app service still reads fixtures or demo data, and whether the CMS has the endpoint;
   - the run time;
   - the human time: real test, design check, MR review.
3. Sum into two headline totals: the part that can start now, and everything including the blocked parts. List the product decisions that block the rest.
4. Label the numbers as estimates from past run times, not measured on this work.
5. Add the estimate to the artifact as its own `<section>` before `</main>`, styled with the page's CSS variables and written in plain English. Re-check that it renders.
