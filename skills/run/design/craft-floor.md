Sources: pbakaus/impeccable skill/reference/craft-floor.md and the Modes section of skill/SKILL.src.md at pinned rev b49177d32788f2dc585c42831d845dacf1ebed2c (Apache-2.0), shortened; the tooling steps are removed.

# Craft floor for a new page or a redesign

The brief's own words win: an acceptance criterion, a supplied design image, pinned fonts, palette, era or materials beat anything here, with no exception. Do not announce this checklist; build the page, then check it.

## Pick the mode first

The mode names what the visitor's success looks like on this surface. Choose it from the surface asked for, not from the product: a tool's landing page is Persuade; a docs index is Read.

- Persuade: the visitor decides and acts. Landing pages, marketing, pricing. Earn attention and action. Ship real imagery when the brief needs it.
- Operate: the visitor completes a task. App UI, dashboards, editors, admin, settings. Scanability, consistency and native expectations outrank expression. Brand lives in precise details.
- Read: the visitor understands something. Docs, articles, guides, changelogs. Structure for comprehension first, then make the reading worth staying in.
- Experience: the visitor is inside the work. Portfolios, galleries, showcases. Let the artifact lead from the first viewport; the interface recedes.

Persuade and Experience take bold, distinct work with a point of view. On Operate and Read, ambition shows as precision and restraint, and patterns the visitor already knows earn their place.

## Redesign versus refinement

Refinement keeps the identity, behavior, copy and everything outside the scope. A redesign keeps product truth, content, function and constraints, and treats the old look as evidence of what to leave behind: replace it, do not polish it. Keep factual copy as it is and add no claims the brief did not give.

## Verify

Each item is a check on the built result, not an intention. When this brief lets you run commands and the page can render, look at it at the sizes it ships at and run all the checks in one look. In a read-only brief, check each one by reading the markup and CSS.

- Contrast: body and placeholder text at least 4.5:1, large text at least 3:1. On a colored surface tint secondary text from that hue or the foreground, never gray.
- Depth: shadows carry an offset and a soft blur. A zero-offset colored halo is decoration.
- Spacing: tight groups, generous separation, more space above a heading than below it.
- Type: body measure 65 to 75ch, display size at most 6rem, tracking no tighter than -0.04em (-0.02 to -0.03em usually reads better), balanced headings, clear steps in scale and weight. Try the real copy at every breakpoint and fix what overflows.
- Motion: one authored moment, not scattered effects and not the same entrance on every section. Exponential ease-out, from a default that is already visible. Blur, backdrop-filter, clip-path, mask and shadow belong to the palette when they stay smooth.
- Controls: enabled controls show a hover state, and every control does what its label says. Check it by using it.
- Browser surfaces: text selection, the caret, scrollbars, focus rings, underline offset and tabular numerals ship with browser defaults that belong to no design system. Theme them from the palette.
- Copy: the product's own language. Controls name their action; errors name the problem and the recovery.
- Coverage: every requirement in the brief is present and easy to find within seconds.

## Refuse

These are the category's defaults, not bans: an acceptance criterion or a supplied design can earn any of them, and then you keep it as asked. Reaching for one when the choice is free means you were not deciding. Rewrite the element instead of softening it.

Page scaffolds
- Same-size cards of icon, heading and text as the page structure. Cards are the lazy container; nested cards are always wrong.
- The hero-metric template: big number, small label, supporting stats, accent.
- A kicker or eyebrow above a heading. By default delete the label and let the heading carry the weight; keep it when an acceptance criterion or a supplied design asks for it.
- Section numbers (01 / 02 / 03), unless the sequence itself tells the reader something.
- A modal for a task that needs neither interruption nor protected focus.

Surface habits
- Gradient text. Emphasis comes from weight or size.
- Glass and blur as decoration rather than as a specific effect.
- A bar down one side of a rounded box (one-sided border, inset shadow or pseudo-element), in any color or state. Use a full border, a tint, or a leading icon or label.
- Hard offset shadows (`box-shadow: 4px 4px 0`) outside a world that is really neobrutalist.
- Sparklines, progress rings and soft-shadowed rounded rectangles standing in for content.
- Monospace as a costume for "technical" rather than for code, data or measurement.
- A system display face (Impact, Arial Black, the platform sans) as the display voice. Source and self-host a face whose character matches the design; the closest installed font is a failure, not a fallback.
- Unicode glyphs or emoji standing in for an icon system. Draw icons from a real library or authored SVG, in one stroke and weight.
- Geometric masks standing in for organic contours. A circle or polygon cutout approximating a photo subject reads worse than omitting it.
- Light or dark picked by category. Pick it from the use scene: who, where, under what light.
- Elevation declared twice. Use a border or a shadow, not a 1px border under a wide soft shadow. Card radii stay at 12 to 16px; pills are for small controls.
- Sketch-style SVG scenes and `feTurbulence` grain. Real illustration or none. Crisp vector shapes, diagrams and animated linework are fine.
- Stripes and grid overlays as backgrounds, unless a canvas, map, blueprint or measuring tool sits under them. Texture comes from the subject's world.
- Invented claims or numbers. Label illustrative values honestly.

The floor holds the mechanics; it never picks the direction. With every check green, spend the page on the chosen world, and when torn between refined and bold, be bold.
