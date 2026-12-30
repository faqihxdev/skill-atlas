---
name: skill-atlas-setup
description: Inspect and configure Skill Atlas, the local app that maps this computer's agent skills, instruction files and MCP servers. Use when asked to set up, check, fix or tune Skill Atlas, add a skill folder or project to it, group its skills, turn its checks on or off, or start it at login.
---

# Skill Atlas setup

Skill Atlas reads agent setups and writes only to its own data folder. You change what it maps
through its `config.json`, using the `skill-atlas` CLI. Never edit the folders it maps to suit it.

If `skill-atlas` is not on the PATH, ask the user to enable **Add to PATH** under Preferences →
Connect external agents in the Skill Atlas desktop app, or run `node <path>/dist/cli.mjs` in a
checkout. Add `--json` to any command for one JSON document on stdout. In Git Bash on Windows, set
`MSYS_NO_PATHCONV=1` so a pointer like `/roots/skills` is not turned into a path.

## Steps

1. Run `skill-atlas doctor --json`. Its `checks` each have an `id`, a `status` (`ok`, `warn`,
   `fail`), a `summary` and sometimes a `hint`: Node, the built UI, the data folder, the config
   file, a running server, port 4717, the agent folders, autostart and each chat CLI. It also
   lists what the app would use: `config` (file, `status`, `issues`), `hub`, `providers`,
   `skillRoots`, `workspaces`, `chat.backends` (installed, version, where it was found) and
   `instance`. It prints paths, versions and states only, never values from MCP configs or the
   environment.
2. Run `skill-atlas config path` and `skill-atlas config show` (the file with its `status`, `etag`
   and `issues`). Get the keys and their types from `skill-atlas config schema`. Do not guess
   keys the schema does not list.
3. Work out the smallest change that does what the person asked. Read a folder only to confirm
   what it holds (`SKILL.md`, `AGENTS.md`, `CLAUDE.md`) and nothing more.
4. Preview with `--dry-run`. It prints each changed JSON Pointer with its value before and after:
   - one value: `skill-atlas config set /roots/skills '["~/dotfiles/skills"]' --dry-run`
   - several: `skill-atlas config set '{"audit":{"disabledRules":["some-rule"]}}' --dry-run` (a
     JSON Merge Patch: objects merge, arrays replace, `null` removes a key). Pass `@file.json` or
     `-` to read it from a file or stdin, which avoids shell quoting.
     Show the person the printed changes. Apply only after they agree, unless they already told
     you to.
5. Apply the same command without `--dry-run`. It checks the schema, and that each folder it adds
   exists and is not a drive, the home folder or the data folder (exit 2 with the `field`). It
   refuses with exit 3 when the file changed since it was read (pass the etag from `config show`
   with `--if-match <etag>` to be strict); read it again and redo the change. A running app sees
   the change and rescans.
6. Run `skill-atlas doctor --json` again and report what changed. `skill-atlas config revert`
   undoes the last change, whether `config set` or the app's settings page made it.

## Common changes

- More skill folders: `/roots/skills`. Notes and tools: `/roots/notes`, `/roots/tools`.
- A project to map: add `{"id": "app", "path": "~/code/app"}` to `/workspaces`. The folder needs
  `.git`, `AGENTS.md`, `CLAUDE.md` or an agent folder. For one run only, start the app with
  `skill-atlas serve --project ~/code/app` instead.
- Skill groups: `/groups`, a folder name or a prefix ending in `*` mapped to `Group / Sub-group`.
- Checks to turn off: `/audit/disabledRules`, by the rule IDs the settings page lists.
- Chat: `/chat/backend` (`claude`, `codex`, `opencode`, `antigravity` or `gemini`) and
  `/chat/model`. Ask the person before setting `/chat/cliPaths`: it names a program the app runs.

## Other commands

- `skill-atlas` (or `skill-atlas serve`): starts the app, or prints the address of the copy
  already running for this data folder. `--json-ready` prints one line with `url`, `port` and
  `attached`. `--project <dir>` (repeatable) maps a project for this run, `--port auto|0|<n>`
  picks the port.
- `skill-atlas config validate [file|-]`: checks the live file or a candidate and prints each
  issue at its JSON Pointer.
- `skill-atlas autostart status|install|remove|restart`: start at login. Ask the person before
  `install` or `remove`: they change the login items of this computer.
- `skill-atlas install-skill --provider <agents|claude|codex|antigravity|opencode|cursor|all>`:
  copies this skill into an agent's skills folder. Ask first; it writes outside the data folder.

## Rules

- Never copy values out of MCP configs, `.env` files or credentials into the config, your reply
  or a command. The config holds paths, names, globs and rule states only.
- Never add a drive root, the home folder or a folder above it as a skill folder.
- Never edit `instance.json`, `server.lock`, `config.lock` or `config.history.json` in the
  data folder, and never print the `controlToken` in `instance.json`.
- If `config validate` fails, fix the reported pointer. Do not delete the file.
- Exit codes: 0 ok, 1 usage error, 2 a check or validation failed, 3 blocked (read the message).
