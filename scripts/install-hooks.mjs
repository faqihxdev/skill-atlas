// Points git at .githooks. It writes .git/config only when the setting differs, because worktrees
// share that file and installs running side by side would race for its lock.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();

try {
  let current = "";
  try {
    current = git("config", "--get", "core.hooksPath");
  } catch {
    // Not set yet.
  }
  if (current !== ".githooks") git("config", "core.hooksPath", ".githooks");
} catch {
  // Not a git checkout, or git is missing: there are no hooks to turn on.
}
