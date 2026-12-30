# Map

The owner sees every provider, instruction file, skill, MCP server and tool as a card, coloured by kind on its icon and lit connection lines.

## Sub-features

- `map-all` shows one card for each thing the scan found.
- `map-details` opens a card's details in the side panel.
- `map-file-count` marks a skill with more than one file with a quiet file icon and count.
- `map-fixed` keeps cards where the layout puts them; dragging pans the map.
- `map-groups` frames skills by their registry group and sub-group, and folds a group into one bar.
- `map-notes` colours notes teal, apart from purple instruction files in the same lane.

## How to get to it (user POV)

- Open the app. The map is the main view.

## Driving it with Playwright

Preconditions: the baseline.

- **All cards.** Count `[data-card-main]`. It equals the number of `nodes` in `/api/atlas`. The map uses the full viewport height (no `banner` landmark) and lane labels stay clear of the top edge. At rest (no hover, focus or selection), zero `.atlas-edge` paths render; hovering, focusing or selecting a card draws the same links, all its own, with those to providers, `REGISTRY.md` and `.mac-sync` included. Every non-empty lane heading shows its bracket count (`(N)`) baseline-aligned with the lane name, and the summary panel opens straight to Findings with no redundant count prose or map hint.
- **Controls and key.** On desktop, `<aside>` sits on the left and `<main aria-label="Map">` on the right. `[data-map-toolbar]` sits 12 px from both the top and the left edge of `<main aria-label="Map">`, at 1440 px and at 390 px, with two paired `.map-controls` pills: `[data-map-pill="global"]` holds search, `Chat with Claude`, provider lens, `Highlight on map` (when problems exist), rescan (showing status only when not live), and theme as compact icon buttons while live; `[data-map-pill="zoom"]` holds `Zoom out`, `Zoom in`, `Fit the whole map` and `Key to the map`. The map has no `.react-flow__minimap`, `.react-flow__panel` or `Map legend`. Neither lane labels nor cards sit under either pill on first load or after pressing `F`. With the lane labels panned right below the pills, docked Chat beside a wide panel (double-click `Resize the side panel` for `760 | 360 | 320`) or at 1200x800 wraps the pills onto two rows: the map moves down to clear them, and returns to the same transform once Chat closes. Opening `Key to the map` shows the popover below the button and inside the viewport, ending with the app's `Shortcuts`. Scrolling `Findings` keeps the sticky header cleanly above scrolled finding-row action icons.
- **Details.** Click `[data-card-main="skill:alpha"]`. A region whose name ends in `alpha` appears, and lit connection lines are solid with no arrowheads, taking the colour of the connected card's kind (blue to a skill, lime to an MCP server). The inspector's `[role="tablist"]` has `scrollHeight === clientHeight` at 1440 px and at 390 px with 200% text size, while overflowing tabs remain clickable. There is no `More options` menu in the inspector; `Provider lens` and `Highlight on map` remain directly clickable in the map toolbar while a card is open. Clicking the panel's `Close` returns focus to the card with no link lit and no card dimmed. With the pointer resting on `alpha`, `ArrowLeft` from `alpha` lights `beta`'s links, and a 1 px mouse move leaves them lit. With motion on, the light holds for 100 ms after the pointer leaves a card for the space beside it, and ends at once when it leaves the map.
- **Fit on a phone held sideways** (journey `map`). At 667x375 an open card expands the sheet by itself (`.panel-shell[data-expanded="true"]`). Press `F`: the sheet folds, `<main>` is at least 150 px tall, and every `[data-card-main]` sits inside it, clear of the controls.
- **Stepping** (journey `map`). Click `Highlight on map`. `Next highlighted card` or `]` goes to `1 / N` in `[data-map-focus-bar]` and on, `[` goes back, and that button's box and `Clear`'s are the same at every step. With the pointer resting on `beta`, `]` still lights the links of the card it steps to.
- **File count** (journeys `map` and `file-count`). No card has `[data-card-toggle]` or `[data-file-row]`. `alpha`'s card shows `[data-file-count]` reading `4` and its label includes `4 files`; `beta`, with one file, shows none and its label names no files. In both themes the count clears 4.5:1 and its icon 3:1 on a resting, raised (hovered), lit (blue wash) and dimmed `alpha` card; the ratios land in `contrast.txt`.
- **Fixed cards** (journey `map`). Drag from the middle of `alpha`'s card. The `.react-flow__node` transform of `alpha` stays the same, `alpha` and `beta` move on screen by the same amount, and no details open.
- **Groups** (journey `groups`). The fixture registry puts `beta` in `Coding workflow / Plan`, `alpha` in `Coding workflow / Build` and `delta` in `Research`, and leaves `gamma-skill` out. The `.group-frame` headers read Coding workflow `(2)`, Research `(1)`, Ungrouped `(1)` from top to bottom with each bracket count baseline-aligned with its name, the sub-group labels Plan and Build sit side by side, and every card sits inside its frame. Click `[data-group-toggle="group:coding workflow"]`: it sets `aria-expanded="false"`, its `aria-label` counts the skills and problems, no link lights while the pointer rests, and hovering it then lights the links of the folded skills. With motion on, folding and unfolding it, also halfway through, returns every frame to its place, leaves no `[data-gliding]` or inert copy of a card behind and posts nothing to `/api/client-errors`. The fold survives a reload. Selecting a folded skill from search, a finding or `?node=skill:beta` opens its group again. Under a provider lens a bar dims only when all its skills do.
- **Notes** (journey `notes`). `AGENTS.md` links to `notes/setup.md`. In both themes, the `[data-lane-dot]` of `[data-id="lane:notes"]` and the note card's icon are `--color-kind-note`, while `AGENTS.md`'s icon is `--color-kind-doc`. Hovering `AGENTS.md` lights the note: its card fills with a teal wash, and `.atlas-edge[data-target-kind="note"]` and its edge dot are teal. `Key to the map` lists `Note` beside `Instruction file`, and the note's panel header icon is teal.

## Gotchas

- Cards fade in. Wait for a card, or use reduced motion, before a screenshot.
- React Flow turns off pointer events on nodes that are neither draggable nor selectable, so the card and the group header switch them back on.
- A drag that starts on a card pans a few pixels less than the pointer moved: the first move only starts the pan.
- The fixture's map fits a 1440x900 window whole, so its lane labels start at y 229, below two rows of controls. Pan it up before checking what the controls cover, or the check passes whatever the app does.
- The fixture has no card with more than 10 links. The joined lines of a hub are tested in `test/linkShape.test.ts`.
