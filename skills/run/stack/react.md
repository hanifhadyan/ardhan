Sources: vercel-labs/agent-skills skills/react-best-practices/SKILL.md and skills/composition-patterns/SKILL.md at pinned rev 5a37a6329fbad3666c3207392a6a7c0110e92efb (SKILL.md frontmatter says MIT), merged and shortened.

# React and Next.js

Match the repo first: React version, router (Next app router, pages router, Vite), data layer and component style. Follow the nearest component. Rules are listed by impact; fix a high-impact item before polishing a low one.

Waterfalls (highest impact)
- Run independent awaits together with `Promise.all`. Do not await one fetch before starting an unrelated one.
- Move an `await` into the branch that uses it. Check cheap sync conditions before awaiting a flag or remote value.
- In route handlers and server components, start promises early and await late.
- Stream slow content with `<Suspense>` boundaries instead of blocking the whole page.

Bundle size
- Import from the module that defines the symbol, not a barrel file (`index.ts` re-exports, big icon packs).
- Load heavy or rarely used components with `next/dynamic` or `React.lazy`. Load analytics and logging after hydration.
- Use statically analyzable import and file paths. A computed path pulls a broad bundle.

Server side (Next app router, RSC)
- Authenticate and authorize every server action like a public API route. A server action is a reachable endpoint.
- Pass client components only the fields they render. The whole prop object is serialized into the page.
- Use `React.cache()` to dedupe a fetch within one request. No mutable module-level state for request data: it leaks between requests.
- Use `after()` for work that must not block the response (logging, analytics).

Client data
- Use a deduplicating fetch layer (SWR or the repo's query library) rather than hand-written `useEffect` fetches.
- Version and minimize what goes in localStorage. Passive listeners for scroll and touch. One shared global listener, not one per component.

Re-renders
- Derive values during render. Do not mirror props or state into another state with an effect.
- Put interaction logic in the event handler, not in an effect that watches state set by that handler.
- Use primitive effect dependencies. Use functional `setState` (`setN(n => n + 1)`) so callbacks stay stable.
- Pass a function to `useState(() => expensive())` for costly initial values.
- Never define a component inside another component: it remounts every render.
- Use `startTransition` or `useDeferredValue` for non-urgent updates. Keep fast-changing values in refs when they do not drive the UI.
- Memoization only where a measured cost exists. Do not memo simple primitive expressions.

Rendering
- Conditional render with a ternary or an explicit boolean. `count && <X/>` prints `0`.
- Hoist static JSX and default non-primitive props out of the component.
- Hydration mismatches: do not read `window`, `Date.now()` or random values during the first render. Use an effect or a deliberate suppress for known cases.

Composition
- Do not add boolean props to switch behavior (`isEditing`, `isThread`, `isCompact`). Make explicit variant components, or compose children.
- Complex widgets: a compound component with a shared context (`Composer.Provider`, `Composer.Input`, `Composer.Submit`).
- The provider is the only code that knows how state is stored. Expose a plain interface of `state`, `actions` and `meta`, so the UI can swap the implementation.
- Lift state into a provider when siblings outside the main tree need it.
- Prefer `children` over `renderHeader`/`renderFooter` props.
- React 19 only: `ref` is a normal prop (no `forwardRef`), and `use(Context)` replaces `useContext`. Do not use these on React 18.

Check
- Checks: the repo's typecheck, lint and test scripts. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead. For a performance claim, measure; do not report a speedup you did not see.
