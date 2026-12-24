Sources: pbakaus/impeccable skill/reference/critique.md and skill/reference/harden.md at pinned rev b49177d32788f2dc585c42831d845dacf1ebed2c (Apache-2.0); merged and shortened, judged from code.

# UX review

Review the changed flow from the user's side: can a person finish the primary action, and what happens when things go wrong. You read code only; you cannot see the rendered app.

Severity:
- P0, the task cannot be finished (a dead end, a lost submit, a state with no way out): CRITICAL.
- P1, major difficulty or a WCAG AA failure (no feedback after a destructive action, a form that wipes input on error, a flow no keyboard user can finish): MAJOR.
- P2 (annoyance with a workaround) and P3 (polish, taste): MINOR. MINOR findings never block.

Evidence: a CRITICAL or MAJOR finding needs file and line, the sequence or input that breaks, and what the user ends up with. If you cannot show that from the code, report it as MINOR or as a check you could not do. Opinion about taste is MINOR.

Method: name the primary action of the change. Walk it step by step through the code, as a first-time user, then as a user who hits an error, then as a keyboard-only user. Report where each one gets stuck.

Look through each lens. Report only what applies to the change.

1. System status. Loading, saving and success feedback for every async action. The user knows where they are in a multi-step flow. Validation shows as the user goes, not only on submit.
2. User control. A cancel or back on every form and modal. Undo or a confirmation before a destructive action. A way to clear filters and selections. Esc closes a dialog.
3. Error prevention and recovery. Constraints that stop invalid input. Messages that say what is wrong and the next step ("Email is missing @", not "Invalid input"), shown next to the cause. A failure does not wipe what the user typed. Double submit is blocked.
4. Consistency. The same action looks and works the same everywhere. The same words mean the same thing. Platform and app conventions hold.
5. Recognition over recall. Options are visible, icons have text labels, the current location is shown, nothing must be remembered from an earlier step.
6. Clarity. Plain words, no unexplained jargon, the first action is obvious. One primary action per view, a few secondary ones, the rest grouped.
7. Cognitive load. Count the choices at each decision point: up to 4 is fine, 5 to 7 needs grouping, 8 or more overloads. One decision per step. No important information that has to be kept in mind across screens.
8. Efficiency. Keyboard shortcuts and bulk actions where the task repeats. No extra steps for a low-risk action.
9. Minimal design. Every element serves the task. One clear hierarchy.

Hardening, the edges of the same flow:
- Text: very long names and titles, empty strings, one character, emoji, right-to-left text, long translations (allow 30 to 40 percent more space).
- Data: zero items, one item, thousands of items (pagination or virtualization), very large numbers, a missing field.
- Network and API: offline, slow, timeout, 400, 401, 403, 404, 429 and 500 each get a state with a retry or next step. A late response must not overwrite a newer one. Abort requests and clear timers on unmount.
- Permissions: no right to view, no right to edit, read-only. Say why.
- Concurrency: double click, two tabs, refresh in the middle of a flow, the back button. State is kept or the loss is explained.
- Loading states: first load, next page, refresh. Say what is loading.
- Internationalization: dates, numbers and currency through Intl; plural rules from the i18n library, not `count !== 1`; logical CSS properties for RTL.
- Input: client checks are a convenience, never the only check. Set `maxlength`, `type` and `pattern` where they help, with a visible hint.
- Interrupted gestures: a second pointer, `pointercancel`, release outside the control, window blur. The next tap works without a reload.

Checks that need the running app: real timing, perceived speed, the look of loading and error states, animation, layout at real widths. List each one you could not do in the summary. Never claim you did them.

Report each finding as: location, the step where the user is stuck, what they lose, the smallest fix. Say what you walked through, not only what you found. Keep P2 and P3 few so the P0 and P1 items stay visible.
