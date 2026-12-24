Sources: new (no upstream; written for this repository).

# Match the existing UI

Change the UI so it looks like it was always part of this app.

- Find the nearest existing screen or component that does a similar job and copy its structure, class names and file layout.
- Use the app's own design tokens, theme variables, components and spacing scale. Reuse a shared component before you write new markup. Add no new color, font size, radius or shadow value when a token exists.
- Do not add a UI library, icon set or font the project does not already use.
- When the goal names a design image, open it and compare the built result with it: layout, hierarchy, spacing, copy and states. Where the image and the existing UI disagree, follow the image for what it shows and the app for the rest.
- Keep the change inside the scope. Leave unrelated styling as it is.
- Check long text, narrow widths and missing data. Report anything you could not look at.
