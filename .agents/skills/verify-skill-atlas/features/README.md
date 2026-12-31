# Skill Atlas verification map

Read this before driving the app by hand, then use the matching file. `pnpm prove` runs the journey named in each.

## Baseline

- Start with `pnpm prove --serve` and open the URL it prints at 1440 by 900.
- The fixture has the skills `alpha`, `beta`, `gamma-skill` and `delta`, the MCP servers `demo_mcp` and `paper_mcp`, the tool `helper.ps1`, the note `notes/setup.md`, and two providers, Claude Code and Codex. It contains planted problems, so findings are expected.

## Features

| Feature                       | Journey                                                       |
| ----------------------------- | ------------------------------------------------------------- |
| [Map](map.md)                 | `map`, `groups`, `notes`, `file-count`                        |
| [Reading](reading.md)         | `reading`, `reader-style`                                     |
| [Search](search.md)           | `search`                                                      |
| [Chat with Claude](ask.md)    | `chat`                                                        |
| [Opening early](opening.md)   | `early-open`                                                  |
| [Counts and state](counts.md) | `counts-and-state`                                            |
| [Findings](findings.md)       | `dismiss`, `setup-ledger`, `ledger-edges`, `grouped-findings` |
| [Failures](failures.md)       | `damaged-data`, `browser-error`                               |

Journeys that check colour write each measured contrast to `contrast.txt` in the evidence folder.
