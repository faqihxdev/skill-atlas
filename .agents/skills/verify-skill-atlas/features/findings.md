# Findings

The owner sees what looks wrong in the setup, and dismisses what they accept.

## Sub-features

- `finding-list` lists open findings, errors first.
- `finding-groups` puts findings from one check under a foldable header with a count, in the summary, a node's Findings tab and the dismissed lists.
- `finding-dismiss` hides one, supports Undo (`Ctrl Z`), and keeps it hidden after a restart.
- `finding-restore` brings a dismissed one back.

## How to get to it (user POV)

- Open the app with nothing selected. The side panel lists them.
- Open the `Findings` tab of anything that has some.

## Driving it with Playwright

Preconditions: the baseline.

- **Dismiss and undo.** Click the button whose name starts `Dismiss: Registry lists a skill`. It leaves the list. Press `Control+z` to bring it back, then dismiss it again.
- **Stored.** Restart the server on the same data folder. `/api/atlas` still has that finding with `dismissed: true`.
- **Restore.** Choose `Show 1 dismissed finding`, then the button that starts `Bring back:`.
- **Groups** (journey `grouped-findings`). All finding groups start folded (`[data-finding-group-toggle]`, `aria-expanded="false"`). Clicking `Not linked into Claude Code, 3 findings` unfolds its three rows (detail without repeating the title), stays open across opening a grouped finding and pressing `Escape` (returning focus to that row), and resets to folded on reload. The `Warnings` filter keeps groups whole. Dismissing a grouped row moves focus to the next row; once one finding is left it is a plain row, and dismissing the last row of a group moves focus past it. `Show 4 dismissed findings` groups the dismissed ones the same way (starting folded). In `alpha`'s Findings tab, `Nothing points to this file, 2 findings` groups its notes (starting folded), and undoing a Summary dismissal from `alpha`'s Findings tab focuses its collapsed group header.

## Gotchas

- `--serve` ends when its server ends, so only `pnpm prove` can test a restart.
