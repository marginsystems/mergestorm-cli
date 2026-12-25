import { BoxApiError, createBoxApi, type Box, type BoxApi } from "../boxes/box-api.js";
import { findWorktree } from "../boxes/snapshot.js";
import { boxKey } from "../boxes/workspace.js";
import { loadConfig, type Config } from "../config.js";
import { CommandError, REVIEW_EXIT, plainServerText } from "../errors.js";
import { boxFailureText } from "./run.js";

export const BOX_USAGE = [
  "mergestorm box list [--json]    Mergestorm machines that run or wait for your worktrees",
  "mergestorm box stop [<id>]      Stop this worktree's machines, or the one named",
];

const VCPUS_PER_SLOT = 2;

export type BoxDeps = {
  loadConfig?: () => Promise<Config>;
  createApi?: (cfg: Config) => BoxApi;
  cwd?: string;
  now?: () => number;
  print?: (line: string) => void;
};

function usage(message: string): CommandError {
  return new CommandError(`${message}\nusage: ${BOX_USAGE.join("\n")}`, REVIEW_EXIT.usage, "usage");
}

export function ageLabel(requestedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(requestedAt)) / 60_000);
  if (!Number.isFinite(minutes)) return "-";
  if (minutes < 1) return "<1m";
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatBoxes(boxes: Box[], now: number): string {
  if (boxes.length === 0) return "No boxes. `mergestorm run -- <command>` starts one.";
  const rows = [
    ["ID", "LABEL", "STATE", "SIZE", "AGE"],
    ...boxes.map((box) => [
      plainServerText(box.id),
      plainServerText(box.label),
      plainServerText(box.state === "waiting" && box.waiting_for ? `waiting (${box.waiting_for})` : box.state),
      box.machine === "nvidia" ? "NVIDIA L4" : `${box.size * VCPUS_PER_SLOT} vCPU`,
      ageLabel(box.requested_at, now),
    ]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}

export async function worktreeBoxes(api: BoxApi, cwd: string): Promise<Box[]> {
  const { root } = await findWorktree(cwd);
  const keys = [await boxKey(root, "linux"), await boxKey(root, "nvidia")];
  return (await api.list()).filter((box) => keys.includes(box.workspace_key));
}

export type StopResult<T> = { stopped: T[]; failed: { box: T; reason: string }[] };

export async function stopEach<T extends { id: string }>(api: BoxApi, boxes: T[], signal?: AbortSignal): Promise<StopResult<T>> {
  const answers = await Promise.allSettled(boxes.map((box) => api.stop(box.id, signal)));
  const result: StopResult<T> = { stopped: [], failed: [] };
  answers.forEach((answer, at) => {
    const box = boxes[at]!;
    if (answer.status === "fulfilled") result.stopped.push(box);
    else result.failed.push({ box, reason: boxFailureText(answer.reason) });
  });
  return result;
}

async function stopBoxes(args: string[], api: BoxApi, deps: BoxDeps, print: (line: string) => void): Promise<void> {
  if (args.includes("--all")) throw usage("--all was removed, because it also stopped the machines of other sessions. Nothing was stopped");
  if (args.length > 1) throw usage("name one box");
  const [target] = args;
  if (target?.startsWith("-")) throw usage(`unknown option ${target}`);
  if (target) {
    await api.stop(target);
    print(`Stopped ${plainServerText(target)}`);
    return;
  }
  const mine = await worktreeBoxes(api, deps.cwd ?? process.cwd());
  const name = (box: Box) => plainServerText(`${box.id} (${box.label}${box.machine === "nvidia" ? ", NVIDIA L4" : ""})`);
  if (mine.length === 0) print("This worktree has no box.");
  const { stopped, failed } = await stopEach(api, mine);
  for (const box of stopped) print(`Stopped ${name(box)}`);
  if (failed.length) throw new CommandError(failed.map(({ box, reason }) => `Did not stop ${name(box)}: ${reason}`).join("\n"));
}

export async function cmdBox(args: string[], deps: BoxDeps = {}): Promise<void> {
  const print = deps.print ?? ((line: string) => console.log(line));
  const [action, ...rest] = args;
  if (action === "--help" || action === "-h") {
    print(`usage: ${BOX_USAGE.join("\n")}`);
    return;
  }
  if (action !== "list" && action !== "stop") throw usage(action ? `unknown box command ${action}` : "say list or stop");
  const unknown = action === "list" ? rest.find((arg) => arg !== "--json") : undefined;
  if (unknown) throw usage(`unknown option ${unknown}`);
  const api = (deps.createApi ?? createBoxApi)(await (deps.loadConfig ?? loadConfig)());
  try {
    if (action === "stop") {
      await stopBoxes(rest, api, deps, print);
      return;
    }
    const boxes = await api.list();
    print(rest.includes("--json") ? JSON.stringify(boxes, null, 2) : formatBoxes(boxes, (deps.now ?? Date.now)()));
  } catch (error) {
    throw error instanceof BoxApiError ? new CommandError(boxFailureText(error)) : error;
  }
}
