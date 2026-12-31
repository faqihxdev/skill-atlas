# Findings

The owner sees what looks wrong in the setup, and dismisses what they accept.

## Sub-features

- `setup-ledger` lists the map's lanes in the summary, each with its findings under the item they belong to, or a tick when nothing is open.
- `finding-groups` puts findings from one check under a foldable header with a count, in a node's Findings tab and its dismissed list.
- `finding-dismiss` hides one, supports Undo (`Ctrl Z`), and keeps it hidden after a restart.
- `finding-restore` brings a dismissed one back.

## How to get to it (user POV)

- Open the app with nothing selected. The side panel, `Your setup`, lists them by map lane.
- Open the `Findings` tab of anything that has some.

## Driving it with Playwright

Preconditions: the baseline.

- **Dismiss and undo.** Open the `Instructions` lane if it is folded. Click the button whose name starts `Dismiss: Registry lists a skill`. It leaves the list. Press `Control+z` to bring it back, then dismiss it again.
- **Stored.** Restart the server on the same data folder. `/api/atlas` still has that finding with `dismissed: true`.
- **Restore.** Turn on the switch `Show dismissed (1)`, then use the button that starts `Bring back:`.
- **Ledger** (journey `setup-ledger`). `[data-ledger-lane]` runs `provider`, `doc`, `note`, `skill`, `mcp`, `tool`. With the fixture's 17 open findings only `[data-finding-group-toggle="lane:provider"]` starts expanded, and `note` and `tool` have a tick and no button. Rows in a folded lane have no `[data-finding-open]`, so open the lane before looking for one. Opening `lane:skill` lists `alpha`, `beta`, `delta` and `gamma-skill` once each (`[data-ledger-item]`). Open lanes survive opening a finding and pressing `Escape` (focus returns to that row) and start over on reload. Dismissing a row moves focus to the next row, the next item, then the next lane's header. `Show dismissed (3)` puts dismissed rows (`[data-finding-dismissed]`) back under their item, after its open ones. At 390 px the row actions show without hover and every control is at least 44 px high.
- **Ledger edges** (journey `ledger-edges`). With a row in `Providers` focused, dismissing Codex's error through the API folds that lane and focus moves to its header. Undoing a dismissal while the severity filter hides the row focuses the pressed filter. Two reference files with the same broken link show `one.md:3` and `two.md:3`. At 320 px and 200% text a lane's counts wrap to a second line inside the panel. In a project with its own `alpha`, the two items are named `alpha (~/.agents/skills)` and `alpha (app/.claude/skills)`.
- **Groups** (journey `grouped-findings`). In `alpha`'s Findings tab, `Nothing points to this file, 2 findings` groups its notes (starting folded), and undoing a summary dismissal from that tab focuses the folded group header. Dismissing a grouped row moves focus to the next one, and `Show 2 dismissed findings` groups the dismissed ones the same way (starting folded).

## Gotchas

- `--serve` ends when its server ends, so only `pnpm prove` can test a restart.
