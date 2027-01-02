#!/usr/bin/env node
import { stdin as input, stdout as output } from "node:process";
import { splitAccountFlag, withAccount } from "./config.js";
import { CommandError } from "./errors.js";
import { splitTeamFlag, withTeam } from "./team-choice.js";
import {
  dispatchCommand,
  formatUsageBody,
} from "./commands/registry.js";
import {
  isSupportedNode,
  unsupportedNodeMessage,
} from "./node-version.js";
import { runShell } from "./shell.js";
import { ansi } from "./ui/ansi.js";
import { printWordmark } from "./ui/banner.js";
import { cliVersion } from "./version.js";

process.env.NoDefaultCurrentDirectoryInExePath = "1";

if (!isSupportedNode()) {
  console.error(unsupportedNodeMessage());
  process.exit(1);
}

function usage(): void {
  printWordmark();
  console.log(`Usage:
${formatUsageBody()}
`);
}

async function runCommand(cmd: string, args: string[], chosen: { account?: string; team?: string }): Promise<void> {
  if (cmd === "help" || cmd === "?") {
    usage();
    return;
  }
  const ok = await dispatchCommand(cmd, args, { mode: "oneshot", ...chosen });
  if (!ok) {
    usage();
    throw new CommandError(`unknown command: ${cmd}`);
  }
}

async function main(): Promise<void> {
  try {
    const { account, args: unnamed } = splitAccountFlag(process.argv.slice(2));
    const { team, args: argv } = splitTeamFlag(unnamed);
    const [cmd, ...args] = argv;

    if (!cmd) {
      if (input.isTTY && output.isTTY) {
        await withAccount(account, () => withTeam(team, () => runShell()));
        return;
      }
      usage();
      return;
    }

    if (cmd === "-h" || cmd === "--help" || cmd === "help" || cmd === "?") {
      usage();
      return;
    }

    if (cmd === "-v" || cmd === "--version" || cmd === "version") {
      console.log(cliVersion());
      return;
    }

    await runCommand(cmd, args, { account, team });
  } catch (err) {
    if (err instanceof CommandError) {
      if (!err.alreadyPrinted) console.error(err.message);
      process.exitCode = err.exitCode;
      return;
    }
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(ansi.red(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
