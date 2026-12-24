Sources: expo/skills plugins/expo/skills/expo-native-ui/SKILL.md at pinned rev 88d9bd79f3fa8452a778fbac65bae162c0b32ce4 (MIT), cut to layout, styling and controls.

# Native-feeling Expo screens

Match the repo first: Expo SDK version, router, the libraries already installed, and the nearest existing screen. Do not add a native dependency the project lacks without saying so: it needs a native rebuild.

Every API and package named below applies only when package.json already has that package (or React Native itself) at a version that ships the API. Read package.json first. A bare React Native app (`react-native` without `expo`) and an older Expo or React version keep their existing equivalents: follow the nearest screen, and never import a package or call an API the installed versions lack.

Follow each platform's own design language: Apple Human Interface Guidelines on iOS, Material Design 3 on Android. Never dress one platform in the other's uniform: no FAB or ripple in iOS layouts, and no hand-built iOS chrome (back chevrons, large-title text, iOS-styled switches) on Android.

## Code style

- Imports at the top of the file. Kebab-case file names without special characters, e.g. `comment-card.tsx`.
- Prefer the path aliases in tsconfig.json over relative imports.
- Escape nested backticks and quotes correctly in template strings.

## Library preferences

- For a sheet, picker, slider, toggle, menu or grouped-form section, use `@expo/ui` when the project has it (it renders native SwiftUI and Jetpack Compose) before a React Native built-in or a community library. For short, fixed-length settings rows use its `List` and `ListItem`. For large or unknown-length lists (feeds, search results, catalogs) use `FlatList` or `FlashList`: the `@expo/ui` list is not virtualized.
- Never use modules removed from React Native: Picker, WebView, SafeAreaView, AsyncStorage. Never use legacy expo-permissions.
- `expo-audio` and `expo-video`, not `expo-av`.
- `expo-symbols` (`SymbolView`) for SF Symbols on iOS, not `@expo/vector-icons`. SF Symbols are Apple-only: Android needs a Material icon for every icon, never SF-only iconography.
- `react-native-safe-area-context`, not the React Native SafeAreaView.
- In an Expo project on SDK 50 or later, `process.env.EXPO_OS`, not `Platform.OS`; elsewhere keep `Platform.OS`. On React 19 or later, `React.use`, not `React.useContext`; on React 18 keep `useContext`.
- `expo-image` for images, not the intrinsic `img`. Never use intrinsic elements such as `img` or `div` unless inside a webview or an Expo DOM component.
- `expo-glass-effect` for liquid glass backdrops. `expo-blur` for blur.
- When `expo-router` is installed, `Color` from it for native semantic colors, not raw `PlatformColor`. Without it keep the project's own color approach.
- On SDK 56 and later, import navigation types from `expo-router/react-navigation`, not `@react-navigation/*`.

## Layout and responsiveness

- Wrap scrollable content in a ScrollView. A screen whose root is a FlatList or FlashList must not add an outer ScrollView. Full-bleed screens (camera, map, canvas) need neither.
- Use `contentInsetAdjustmentBehavior="automatic"` on ScrollView, FlatList and SectionList instead of `<SafeAreaView>`. On a Stack route with scrollable content, make that scroll view the first component in the route.
- Account for both the top and the bottom safe area insets, through stack headers, tabs, or the scroll view setting above.
- Use flexbox, not the Dimensions API. Measure the screen with `useWindowDimensions`, never `Dimensions.get()`.
- Prefer flex `gap` over margin, and padding over margin. When padding a ScrollView, use `contentContainerStyle` padding and gap, not padding on the ScrollView (it clips).
- Use the navigation stack title, never a custom text element on the page, for the screen title.
- Inline styles, not `StyleSheet.create`, unless reusing a style is simpler. CSS and Tailwind are not supported.
- `{ borderCurve: 'continuous' }` on rounded corners, except capsule shapes.

## Controls and behavior

- Prefer views with built-in haptics, such as the React Native `<Switch />` and `@react-native-community/datetimepicker`. Use `expo-haptics` conditionally, on iOS.
- Every enabled control performs its advertised action: search filters, Save saves, settings change behavior. An empty handler or a success alert is not an implementation. Local state is enough when the brief asks for a prototype.
- On scrollable forms and search results use `keyboardShouldPersistTaps="handled"`, so controls get the first tap. A form's primary action must never sit under the keyboard. Keep a draft when a save fails, show pending and failure states, and close the form only after the save succeeds.
- `<Text selectable />` on text that holds data a person might copy, and on error messages. Format large numbers (1.4M, 38k). Counters use `{ fontVariant: 'tabular-nums' }`.

## Colors

Only when `expo-router` is installed (see Library preferences), use `Color` from it: iOS UIKit colors under `Color.ios.*`, Android Material 3 colors under `Color.android.material.*` (static) or `Color.android.dynamic.*` (follows the wallpaper on Android 12 and later). They resolve on the device and adapt to light and dark mode and accessibility settings, so keep no separate light and dark hex tables. `Color` is platform-specific: wrap each value in `Platform.select` with a hex `default` for web, and keep the palette in one file such as `theme/colors.ts`.

```tsx
export const colors = {
  label: Platform.select({ ios: Color.ios.label, android: Color.android.dynamic.onSurface, default: "#000000" })!,
  systemBackground: Platform.select({ ios: Color.ios.systemBackground, android: Color.android.dynamic.surface, default: "#ffffff" })!,
}
```

- On Android, call `useColorScheme()` in any component that renders these colors, so it re-renders when the theme flips. iOS re-resolves them by itself.
- Do not pass `Color` or `PlatformColor` values into Reanimated styles: they are opaque native objects, not strings. Use static colors there.
- Some third-party props accept only `string` (for example `tintColor` on `expo-image`): cast, `colors.label as string`.

## Shadows

On React Native 0.76 or later, use the CSS `boxShadow` style prop, for example `{ boxShadow: "0 1px 2px rgba(0, 0, 0, 0.05)" }` (`inset` works too). On an older version keep the project's existing shadow styles; never mix both.

## Before calling a screen complete

Walk through its primary task, including one failure and its recovery when the screen loads or saves data. Check keyboard access and back or dismiss behavior. Try long titles, missing images, no search results and large system text: the required actions must stay reachable. Report what you exercised and what you could not run.
