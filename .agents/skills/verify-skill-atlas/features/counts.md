# Counts and saved state

Any filter, tab, count, badge or phrase whose count is zero stays hidden, an active filter switches itself off when its count drops to zero, and existing `version: 1` state files keep all their dismissals.

## Sub-features

- `zero-hidden` hides zero counts on map lane headings, severity filters and inspector tabs.
- `filter-reset` turns off an active highlight or severity filter when its last matching item leaves.
- `state-compat` loads a `version: 1` `state.json` carrying extra fields without losing dismissals or touching other files in the data folder.

## How to get to it (user POV)

- Open the app when a node kind or severity has zero items, or dismiss the last open error or warning while `Highlight on map` is active.
- Dismissed findings stay reachable through the summary's `Show dismissed` switch.

## Driving it with Playwright

Preconditions: an isolated fixture with no tools and a pre-seeded `state.json` holding dismissed findings and extra top-level keys.

- **Loaded.** `/api/atlas` has `damagedCopy: null`, every pre-seeded dismissal stays dismissed, and extra files in the data folder remain untouched.
- **Hidden zeros.** The map lane headings, summary panel, severity filters and inspector tabs (`gamma-skill` with only dismissed findings, `delta` with only a note) show no zero counts.
- **Auto-reset.** Turn on `Highlight on map` and the `Warnings` filter, then dismiss the last open warning. `[data-filtering="false"]` returns, `Highlight on map` and the severity filter row disappear, and the remaining note shows. Dismiss that note too; `Highlight on map` stays hidden at 390 px and the `Show dismissed` switch stays visible, with every other line of the summary ticked.
