# skill-atlas

A local web and desktop app that maps and audits an agent setup: skills, instruction files, MCP servers, project workspaces, and how each harness is wired to them.

## Run

- `pnpm install`, then `pnpm dev`: the UI on `127.0.0.1:4718`, its API on `4719`. Set `SKILL_ATLAS_WEB_PORT` and `SKILL_ATLAS_PORT` when another agent has those.
- Stay off `4717`: it is the running user copy, with its real dismissals in the OS app data folder (`%LOCALAPPDATA%\skill-atlas`, `~/Library/Application Support/skill-atlas`, or `$XDG_DATA_HOME/skill-atlas`). A server on any other port keeps its data in `skill-atlas-<port>` beside it, or where `SKILL_ATLAS_DATA` says. Delete scratch folders when you are done.
- Work in a git worktree so builds never disturb a running copy that serves `dist`.
- `SKILL_ATLAS_HOME` points the scanner at another home folder. Use it with a copy or a fixture to try anything that needs files to change.
- `pnpm build` writes the UI to `dist/web` and the whole CLI to `dist/cli.mjs`; `pnpm build:cli` rebuilds only the CLI. From source, `node src/cli/index.ts <command>` runs the same CLI.
- A throwaway server: `SKILL_ATLAS_HOME=<fixture> SKILL_ATLAS_DATA=<scratch> node dist/cli.mjs serve --port 0 --json-ready`. It prints one JSON line with its URL; close its stdin with `--exit-with-stdin`, or end the process. Add `--project <dir>` to map a project as a workspace.
- Run `doctor` and `config` with `SKILL_ATLAS_PORT=0` and a scratch `SKILL_ATLAS_DATA` (or `--data-dir`), so they neither read the user's data folder nor probe 4717.
- The desktop shell (`src-tauri/`) needs Rust 1.91+ only for `pnpm desktop:*`. Set `SKILL_ATLAS_WINDOW_POS=x,y` (physical pixels) if you need to position the test window on another monitor, and close it when done.

## Check

`pnpm check` runs the type check, format check, lint, dead-code check, tests and a build that leaves `dist` alone. The commit hook runs it, and `pnpm install` turns the hook on (when committing, iterate with targeted tests and let the hook run the final full `pnpm check` once instead of running it twice back-to-back). There are no baselines: a lint warning fails.

## Prove

`pnpm prove` drives the core flows in a real browser on a fixture home and saves screenshots. To prove app behaviour, follow `.agents/skills/verify-skill-atlas/SKILL.md`. For a scanner change, also read `/api/atlas` and compare its values with the files it scanned.

## Ship

- Delivery: submit a branch and pull request to `faqihxdev/skill-atlas`. GitHub Actions runs `pnpm check` and `pnpm prove` ([check.yml](.github/workflows/check.yml)) on pull requests to `main` and pushes to `main`, and runs `cargo test` on Windows and Linux ([rust-check.yml](.github/workflows/rust-check.yml)) when `src-tauri/**` changes. Confirm CI passes before merging.
- Backlog: the repo's GitHub issues.
- Release: bump versions in `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml`, then push a `vX.Y.Z` tag to trigger [release.yml](.github/workflows/release.yml) (builds Windows, macOS, and Linux installers plus signed `latest.json`).
- Local Windows deploy: in the main checkout, run `pnpm desktop:deploy` (rebuilds UI, CLI, sidecar and NSIS installer, stops the running desktop copy via `/api/shutdown`, installs silently, relaunches `"%LOCALAPPDATA%\Skill Atlas\skill-atlas-desktop.exe" --minimized` detached via `Win32_Process.Create`, verifies `/api/health` version + commit SHA, and prints the tail of `server.log`). Roll back with `git revert` and `pnpm desktop:deploy` (or run a saved prior installer). For headless standalone-task installs, use `node dist/cli.mjs autostart restart` / `autostart install`.
- Running copy: the installed desktop tray app (`skill-atlas-desktop` with `--minimized` when `Start at login` is on) owns the port-4717 sidecar. Standalone installs use an OS login task (`autostart status` / `autostart remove`). Both stop through `/api/shutdown` with the token in `instance.json`.
- Watch: the desktop app log directory (`%LOCALAPPDATA%\dev.skillatlas.app\logs\server.log` on Windows) holds desktop server, browser and updater errors (`<dataDir>/server.log` for standalone CLI runs). No dashboard or alerts.

## Exceptions

None.

See [docs/design.md](docs/design.md) and [SECURITY.md](SECURITY.md).

## Rules for this codebase

- The server, the UI and the `config` commands only read the folders they audit and write only to the data folder (`config.json`, its `config.history.json` and `config.lock`, `desktop.json`, dismissals, an empty folder for Chat). Only the `install-skill`, `uninstall-skill` and `autostart` CLI commands, and the desktop app's explicit Start at login, CLI & agents (reusable skill install and Add to PATH) controls, write elsewhere, and only when a person or agent asks.
- Every config write goes through `ConfigStore` in `src/server/features/config/store.ts` with the checks in `checks.ts` beside it, so the settings page, Chat proposals and `skill-atlas config` share one etag, schema and undo history. The CLI reaches server features only through `src/server/app/cliSupport.ts`.
- `<dataDir>/instance.json` is how a launcher finds the running server. Never probe ports to guess, and never print its `controlToken`.
- MCP configs hold tokens. `describeServer` in `src/server/features/scan/providers.ts` is the one place that reads a server entry. It returns the executable name or the URL origin, and nothing else may leave it.
- Failures go through `reportError` in `src/server/shared/log.ts`, or `src/web/shared/api/report.ts` in the browser. Never pass on a config parser's message: it can quote a line that holds a token.
- Parse what comes from disk or from the browser where it enters, with the schemas in `src/shared/atlas.ts`.
- Tests build their own home folder in `test/fixture.ts`. They never read the real `~/.agents`.
- A new audit rule goes in `src/server/features/audit/checks.ts` with a case in `test/scan.test.ts`. Give it a `key` that does not include the line number, so a dismissal survives unrelated edits.
