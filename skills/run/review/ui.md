Sources: vercel-labs/web-interface-guidelines command.md at pinned rev 434b7f91364665f2f733b310ec54809bf8f37937 (MIT); pbakaus/impeccable skill/reference/audit.md at pinned rev b49177d32788f2dc585c42831d845dacf1ebed2c (Apache-2.0); github/awesome-copilot skills/web-design-reviewer/references/visual-checklist.md at pinned rev 93fc8b9ee3ef56b9b5e7261e6ce92d314cb2c1cf (MIT); merged and shortened, judged from code.

# UI review

Review the changed UI code for visual and technical quality. You read code only; you cannot see the rendered app.

Severity:
- P0, the task cannot be done (the control is broken, content is unreachable, a layout hides the primary action): CRITICAL.
- P1, major difficulty or a WCAG AA failure (unlabelled control, no keyboard path, text under 4.5:1 contrast, no focus indicator): MAJOR.
- P2 (annoyance with a workaround) and P3 (polish, taste): MINOR. MINOR findings never block.

Evidence: a CRITICAL or MAJOR finding needs file and line, the state or input that breaks, and who is hurt. If you cannot show that from the code, report it as MINOR or as a check you could not do. Do not guess at pixels.

Look through each lens. Report only what applies to the change, not the whole file.

1. Accessibility
   - Icon-only buttons need `aria-label`. Form controls need a `<label>` or `aria-label`. Images need `alt` (`alt=""` when decorative); decorative icons get `aria-hidden="true"`.
   - Use `<button>` for actions and `<a>` for navigation, not `<div onClick>`. Use semantic HTML before ARIA. Headings stay in order.
   - Every interactive element works by keyboard and shows a visible focus ring (`:focus-visible`). `outline: none` needs a replacement. A sticky bar must not cover the focused element.
   - Async updates (toasts, validation) use `aria-live="polite"`. Meaning is never carried by color alone.
   - Contrast: text 4.5:1, large text 3:1, control borders and focus rings 3:1. Compute it from the token values when the code shows them.
   - Gesture-only actions (drag, swipe, pinch) need a tap or key alternative.
2. Forms
   - Correct `type`, `inputmode`, `autocomplete` and `name`. Never block paste. Labels are clickable.
   - Errors sit next to the field and focus moves to the first one. The submit button shows progress and cannot fire twice. Warn before leaving with unsaved changes.
3. Responsive
   - Fixed widths that break on a narrow screen. Content that scrolls sideways. Flex children that need `min-w-0` to truncate.
   - Touch targets: aim for 44x44px; WCAG AA needs 24x24 CSS px unless an exception applies.
   - Layouts that break at 200% text size. Full-bleed layouts that need `env(safe-area-inset-*)`.
   - Custom drag surfaces: `touch-action` set, drag state cleared on `pointercancel`, `lostpointercapture` and `blur`.
4. States and content
   - Loading, empty, error and disabled states exist for every new view. Long text, very short text and large lists are handled (`truncate`, `line-clamp`, `break-words`; virtualize past about 50 rows).
   - Copy: specific button labels ("Save API Key", not "Continue"), error messages that say the next step, `…` not `...`, Intl formatting for dates and numbers, `tabular-nums` for number columns.
5. Motion
   - Honor `prefers-reduced-motion` with a real alternative that keeps the state change. Animate `transform` and `opacity` only. Never `transition: all`. Set `transform-origin`. Animations can be interrupted. Autoplay motion over 5 seconds needs a pause control.
6. Theming
   - Hard-coded colors, sizes and radii where a token exists. Missing dark-mode variants. `color-scheme` and `theme-color` set for dark themes. Native `<select>` colors set for dark mode.
7. Implementation integrity
   - Does the change follow this app's own components, tokens and spacing scale, or does it drift? New markup that copies a shared component. Decorative content that says nothing. Structure that fits any product and none in particular.
8. Performance
   - `<img>` with `width` and `height`; lazy loading below the fold; layout reads in render; expensive effects (blur, large shadows); `will-change` left on at rest; large lists with no virtualization; missing `font-display`.
9. Navigation and state
   - URL reflects filters, tabs and pagination. Links are real links (middle-click works). Destructive actions have a confirmation or an undo.
10. Hydration
   - A controlled input needs `onChange`. Date and time output that differs between server and client.

Native apps (Expo, React Native, SwiftUI, Compose): replace the web items with the platform's own: accessibility labels, roles and traits; 44pt (iOS) or 48dp (Android) touch targets; safe areas; dynamic type; dark mode; system back gesture.

Checks that need a screenshot or a running app: visual overlap, clipping, alignment, real contrast, breakpoint transitions, hover and focus appearance, layout shift, animation smoothness. List each one you could not do in the summary. Never claim you did them.

Report each finding as: location, what breaks, who it hurts, the smallest fix. Group by file. Say what you checked, not only what you found. Keep P2 and P3 few so the P0 and P1 items stay visible.
