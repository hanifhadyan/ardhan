Sources: ECC skills/vue-patterns/SKILL.md at pinned rev 4adeee6732a12d1540f49a4d50a38ce8c97f9a53 (MIT), shortened.

# Vue 3 and Nuxt

Match the repo first: check the Vue version in package.json, whether it uses `<script setup>`, Pinia, Vue Router or Nuxt, and follow the nearest existing component. Vue 3.5 notes below apply only if the repo is on 3.5 or later.

Components
- Use `<script setup lang="ts">`. Order: imports, props and emits, composables, local state, computed, methods, watchers, lifecycle hooks.
- Type props with `defineProps<Props>()` and `withDefaults`. Type emits with `defineEmits<{ select: [id: string] }>()`. Use `defineModel()` (3.4+) for v-model.
- Never mutate a prop. Emit an event or use v-model.
- Keep presentational components free of API calls and store access. Fetch and own state in a container or a composable.
- Component files are PascalCase and multi-word. Composables are `useXxx.ts`.
- Do not write new Options API or mixins in Vue 3 code. Replace a mixin with a composable.

Reactivity
- Use `ref()` for state that gets replaced wholesale. `reactive()` breaks when the whole object is reassigned.
- Before 3.5, destructuring `defineProps()` loses reactivity: use `props.x` or `toRefs`. From 3.5 it stays reactive, but `watch` needs a getter: `watch(() => count, ...)`.
- Use `computed` for derived values, not a watcher that writes to a ref.
- A watcher that starts async work needs cleanup: `onCleanup` or `onWatcherCleanup()` (3.5+), so stale responses cannot overwrite newer ones.
- When route params change but the component stays mounted, watch `computed(() => route.params.id)` and refetch.

Composables
- Accept reactive input with `MaybeRef` and `toValue()`. Return refs or computed, not plain values.
- No side effects at module scope: they are shared across instances. Register in `onMounted`, clean up in `onUnmounted`.

State and router
- `ref` for local state, props and emits for parent-child, provide/inject for theme and config, Pinia for shared global state.
- Pinia: setup-store syntax. Every async action handles loading, success and error, and resets loading in `finally`.
- Lazy-load route components with `() => import(...)`. Guards return a route location, for example a login route with a redirect query.

Templates
- `v-for` needs a stable `:key` from the data id, never the index.
- Never `v-if` and `v-for` on one element: filter in a computed first.
- `v-show` for frequent toggles, `v-if` for rare ones.
- `v-html` with user content is an XSS hole: sanitize it or render text.
- `useTemplateRef()` (3.5+) for template refs. `useId()` for form ids that must match between server and client.

Nuxt
- Auto-imports work only in Nuxt. Elsewhere import `ref`, `computed` and the rest.
- `useAsyncData` and `useFetch` need a unique `key`. Do not call `$fetch` in setup for data that renders on the server; it fetches twice.
- Secrets go in server-only `runtimeConfig`; only `runtimeConfig.public` reaches the client.
- Validate server route input, for example `getValidatedRouterParams` with a schema.

Tests
- Vitest and Vue Test Utils: mount the component, assert rendered text and emitted events (`wrapper.emitted('select')`), not internal state.
- Create a fresh Pinia per test with `setActivePinia(createPinia())`, or use `@pinia/testing`.
- Browser flows belong in the e2e skill and the repo's Playwright setup.
