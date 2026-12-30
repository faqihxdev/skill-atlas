import path from "node:path";
import { reportError } from "../server/shared/log.ts";
import { openConfigStore } from "../server/app/cliSupport.ts";
import { homeDir } from "../server/shared/plan.ts";
import { HELP, parseCommand, type Command } from "./args.ts";
import { runAutostart } from "./commands/autostart.ts";
import { runConfig } from "./commands/config.ts";
import { runDoctor } from "./commands/doctor.ts";
import { chooseDataDir, choosePort, runServe } from "./commands/serve.ts";
import {
  runInstallSkill,
  runSkillPath,
  runSkillStatus,
  runUninstallSkill,
} from "./commands/skill.ts";
import { BlockedError, EXIT, note, print, printJson, UsageError, type ExitCode } from "./output.ts";
import { VERSION } from "./paths.ts";

async function dispatch(command: Command): Promise<ExitCode> {
  if (command.name === "help") {
    print(HELP[command.topic ?? "main"] ?? HELP["main"] ?? "");
    return EXIT.ok;
  }
  if (command.name === "version") {
    print(VERSION);
    return EXIT.ok;
  }
  // The mapped home is read through SKILL_ATLAS_HOME everywhere, so the flag sets it.
  if (command.common.home !== undefined) {
    process.env["SKILL_ATLAS_HOME"] = path.resolve(command.common.home);
  }
  if (command.name === "serve") return runServe(command);

  const dataDir = chooseDataDir(
    command.common.dataDir,
    choosePort(undefined, process.env["SKILL_ATLAS_PORT"], false),
    false,
  );
  const store = openConfigStore(dataDir, process.env);
  switch (command.name) {
    case "doctor":
      return runDoctor(command.common.json, homeDir(), dataDir, store);
    case "config":
      return runConfig(command, { store, home: homeDir(), dataDir });
    case "skill-path":
      return runSkillPath(command.common.json);
    case "skill-status":
      return runSkillStatus(command.common.json, homeDir());
    case "install-skill":
      return runInstallSkill(command, homeDir());
    case "uninstall-skill":
      return runUninstallSkill(command, homeDir());
    case "autostart":
      return runAutostart(command, dataDir);
  }
}

async function main(argv: readonly string[]): Promise<ExitCode> {
  let json = argv.includes("--json");
  try {
    const command = parseCommand(argv);
    if ("common" in command) json = command.common.json;
    return await dispatch(command);
  } catch (error) {
    if (error instanceof UsageError) {
      note(`${error.message}\nRun "skill-atlas help" for usage.`);
      return EXIT.usage;
    }
    if (error instanceof BlockedError) {
      if (json) printJson({ error: { code: error.code, message: error.message } });
      else note(error.message);
      return EXIT.blocked;
    }
    reportError("cli", error);
    return EXIT.failed;
  }
}

process.exitCode = await main(process.argv.slice(2));
