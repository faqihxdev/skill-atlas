# Security policy

Use [GitHub Private Vulnerability Reporting](https://github.com/faqihxdev/skill-atlas/security/advisories/new) on `faqihxdev/skill-atlas`. Under **Security**, choose **Report a vulnerability**. Keep the report private. Include the commit or release, operating system, impact, and steps to reproduce with dummy data. Redact credentials, tokens, and personal paths.

Reports in scope include loopback server request validation (Host/Origin and CSRF header checks), MCP secret isolation in `describeServer()`, `ConfigStore` validation and CLI executable path checks, desktop bridge / Tauri capability permissions, and updater signature verification.

## Security model

- **Loopback only:** The local server binds to `127.0.0.1` (default port `4717`) and validates `Host`, `Origin`, and `X-Skill-Atlas: 1` on mutating requests.
- **Read-only scanning:** Skill Atlas never edits the skill, instruction, workspace, or provider folders it scans. Only explicit setup actions (`install-skill`, `uninstall-skill`, `autostart`, and the desktop app's **CLI & agents** reusable skill install / **Add to PATH** and **Start at login** controls) write outside the app data folder. On Windows, uninstalling the desktop app (NSIS installer) cleans up only Skill Atlas's managed CLI launchers and user `PATH` entry while leaving any installed `skill-atlas-setup` copies untouched unless removed via Preferences or `skill-atlas uninstall-skill`.
- **MCP secret isolation:** `describeServer()` in `src/server/features/scan/providers.ts` is the sole reader of provider MCP configs. It emits only server ID plus executable name or URL origin, dropping args, env, headers, and parser error quotes.
- **No silent command execution:** Browser and Chat config patches cannot set `chat.cliPaths` or provider homes. Executable overrides must match the expected CLI binary name and respond to `--version` without a shell.
- **Local control token:** `<dataDir>/instance.json` holds a random bearer token used only to stop or attach to a local instance. Never share or commit files from the Skill Atlas data folder.
