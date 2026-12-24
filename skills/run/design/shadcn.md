Sources: shadcn-ui/ui skills/shadcn/SKILL.md at pinned rev 055aa6b7837b1808456a24beb4c97a677864aa82 (MIT), cut to component use, composition and styling rules; the CLI part is conditional.

# shadcn/ui

Components are added to the project as source code, so read them in the project before you use or change one. The project's `components.json` gives the settings: `aliases` (use the real alias prefix in imports, such as `@/` or `~/`, never hardcode one), `rsc` (when true, a component that uses `useState`, `useEffect`, event handlers or browser APIs needs `"use client"` at the top), `tailwind.css` (the global CSS file with the variables: edit it, never create another), `style`, and `iconLibrary` (import icons from that library, never assume `lucide-react`). `@theme inline` in the CSS file means Tailwind v4; otherwise the config is `tailwind.config.js`.

## Principles

1. Use existing components first: the installed ones under the `ui` alias path, then the project's registries, before writing custom UI.
2. Compose, do not reinvent. A settings page is Tabs, Card and form controls. A dashboard is Sidebar, Card, Chart and Table.
3. Use semantic colors: `bg-primary`, `text-muted-foreground`. Never raw values such as `bg-blue-500`.

## Styling and Tailwind

- `className` is for layout, not for styling. Never override a component's colors or typography.
- No `space-x-*` or `space-y-*`. Use `flex` with `gap-*`; for a vertical stack, `flex flex-col gap-*`.
- `size-*` when width and height are equal: `size-10`, not `w-10 h-10`.
- `truncate`, not `overflow-hidden text-ellipsis whitespace-nowrap`.
- No manual `dark:` color overrides. Semantic tokens (`bg-background`, `text-muted-foreground`) already adapt.
- `cn()` for conditional classes, not template-literal ternaries.
- No manual `z-index` on Dialog, Sheet, Popover and the like: they handle their own stacking.

## Forms and inputs

- Forms use `FieldGroup` and `Field`. Never a raw `div` with `space-y-*` or `grid gap-*` for form layout.
- Inside `InputGroup` use `InputGroupInput` and `InputGroupTextarea`, never a raw `Input` or `Textarea`. A button inside an input is `InputGroup` plus `InputGroupAddon`.
- An option set of 2 to 7 choices is a `ToggleGroup`, not a loop of `Button` with manual active state.
- Related checkboxes or radios sit in `FieldSet` with a `FieldLegend`, not a `div` with a heading.
- Validation: `data-invalid` on `Field` and `aria-invalid` on the control. Disabled: `data-disabled` on `Field` and `disabled` on the control.

## Composition

- Items always sit inside their group: `SelectItem` in `SelectGroup`, `DropdownMenuItem` in `DropdownMenuGroup`, `CommandItem` in `CommandGroup`.
- A custom trigger uses `asChild` (Radix) or `render` (Base UI). Check which primitive library the existing components import.
- Dialog, Sheet and Drawer always need a title (`DialogTitle`, `SheetTitle`, `DrawerTitle`) for accessibility. Use `className="sr-only"` when it is visually hidden.
- Use the full Card composition: `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`. Do not dump everything in `CardContent`.
- `Button` has no `isPending` or `isLoading`. Compose `Spinner`, `data-icon` and `disabled`.
- `TabsTrigger` goes inside `TabsList`, never directly in `Tabs`. `Avatar` always has an `AvatarFallback`.
- Use a component, not custom markup: `Alert` for callouts, `Empty` for empty states, `Separator` instead of `<hr>` or a border-top `div`, `Skeleton` for loading placeholders (no custom `animate-pulse` divs), `Badge` instead of a styled span.
- Toasts follow the project: `toast` from the `toast` component on Base UI projects, `toast()` from `sonner` on Radix and React Aria projects.
- Chat UI composes the chat primitives: `MessageScroller` (owns scroll, streaming follow and jump-to-latest), `Message`, `Bubble`, `Attachment`, `Marker` for system notes and dividers, and `Trace` for assistant activity. No hand-rolled bubble `div`s or scroll hooks.

## Icons

- An icon in a `Button` takes `data-icon="inline-start"` or `data-icon="inline-end"`.
- No sizing classes on icons inside components (`size-4`, `w-4 h-4`): the component sizes them.
- Pass icons as objects, `icon={CheckIcon}`, not as string keys.

## Patterns

```tsx
// Form layout: FieldGroup + Field, not div + Label.
<FieldGroup>
  <Field>
    <FieldLabel htmlFor="email">Email</FieldLabel>
    <Input id="email" />
  </Field>
</FieldGroup>

// Validation: data-invalid on Field, aria-invalid on the control.
<Field data-invalid>
  <FieldLabel>Email</FieldLabel>
  <Input aria-invalid />
  <FieldDescription>Invalid email.</FieldDescription>
</Field>

// Status colors: Badge variants or semantic tokens, not raw colors.
<Badge variant="secondary">+20.1%</Badge>
```

## Choosing a component

- Action: `Button` with a variant. Inputs: `Input`, `Select`, `Combobox`, `Switch`, `Checkbox`, `RadioGroup`, `Textarea`, `InputOTP`, `Slider`. Two to five options: `ToggleGroup`.
- Data: `Table`, `Card`, `Badge`, `Avatar`, `Chart` (wraps Recharts). Layout: `Card`, `Separator`, `Resizable`, `ScrollArea`, `Accordion`, `Collapsible`.
- Navigation: `Sidebar`, `NavigationMenu`, `Breadcrumb`, `Tabs`, `Pagination`. Menus: `DropdownMenu`, `ContextMenu`, `Menubar`. Command palette: `Command` inside `Dialog`.
- Overlays: `Dialog` (modal), `Sheet` (side panel), `Drawer` (bottom sheet), `AlertDialog` (confirmation). Tooltips and info: `Tooltip`, `HoverCard`, `Popover`.
- Feedback: `Alert`, `Progress`, `Skeleton`, `Spinner`, toasts. Empty states: `Empty`.

## Components that are not installed yet

Check the installed components before adding any: do not import one that is missing, and do not add one that is already there. After adding a component or block, read the added files and check them against the rules above: a missing sub-component (a `SelectItem` without a `SelectGroup`), a missing import, wrong composition. Swap icon imports to the project's `iconLibrary`, and rewrite hardcoded `@/components/ui/...` imports in third-party registry files to the project's `ui` alias.

Use the CLI only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), read `components.json` and the installed files instead. Run it with the project's package runner (`npx shadcn@latest`, `pnpm dlx shadcn@latest` or `bunx --bun shadcn@latest`, by its `packageManager`):

- `npx shadcn@latest info --json` shows the project config and the installed components.
- `npx shadcn@latest docs <component>` prints the documentation and example URLs. Fetch them before you create, fix or debug a component, rather than guess its API.
- `npx shadcn@latest search` and `view` find registry items. `npx shadcn@latest add <component>` installs one; use `--dry-run` and `--diff <file>` first when it would touch files you changed.
- Do not guess a registry. When the brief names none, say which one you used. Never overwrite a changed component without the user's approval.
