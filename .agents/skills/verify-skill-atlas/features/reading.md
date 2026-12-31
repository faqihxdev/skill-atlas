# Reading

Selecting a skill or note opens its rendered text at once, with other files at most two clicks away, one-step return from followed links, wide reading mode, and rendered line jumps.

## Sub-features

- `read-default` opens a skill's rendered `SKILL.md` or a note's text in one click, hiding the tab bar when a node has only Details.
- `read-switcher` switches between a skill's files from the sticky file rail without leaving Read; omitted for single-file skills and notes.
- `read-links` follows local markdown links and returns with one Back click or browser Back.
- `read-line` opens markdown findings on the rendered block holding the line (or a frontmatter box for frontmatter lines) with focus moved there, and keeps the line when switching to Source.
- `read-frontmatter` shows a SKILL.md's frontmatter as a card of fields above its text, falling back to the numbered box when the YAML does not parse.
- `read-style` draws links blue, inline code as green pills, syntax-highlighted fenced code blocks and source files, and tables in a rounded frame, legible in both themes.
- `read-formats` shows CSV/TSV/TAB files as scrollable tables, JSON/JSONL/YAML/TOML files as collapsible typed trees, and SVG files as safe non-script `<img>` previews with `Rendered | Source`.
- `read-diagram` draws a Mermaid flowchart in the organic layout, with an `Organic | Flow` switch in the diagram header and the full-size view that both views share. The full-size view zooms with `+`, `-`, `0` or `F`, and Ctrl with the wheel.
- `read-copy` copies a fenced code block, whose button shows under the pointer or focus, and always on touch.
- `read-outline` jumps to a section of a file with three or more headings.

## How to get to it (user POV)

- Click any skill or note card on the map, pick one from search, or click a finding with a file line.

## Driving it with Playwright

Preconditions: the baseline.

- **One-click read.** Click `[data-card-main="skill:alpha"]`. `Read` is selected and `aside .prose` shows the `Alpha` heading.
- **File switcher.** Open `[data-file-switcher]` and pick `[data-switcher-file="references/orphan.md"]`. The `Nobody links here` heading appears.
- **Link and back.** Return to `SKILL.md`, click the `the guide` link, verify `Guide`, then click `Back to SKILL.md` to return to `Alpha`. Clicking an inline code path (`references/guide.md#guide`) also opens `references/guide.md` at `Guide`, and `Back` returns cleanly.
- **Code copy.** Hover alpha's `.code-block`. `Copy code` appears in the row above the code, across from the `sh` label, and a click copies the block's text alone.
- **Section outline.** Click `[data-card-main="doc:REGISTRY.md"]`, then `Jump to section`, and pick `MCPs` in the dialog named `Sections`. The heading takes the quiet block mark and focus, and `Back to REGISTRY.md` returns. `alpha`'s `SKILL.md` has too few headings for the button.
- **Overlay scrollbars.** At a short viewport (`1440x340`), `<aside>` reserves 0 px of native scrollbar gutter (`offsetWidth === clientWidth`), `.scroll-bar[data-orientation="vertical"]` sits at `opacity: 0` at rest, reveals (`data-scrolling` and `opacity > 0.9`) on wheel scroll, and dragging `.scroll-thumb` scrolls `<aside>`.
- **Widen and Escape.** Click `Widen panel for reading` then `Return panel to narrow width`. Press `Escape`; the inspector closes in one press.
- **Line jump.** Open an `alpha, SKILL.md line` finding with the keyboard. `aside .prose [aria-current="location"]` appears with `data-line-mark="true"`, holds focus without drawing a focus ring, and keeps `[aria-current="location"]` when switching to `Source`.
- **Finding note.** With motion on, open the `REGISTRY.md` finding from the summary at 1440x320, then at 667x375, where the sheet grows as it opens. Once the page rests, `[data-finding-callout]` starts below every sticky `[data-sticky]` bar with nothing on top of it. Then open `alpha`'s finding on line 12 and press `]`: the next one has a file but no line, and focus moves to the panel's selected tab. From the first finding, `[` goes to the last in the summary's order.
- **No-file node.** Click `[data-card-main="tool:helper.ps1"]`. No `[role="tablist"]` is rendered.
- **Frontmatter card** (journey `reader-style`). Click `[data-card-main="skill:gamma-skill"]`. The group named `Frontmatter` lists its keys in file order, with `version` and `tags` indented under `metadata` and the tags `demo` and `fixture` as chips in one row. The text has no `---` and no `.frontmatter-box`.
- **Reader colours** (journey `reader-style`). In both themes, the `the spec site` link takes `--color-link` and `p > code` takes `--color-code`, each at least 4.5:1. `.table-wrap` has an 8 px radius and scrolls sideways, and cells have 12 px side padding. Opening the `Registry lists a skill` finding marks a table row inside the frame, and an `alpha, SKILL.md line 11` finding marks a paragraph whose code and broken link stay at least 4.5:1. Fenced code and source files highlight syntax tokens with at least 4.5:1 contrast and no background fill on tokens.
- **Diagram layouts** (journey `diagram`). Click `[data-card-main="skill:gamma-skill"]`. `aside figure.mermaid-figure` has `data-layout="organic"` and `Organic` is pressed in the group named `Diagram layout`. Its SVG has five `g.node` boxes that do not overlap, three edge labels with text that sit off the boxes, the `Merge` and `Watch` boxes inside the `g.cluster` frame, and no `NaN`. Press `Flow`: `data-layout` turns `dagre` with another `viewBox`, and the same checks hold. Press `Organic` to return. `Open diagram full size` shows the region `Diagram canvas` with the same layout; `+` zooms in and `0` fits it again, `Flow` there switches it, and after `Escape` the panel's figure is `dagre` too. No console errors, in both themes.
