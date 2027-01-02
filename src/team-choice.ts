import { CommandError, REVIEW_EXIT } from "./errors.js";
import type { SavedTeam } from "./team-store.js";

export const PERSONAL = "personal";

export type NamedTeamChoice = { source: "flag" | "variable"; name: string };
export type TeamChoice = NamedTeamChoice | ({ source: "saved" } & SavedTeam) | { source: "pinned"; id: string };

let chosenTeam: NamedTeamChoice | "ignored" | undefined;
let variableTeam: NamedTeamChoice | undefined;

async function withChoice<T>(choice: NamedTeamChoice | "ignored", fn: () => Promise<T>): Promise<T> {
  const previous = chosenTeam;
  chosenTeam = choice;
  try {
    return await fn();
  } finally {
    chosenTeam = previous;
  }
}

export async function withTeam<T>(name: string | undefined, fn: () => Promise<T>): Promise<T> {
  return name ? withChoice({ source: "flag", name }, fn) : fn();
}

export async function withoutTeam<T>(fn: () => Promise<T>): Promise<T> {
  return withChoice("ignored", fn);
}

export function teamIsIgnored(): boolean {
  return chosenTeam === "ignored";
}

export function namedTeamChoice(ignoreEnv: boolean | undefined, env: NodeJS.ProcessEnv = process.env): NamedTeamChoice | undefined {
  if (chosenTeam === "ignored") return undefined;
  if (chosenTeam) return chosenTeam;
  const name = ignoreEnv ? "" : (env.MERGESTORM_TEAM?.trim() ?? "");
  if (!name) return undefined;
  if (variableTeam?.name !== name) variableTeam = { source: "variable", name };
  return variableTeam;
}

export function splitTeamFlag(args: readonly string[]): { team?: string; args: string[] } {
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  const rest: string[] = [];
  let team: string | undefined;
  for (let i = 0; i < own.length; i += 1) {
    const arg = own[i]!;
    if (arg !== "--team" && !arg.startsWith("--team=")) {
      rest.push(arg);
      continue;
    }
    const following = own[i + 1];
    const separate = arg === "--team" && following !== undefined && !following.startsWith("-");
    const value = (separate ? following : arg.slice("--team=".length)).trim();
    if (!value) {
      throw new CommandError("--team needs a team name or id, or `personal`. `mergestorm team list` shows your teams.", REVIEW_EXIT.usage, "usage");
    }
    if (separate) i += 1;
    team = value;
  }
  if (end >= 0) rest.push(...args.slice(end));
  return team ? { team, args: rest } : { args: rest };
}
