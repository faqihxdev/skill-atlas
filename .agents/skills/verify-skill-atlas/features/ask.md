# Chat with Claude

Multi-turn read-only chat in a docked right rail, a floating panel where that does not fit, or a tab of the bottom sheet below 768 px. Claude answers follow-ups about the setup, renders clickable links and inline file/`#section` paths into the sidebar reader, and runs read-only UI tools over a loopback MCP bridge.

## Sub-features

- `chat-open` opens Chat from the map toolbar (`Chat with Claude`), `Ctrl I`, `?`, or a handoff from `Ctrl K` search (leading `?`, trailing `?`, zero matches of ≥ 2 words, below lexical hits at 5+ words, or `Shift+Enter` anytime).
- `chat-stream` streams assistant deltas over `POST /api/chat`, with the live step label, step count and tenths timer (`[data-chat-timer]`) in the strip above the composer (`[data-chat-dock]`), which folds away when the reply ends, and keeps each reply's steps behind `N steps`, where a file it read links to the reader.
- `chat-tools` executes read-only MCP UI tools (`open_node`, `open_file`, `highlight_nodes`, `clear_highlights`, `set_lens`, `set_problems_highlight`, `open_summary`, `set_group_folded`, `fit_map`, `get_ui_state`) live and renders replayable `[data-chat-action]` chips.
- `chat-links` turns checked `atlas:` links and unambiguous inline code paths (`skills/alpha/references/guide.md:1`, `AGENTS.md#rules`) into clickable sidebar links while keeping the Chat panel open; a link to a made-up node stays marked (`[data-stale-atlas-link]`), and outside paths become plain text.
- `chat-controls` minimizes (`-`, `Esc`, `Ctrl I`) to `[data-chat-pill]` keeping the session alive for follow-ups, ends and deletes the session on `Close chat` (`X`) or `New chat` (`DELETE /api/chat/:id`), starts a fresh chat when a new question arrives from `Ctrl K` while closed or minimized, resizes on desktop, stops in-flight runs via `Stop` or `Esc`, names a failed reply on the pill (`Chat · Failed`), brings back the last question with `ArrowUp` in an empty composer, and enforces zero sideways overflow at 390 px / 200% text.

## How to get to it (user POV)

- Click `Chat with Claude` in the map toolbar, press `Ctrl I` or `?`, or hand off from `Ctrl K` search.

## Driving it with Playwright

Preconditions: the baseline. `pnpm prove` sets `SKILL_ATLAS_CLAUDE` to `test/fakeClaude.ts`, which runs a persistent `stream-json` loop and makes real HTTP JSON-RPC calls against the server's loopback MCP bridge without invoking the real Claude CLI. It appends each run's PID to `FAKE_CLAUDE_PIDS`.

- **Palette handoff and streaming.** Press `Control+k`, type `?where is the guide?`, press `Enter`. The dialog closes, `[data-chat-panel]` opens, `[data-chat-timer]` counts tenths (`tabular-nums`), and the first reply shows checked links, one `a[data-path-link]` inline path, `Ghost` as a `[data-stale-atlas-link]`, and plain text for `this file`. Clicking the inline path opens `alpha` `references/guide.md` at `Guide` while Chat stays visible.
- **Follow-up MCP tools.** Send `open the guide and highlight alpha`. Claude calls `open_file` and `highlight_nodes`; the sidebar opens `guide.md`, `main [data-map-focus-bar]` shows `Guide & rules` and `– / 2`, non-matching cards dim (`data-dim="true"`), `skill:alpha` stays lit and clear of `[data-chat-panel]`, and two `[data-chat-action]` chips appear.
- **Highlight on a small map.** Ask for the same highlight at 1200×800 with Chat docked and at 844×390. Once the map rests, no lane name, group header or card sits under the pills or the focus bar.
- **UI state read.** Send `what am i viewing?`. Claude calls `get_ui_state` and reports `references/guide.md`.
- **Link to a card out of sight.** After a pan that leaves `AGENTS.md` off the left edge, hover its link in the first reply. No card dims, the map's transform stays the same, and `[data-offscreen-cue="left"]` names it. Clicking the cue brings the card in, and its `data-preview` clears once the pointer moves.
- **Dock and float.** Open `N steps` under a reply and click `[data-chat-dock-toggle]` twice. The steps stay open both times, and focus stays on the toggle.
- **Floating from the start.** Reload at 844×390, or at 1440×900 once the owner has floated Chat, and open it: `data-chat-mode="floating"`. `Close chat` leaves the map's cards on screen. So does closing a docked Chat that shrank to 844×390.
- **Chip on a phone held sideways.** At 667×375 with a card open behind Chat, click a `highlight_nodes` chip. The panel tab is selected, and `.panel-shell` turns `data-expanded="false"` to give the map its room.
- **Copy, clear, minimize, mobile, reset.** `Copy` writes plain text with full paths and no `atlas:`. Clearing the highlight removes the focus bar; minimizing shows `[data-chat-pill]` (`Chat (3)`), restoring reopens the panel and focuses the composer; at 390×844 and 200% text both `html` and `[data-chat-body]` have 0 sideways overflow; `Close chat` (`X`) clears messages and deletes the server session; asking from `Ctrl K` while minimized starts a fresh chat instead of appending.
- **Search auto triggers.** `5+ words` with lexical hits keeps hits first and `Ask Claude` last; zero-match multi-word query auto-selects `Ask Claude`; `Shift+Enter` hands off directly into Chat.
- **Outside guard and stop.** `look outside the folder` shows an alert explaining the `~/.agents` confinement, and minimizing then names it on the pill and marks the toolbar button (`[data-chat-toolbar-dot]`); `a slow question` followed by `Stop` shows `Stopped.` and kills the fake Claude PID.

## Live check with the real Claude

Never in CI. Run the built app on spare ports with scratch data and the real home, which it only reads:

```pwsh
$env:SKILL_ATLAS_DATA = "<scratch folder>"
node .tsbuild/dist/cli.mjs serve --port 4739 --no-open
```

Ask a question that needs file contents, then send a follow-up asking Claude to highlight relevant nodes and open a specific `#section`. Confirm `info chat` log lines show model, seconds, steps and actions with no `error` lines. `SKILL_ATLAS_ASK_MODEL` overrides the model and `SKILL_ATLAS_CLAUDE` the CLI's path. Stop the server and delete the scratch folder.

## Gotchas

- Questions run 1 to 2,000 characters; at most 4 sessions stay warm in memory (15 min idle TTL) and 2 turns run at once (`429`). A turn stops after 90 s.
- Conversations live only in tab memory and server memory: closing the tab or clicking `New chat` ends the process.
- With motion on, a closing `[data-chat-panel]` stays for about 200 ms with `data-closing="true"`. Docking or floating swaps the panel in one frame, so there is only ever one.
