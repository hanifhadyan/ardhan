Sources: jakubkrehel/skills better-layout, better-colors, better-accessibility, better-writing at pinned rev 672ae44ace6aaed65b86cbb1e2fd6fbea0e79578 (MIT); ibelick/ui-skills baseline-ui at pinned rev 49289efa4ce27c3c174f9c90731c6ce4013830eb (MIT); dammyjay93/interface-design SKILL.md "Visual Hierarchy" at pinned rev 2f9be3206855bcb2d1d0af262c8bae25cba6658d (MIT); merged, shortened and rewritten for any stack, plus rules from this repository's own runs.

# UI principles

Use these on every UI change, together with the stack's design guide. The project's own components, tokens and spacing scale come first; the numbers here apply only where the project has none. Build it right the first time: the reviewer checks the same list.

Hierarchy
- Name the view's one main action before you build. It gets the one filled style; peers stay neutral. More than 3 secondary actions go behind a menu.
- Order by importance: most important content at the top and leading edge; within a row, identity first, actions and metadata last. Visual order matches DOM order.
- A destructive action never sits above or looks stronger than the main action. Put it last, in the shared danger outline or danger text style. The filled danger style belongs only to the confirm step, next to a Cancel that comes first and gets focus.

Layout and spacing
- Every block on a page shares one left and one right edge. A section does not add its own side padding on top of the page padding.
- Gaps come from the project's spacing scale and mean something: the gap between groups is at least the gap inside a group (for example 16 inside, 24 between). Group with space before lines.
- Size text containers with max-width or min-height, never a fixed width or height. Check the real target width (a 320 px popup, a phone): no label wraps by accident, nothing clips or scrolls sideways.

Honest states
- Build every state the screen can be in: loading, empty, error, success, signed out, disabled, read-only.
- Loading shows the final layout disabled (or a skeleton), never a blank body and never a state that may be wrong (a Sign In button before the session check ends).
- Disabled means unavailable: native `disabled`, no hover or press effect, default cursor. Read-only must not look editable: no focus glow, a muted surface.
- Errors appear next to where the action happened, say what went wrong and the next step, and keep what the user typed. A failed action never closes silently.
- An empty state says why it is empty and gives one next action.

Components and consistency
- Use the project's shared components and their variants. Do not restyle a shared component from a page (no doubled classes, no `!important` colour). When the shared component is wrong, fix it there and check its other users.
- One colour, one meaning across the app; never colour alone, pair it with text or an icon.
- Destructive or irreversible actions use the platform's modal dialog (`<dialog>` with `showModal()`, or the library's AlertDialog): focus moves in, Escape cancels, focus returns to the opener.

Accessibility
- Every control works by keyboard and shows a visible `:focus-visible` ring with 3:1 contrast. Never `outline: none` without a replacement.
- Icon-only buttons have an accessible name; form controls have labels.

Motion
- Add no animation the task did not ask for. A design with no motion means static screens: motion only links states, never changes layout, colour or content. None on 100+/day or keyboard actions.
- Where each kind fits:
  - Always: under `prefers-reduced-motion` keep opacity and colour, drop movement.
  - Exit: toasts, modals, dropdowns, removed items, dismissed banners.
  - Layout: lists that add, remove, filter or reorder; accordions; tabs. Not long lists.
  - Rolling numbers: stats, totals, prices, counters. Not values updating every second.
  - Stagger: first load of a grid or list, 30-50 ms per item, at most 6.
  - Spring: sheets, drawers, drag and swipe, toggles.
  - Morph: button to loading to success, sliding tab indicator.
  - Shared element: one key flow at most (list card to its detail page).
- Stagger, spring, morph and shared element only when the task or design names them.
- Animate only `transform` and `opacity`, ease-out, interruptible; feedback under 200 ms, other UI under 300 ms. Use the project's motion library if installed, else CSS; add no dependency for motion.

Before you finish
For each new or changed state, walk this list and write one line per heading in your summary: what you checked and how (screenshot at the real width, computed style, or code). Say plainly what you could not check.