# Failures

When something the app needs is broken, the owner is told, nothing is lost and the log says what happened.

## Sub-features

- `failure-saved-data` sets damaged dismissals aside and names the folder.
- `failure-config` reports a provider config that cannot be read.
- `failure-browser` sends an error in the page to the server's log.

## How to get to it (user POV)

- Open the app after the saved data or a provider config was damaged.

## Driving it with Playwright

Preconditions: at least one dismissed finding, and the server stopped.

- **Damage.** Cut the end off `state.json` in the data folder, and break `.codex/config.toml` in the fixture home. Start the server and open the page.
- **Told.** An alert says `Your saved dismissals could not be read`, and a finding says `Config file could not be read`.
- **Kept.** The folder named in the alert holds the old `state.json`.
- **Logged.** The log has `read-saved-dismissals` and `read-config` lines, and none of the `SECRETS` from `test/fixture.ts`.

## Gotchas

- The same failure is logged at most once in ten minutes.
- A crash while rendering raises no `pageerror`. The page says `The page stopped working`, and the log has `error browser operation="render"`. Check that the map's cards are still there.
- An edit to a provider config is picked up on the next scan, not at once.
