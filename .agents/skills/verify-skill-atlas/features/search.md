# Search

The owner finds a skill, file, text inside a file, finding or action by typing, and opens it.

## Sub-features

- `search-open` opens the dialog.
- `search-result` opens the chosen result's details.
- `search-content` searches inside atlas-listed files and opens the matched file at its best line.
- `search-actions` lists actions before anything is typed, with the keys of those that have a shortcut. An open card adds `Copy <name> for chat`, a followed link `Back to <place>`, and a map highlight `Clear highlight`.

## How to get to it (user POV)

- Press `Ctrl K` or `/`.
- Choose `Search skills, file contents and findings` in the map toolbar.

## Driving it with Playwright

Preconditions: the baseline, with a card visible.

- **Open.** Press `Control+k`. A dialog named `Search` has focus in its field.
- **Choose by name.** Type `gamma-skill` and press `Enter`. The dialog closes and a region whose name ends in `gamma-skill` appears.
- **Actions.** With `gamma-skill` open, press `Control+k`. `Copy gamma-skill for chat` leads the list and `Fit the whole map` shows `F`. `Clear highlight` is absent until `Highlight errors and warnings` has run, and then removes `[data-map-focus-bar]`.
- **Choose by content.** Press `Control+k`, type `pull request body`, wait for the `Inside files` group option naming `delta` and `SKILL.md:9`, and press `Enter`. The dialog closes, a region ending in `delta` appears, and `SKILL.md` opens with focus on the hit block (`aria-current="location"`, `data-line-mark="words"`, no outline ring) and `CSS.highlights.get("search-match")` marking `pull request body` inside it. Switching to `Source` or following a link and clicking `Back` preserves the word marks; non-Markdown hits (`unused.py`) mark the words in source view too.
- **Hit in frontmatter.** Search `Standalone` and pick `gamma-skill` `SKILL.md:3`. The numbered `.frontmatter-box` replaces the frontmatter card, holds focus with the line marked and the word highlighted, and `Open in source` switches to the source.
- **Focus on phones.** At 390x844 and 667x375 the panel's title is hidden. Opening `alpha` from search puts focus on the panel's selected tab, and `Close` puts it on `alpha`'s card.

## Gotchas

- `/` types a slash when a text field has focus.
- Content search starts at 2 characters and skips provider configs, tools, binary files and files over 1 MB.
