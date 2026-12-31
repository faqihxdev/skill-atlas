# <img src="public/icon.svg" width="24" height="24" alt="" /> Skill Atlas

A local desktop and web app that maps and audits an agent setup: shared and custom skill folders, instruction files, project workspaces, MCP servers, tools, and how six agent harnesses wire into them.

Runs strictly on `127.0.0.1:4717` and never edits any folder it scans.  
[Demo](#demo) · [Architecture](#architecture) · [Highlights](#engineering-highlights) · [Quick start](#quick-start) · [Set up with an agent](#set-up-with-an-agent) · [Checks](.github/workflows/check.yml) · [Security](SECURITY.md)

<a id="demo"></a>

<img alt="Skill Atlas in 19 seconds: hovering a skill draws its links to agents, instruction files, skills and MCP servers, a lens shows what Claude Code loads, clicking a finding opens the broken line, a skill renders with its Mermaid flowchart, Chat answers with file citations and highlights the map, and the theme switches from dark to light" src="docs/images/demo.webp" />

<sub>Recorded on a synthetic sample setup, not a personal environment.</sub>

## Architecture

The Tauri v2 desktop app and React 19 browser UI talk over loopback HTTP and SSE to one Hono server on `127.0.0.1:4717` (`dist/cli.mjs`). The server scans shared skill roots, `~/.agents`, configured workspaces, and six provider configs read-only to build the in-memory graph, 39 audit checks, and full-text search index, while a 250 ms watcher streams live updates as files change. Every MCP config stops at `describeServer()`, so tokens and parser error quotes never enter the app. App settings, undo history, and dismissals stay inside the per-user OS data folder.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/architecture-light.svg" />
  <img alt="Skill Atlas architecture: Tauri v2 desktop shell and React 19 UI over loopback HTTP and SSE to the Hono server and CLI on 127.0.0.1:4717, read-only Scanner and Audit with 39 rules across skill roots, workspaces, and six provider configs behind the describeServer() secret redaction gate, cross-OS App data folder with ConfigStore undo history, and optional multi-harness in-app Chat over a loopback MCP bridge" src="docs/images/architecture-light.svg" />
</picture>

## Engineering highlights

| Area                                   | Implementation                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Secret isolation**                   | `describeServer()` in `src/server/features/scan/providers.ts` is the sole MCP config reader. It emits only server ID plus executable name or URL origin, dropping args, env, headers, and parser error quotes.                                                                                                                  |
| **Stable dismissals and config undo**  | Audit findings hash a line-number-free SHA-1 key so dismissals in atomic `state.json` survive edits, and damaged stores quarantine automatically. Every config change from Preferences, Chat proposals, or the CLI goes through `ConfigStore` with etag locking, Zod schema validation, and `config.history.json` undo.         |
| **Multi-harness read-only Chat**       | Optional in-app Chat runs Claude Code, Codex, OpenCode, Antigravity, or Gemini CLI read-only inside mapped folders with a loopback MCP bridge for UI tools and explicit config proposals. Conversations stay in memory and are never saved to disk.                                                                             |
| **Organic Mermaid router**             | `organicLayout.ts` folds long flowcharts, untangles crossings, docks arrows to facing box sides, and keeps edge labels clear of boxes and arrowheads alongside Dagre Flow and fullscreen zoom.                                                                                                                                  |
| **Desktop tray shell and setup**       | `src-tauri/` wraps the bundled Node server in a frameless Tauri v2 window with opt-in tray-owner mode, OS login startup, one-click agent skill installation, user-level `skill-atlas` PATH shims, and signed in-app updater support.                                                                                            |
| **Enforced boundaries and live proof** | Zero-warning `oxlint` rules (`eslint-plugin-boundaries`) block cross-feature imports, browser/server bleed, import cycles, and raw React Effects outside `src/web/shared/hooks/`. `pnpm prove` boots the real server on a synthetic fixture home (`SKILL_ATLAS_HOME`) and verifies 23 end-to-end journeys in headless Chromium. |

## Quick start

**Desktop app:** download the latest installer for Windows, macOS, or Linux from [GitHub Releases](https://github.com/faqihxdev/skill-atlas/releases/latest). Installed builds include signed in-app updates under **Preferences -> Desktop**.

**From source** (needs **Node 22+** and **pnpm**):

```sh
pnpm install
pnpm start
```

This builds the app and opens <http://127.0.0.1:4717>, or attaches to an instance already serving your data folder. `pnpm build` writes one self-contained CLI at `dist/cli.mjs` beside the UI in `dist/web`:

```sh
node dist/cli.mjs                                        # serve on 4717, or attach to the running copy
node dist/cli.mjs serve --project ~/code/app             # also map a project as a workspace for this run
node dist/cli.mjs doctor --json                          # inspect providers, roots, workspaces, chat CLIs, config
node dist/cli.mjs config show                            # read config.json; `config schema` lists every key
node dist/cli.mjs config set '{"chat":{"backend":"codex"}}' --dry-run   # preview, then apply
node dist/cli.mjs config revert                          # undo the last change from CLI, Chat, or Preferences
node dist/cli.mjs autostart install                      # start hidden at login (Windows, macOS, or Linux)
```

To build or run the desktop app locally (needs **Rust 1.91+**):

```sh
pnpm desktop:dev      # build UI, CLI, and Node sidecar, then launch the Tauri window
pnpm desktop:build    # build platform installers (NSIS, MSI, DMG, AppImage, DEB)
```

## Set up with an agent

Skill Atlas bundles an installable setup skill at [`skills/skill-atlas-setup/SKILL.md`](skills/skill-atlas-setup/SKILL.md) so coding agents can inspect `skill-atlas doctor --json` and preview `config.json` changes with `--dry-run`. Paste this into any agent with a shell (after enabling **Add to PATH** in **Preferences -> CLI & agents**, or from a local clone):

```text
Set up Skill Atlas for this computer.
Run `skill-atlas skill path` (or read `skills/skill-atlas-setup/SKILL.md` from the repo) and follow it.
Start with `skill-atlas doctor --json` so every skill, instruction file, workspace, and MCP server I use is mapped cleanly.
Show me the `config.json` changes with `--dry-run` before applying anything.
```

- **Desktop app:** open **Preferences -> CLI & agents** to copy a machine-specific prompt, toggle **Add to PATH**, or expand **Install reusable setup skill in agents** to connect detected harnesses with one click.
- **CLI:** run `node dist/cli.mjs install-skill --provider all` (or name one provider: `agents`, `claude`, `codex`, `cursor`, `opencode`, `antigravity`).

Only `install-skill`, `uninstall-skill`, `autostart`, and the desktop app's explicit **CLI & agents** (reusable skill install and **Add to PATH**) and **Start at login** controls write outside the app data folder.

<details>
<summary><strong>What it reads</strong>: skill roots, workspaces, and six agent harnesses</summary>

| Source                                                                                                                                                            | Mapped as                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Configured `roots.skills`, `~/.agents/skills/*`, and provider skill folders                                                                                       | Skill nodes with every file in the folder                                    |
| `~/.agents/AGENTS.md`, `REGISTRY.md`, `notes/*.md`, optional `skills/.mac-sync`                                                                                   | Shared instruction files and notes                                           |
| `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`                                                                                                                      | Provider instruction files                                                   |
| `~/.agents/tools/*`                                                                                                                                               | Tool nodes                                                                   |
| Project workspaces (`config.json` or `--project <dir>`)                                                                                                           | Project skills, docs, and MCP servers under `@<id>/`                         |
| `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/config/mcp_config.json`, `~/.gemini/settings.json`, `~/.config/opencode/opencode.json`, `~/.cursor/mcp.json` | MCP servers and per-provider registrations (redacted via `describeServer()`) |
| `~/.claude/skills`, `~/.codex/AGENTS.md`, `~/.gemini/AGENTS.md`, `~/.gemini/config/skills.json`                                                                   | Provider wiring and lens visibility                                          |

Write `Built in` in a server's `REGISTRY.md` Customization column to omit provider-bundled MCP servers from the map and findings.

</details>

<details>
<summary><strong>Audit rules and data storage</strong>: 39 Error, Warning, and Note checks</summary>

The scanner evaluates 39 rules across three severity levels (`src/shared/rules.ts`):

- **Errors:** missing skill folders, unreadable provider configs, stale registry or sync-list rows, missing or invalid `SKILL.md` frontmatter, unwired providers, and dangling provider skill links.
- **Warnings:** broken internal links or file references, missing paths on this computer, missing registry rows or invocation mismatches, missing Claude/Antigravity links, unregistered MCP servers, and oversized descriptions.
- **Notes:** unreferenced skill files, long `SKILL.md` files, provider-only skills, name clashes or shadowed project skills, uneven MCP registrations, and optional setup hints.

Optional rule groups can be toggled in **Preferences -> Checks** or via `audit.disabledRules` in `config.json`.

App data (`config.json`, `config.history.json`, `state.json`, `desktop.json`, `instance.json`) lives in the OS per-user data folder:

- Windows: `%LOCALAPPDATA%\skill-atlas`
- macOS: `~/Library/Application Support/skill-atlas`
- Linux: `$XDG_DATA_HOME/skill-atlas` (or `~/.local/share/skill-atlas`)

Set `SKILL_ATLAS_DATA` or `--data-dir` to store state elsewhere. A server started on a non-default port or with `--dev` automatically uses its own folder.

</details>

<details>
<summary><strong>Map interaction, keyboard shortcuts, and Chat</strong></summary>

- Skills sit in left-to-right lanes by kind. Hovering, focusing, or selecting a card draws undirected links for its connections without crowding the resting map.
- Switch the provider lens to inspect what one harness loads, or filter to Problems to step through open errors and warnings.
- `Ctrl K` or `/` searches skills, file contents, findings, and actions (`Shift+Enter` or `?` hands off to Chat).
- `Ctrl I` or `?` opens Chat (docked right rail on wide desktop screens, floating panel or tabbed bottom sheet on compact windows), where the chosen local agent CLI answers questions, cites clickable files and `#sections`, runs read-only map tools, and proposes reviewed config patches.
- `F` fits the map, `[` and `]` step through highlighted cards or open findings, `C` copies the selection for chat, and `Esc` closes the open panel or clears map focus.

</details>

<details>
<summary><strong>Development, environment variables, and checks</strong></summary>

- `pnpm dev` runs an isolated API (`4719`) and Vite UI (`4718`) with a separate data folder.
- `SKILL_ATLAS_HOME`, `SKILL_ATLAS_DATA`, `SKILL_ATLAS_PORT`, and `SKILL_ATLAS_WEB_PORT` isolate test runs from port `4717`.
- `node dist/cli.mjs serve --port 0 --json-ready` starts a throwaway server and prints one JSON line with its URL.
- `pnpm check` runs `tsc -b`, `oxfmt --check`, `oxlint --deny-warnings`, `knip`, `vitest run`, and a build check without modifying `dist` (`pnpm install` enables the pre-commit hook).
- `pnpm prove` runs all 23 headless Chromium journeys on a synthetic fixture home and saves screenshots in `.evidence`.
- `cargo test --manifest-path src-tauri/Cargo.toml` runs the desktop Rust unit tests.

</details>

## License

[MIT](LICENSE). See [SECURITY.md](SECURITY.md) for reporting security issues and [docs/design.md](docs/design.md) for architecture and UI design notes.
