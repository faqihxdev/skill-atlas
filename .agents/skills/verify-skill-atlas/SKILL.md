---
name: verify-skill-atlas
description: Prove Skill Atlas behaviour in the real app, a local web UI with a Node server, on a fixture home that never touches the owner's running copy. Use after changing anything the app shows, stores or scans, and before calling a change done.
---

# Verify Skill Atlas

2026-12-17

```mermaid
flowchart LR
  A[pnpm prove] --> B{All pass?}
  B -->|no| C[Read the failure, the screenshot and server.log] --> A
  B -->|yes| D{Is your change covered by a journey?}
  D -->|yes| F[Look at its screenshot, report the result]
  D -->|no| E[pnpm prove --serve, drive it by hand] --> F
```

## Launch

```sh
pnpm prove
```

Builds the UI into `.tsbuild/dist/web` and the CLI into `.tsbuild/dist/cli.mjs`, starts that CLI with `serve --port 0 --json-ready` (set `SKILL_ATLAS_PROVE_CLI=dist/cli.mjs` to prove the `pnpm build` output instead) with the fixture home from `test/fixture.ts`, runs every journey in headless Chromium (in parallel across independent journeys), then stops the server and deletes the home. It exits 1 if a journey fails. The first run downloads the browser.

While iterating, pass one or more journey names (or run `node test/prove.ts <name>` when `.tsbuild/dist` is already current), then run the full `pnpm prove` once before finishing:

```sh
pnpm prove grouped-findings
```

To drive it by hand, run this in the background:

```sh
pnpm prove --serve
```

It prints the URL, the fixture home to edit, the data folder and the process to end. The app is usable when the URL is printed.

## Doctor

`GET <url>/api/health` answers `{"app":"skill-atlas","scannedAt":...}`. `GET <url>/api/atlas` must show an `agentsRoot` inside the temp folder. If it shows the owner's home, stop: that is the wrong instance.

## Drive

- The journeys are the `JOURNEYS` list in `test/prove.ts`. When a change adds or alters a core flow, change its journey there and its file in [features](features/README.md).
- Handles: `[data-card-main="skill:<name>"]`, `[data-group-toggle="group:<lower-case name>"]`, `[data-finding-open]`, and accessible names for everything else.
- Make a change on disk by editing files in the printed home. The page updates by itself.
- Writes to the API need the header `x-skill-atlas: 1`.

## Evidence

`.evidence/<time>/` holds a screenshot and an accessibility snapshot per journey, and `server.log`. Git ignores it. Open the screenshot of what you changed: a pass only proves what the journey checks. Delete the folder once the change is on main.

## Cleanup

`pnpm prove` cleans up after itself, also when a journey fails. For `--serve`, end the process it names and nothing else.

## Gotchas

- Port 4717 is the user's running copy, with their real dismissals. Never drive it.
- The desktop app: `pnpm build`, `pnpm desktop:sidecar`, then `cargo build --manifest-path src-tauri/Cargo.toml` and run `src-tauri/target/debug/skill-atlas-desktop` (`.exe` on Windows) with `SKILL_ATLAS_HOME`, `SKILL_ATLAS_DATA`, `SKILL_ATLAS_PORT=0` (and optional `SKILL_ATLAS_WINDOW_POS=x,y` in physical pixels). Close it with its own Close button (when `Keep running in tray` is off) or `Quit` in the tray menu so the server stops through stdin.
- Use headless Chromium through `pnpm prove` rather than launching a daily browser profile.
- Count labels (`plural()` in `format.ts`, e.g. `"2\u00a0findings"`) use a non-breaking space, so match them with `\s` or Playwright's normalized role/text locators instead of raw ASCII `aria-label` substrings.
