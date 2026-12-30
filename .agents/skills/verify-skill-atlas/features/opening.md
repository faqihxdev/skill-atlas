# Opening early

The code of Details, Search and Chat loads after the map. The owner can ask for any of them before it is here and loses nothing. The tab bar of a narrow window and the parser of nested frontmatter load when they are needed, and nothing on screen moves as they arrive.

## Sub-features

- `early-details` keeps the summary in place until the details can replace it.
- `early-fields` keeps the last text on screen until nested frontmatter can be shown with its own.
- `early-typing` passes what is typed meanwhile to Search or Chat, with focus.
- `early-tabs` keeps the room of a narrow window's tab bar until its code is here.
- `early-failure` says when a panel's code did not load, and the next try asks for it again. The tab bar tries again by itself.

## How to get to it (user POV)

- Press `Ctrl K` or `Ctrl I`, or click a card, within a second of loading the page.

## Driving it with Playwright

Preconditions: the baseline. Hold `**/assets/Inspector-*.js`, `CommandPalette-*.js` and `ChatPanel-*.js` with `page.route`, then reload.

- **Details.** Click `alpha`. The `Audit summary` stays on screen with `aria-busy="true"`. Let the code through, and the region ending in `alpha` replaces it.
- **Fields.** Hold `frontmatterYaml-*.js` and click `gamma-skill`. `alpha`'s text stays under `Opening gamma-skill…`. Let the code through, and the text and its frontmatter card appear together.
- **Typing.** Press `Control+k` and type `gamma-skill`. Let the code through, and the field has focus and the whole word. The same goes for `Control+i` and the composer.
- **Tab bar.** At 390x844, hold `MobileSheetHeader-*.js` and reload. An empty bar stands above the panel. Let the code through: `Findings` and `Chat` appear in it, and the panel stays where it was.
- **Failure.** At 390x844, abort `ChatPanel-*.js`, reload and click the `Chat` tab. One notice says `Chat did not open`, focus is on the first tab, and the log has `error browser operation="load-panel"`. Stop aborting and click the tab again: Chat opens.

## Gotchas

- A second after the map appears, once no panel, file or diagram is still loading, the page loads the rest by itself. Pointing at a card or a toolbar button loads its panel sooner. Hold the routes, or the code arrives between two steps.
- Only frontmatter with more than flat `key: value` lines asks for `frontmatterYaml-*.js`, and a page asks for it once. `gamma-skill` has such a block.
