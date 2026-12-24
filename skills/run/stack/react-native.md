Sources: vercel-labs/agent-skills skills/react-native-skills/SKILL.md and its rules/ at pinned rev 5a37a6329fbad3666c3207392a6a7c0110e92efb (SKILL.md frontmatter says MIT), shortened.

# React Native and Expo

Match the repo first: Expo SDK or bare React Native, router (expo-router or React Navigation), styling (StyleSheet or Nativewind), and the libraries already installed. Do not add a native dependency the project lacks without saying so: it needs a native rebuild.

Rendering crashes
- Strings must sit inside `<Text>`. `<View>Hello</View>` crashes at runtime.
- `cond && <X/>` with a number or empty string renders it as text and can crash. Use a ternary or `!!cond`.

Lists (highest impact)
- Large lists: `FlashList` or `FlatList`, never `ScrollView` plus `map`. Give each row a stable key. Use `getItemType` for mixed row kinds.
- Memoize row components. Pass primitives to rows, not fresh objects.
- Keep callbacks and style objects stable: no inline arrow functions or inline style objects created per row. Move shared handlers outside render.
- Do expensive work (formatting, sorting, parsing) outside row render.
- Size list images to their display size, use `expo-image`.

Animation
- Animate `transform` and `opacity` only. Width, height, top and margin run on the JS thread and layout.
- Use Reanimated shared values and `useDerivedValue` for derived motion. Do not call `setState` per frame.
- With the React Compiler, read and write shared values through `.get()` and `.set()`, and destructure functions from objects before use.

UI
- `Pressable` over `TouchableOpacity`. `expo-image` over `Image`.
- Native navigators: native stack and native tabs, not JS stack or JS bottom tabs, when native feel matters.
- Safe areas: use `contentInsetAdjustmentBehavior="automatic"` on the root ScrollView or the safe-area-context hooks. Do not hardcode inset numbers.
- Measure with `onLayout`, not `measure()` in render. Use native modals and context menus where available.
- `StyleSheet.create` or the repo's Nativewind setup. Do not mix both in one component.

State
- Subscribe to the smallest slice of a store. Do not subscribe to state that only a callback reads.
- Show a fallback on the first render instead of `null` while data loads.
- Keep one source of truth. Do not mirror scroll position or derived values into state.

Monorepo
- Native dependencies (reanimated, gesture-handler, expo modules) must be installed in the app's own package.json. Autolinking scans only the app's `node_modules`.
- Use one version of each dependency across packages.

Config
- Custom fonts load through the Expo config plugin (`expo-font`), not at runtime, so they exist at first paint.
- Hoist `Intl.NumberFormat` and `Intl.DateTimeFormat` to module scope: building them per render is slow on device.
- Import design-system pieces from the project's one design-system folder.

Check
- Checks: the repo's typecheck, lint and test scripts. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead. You cannot run a simulator here: say which behavior you only read from code and did not see on a device.
