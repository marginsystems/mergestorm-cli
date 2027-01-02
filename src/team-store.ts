import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export type SavedTeam = { id: string; name: string };
type SavedTeams = Record<string, SavedTeam>;

export function savedTeamsPath(home: string): string {
  return path.join(home, "teams.json");
}

function savedTeam(value: unknown): SavedTeam | null {
  const { id, name } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return typeof id === "string" && id && typeof name === "string" && name ? { id, name } : null;
}

async function readAll(home: string): Promise<SavedTeams> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(savedTeamsPath(home), "utf8"));
  } catch {
    return {};
  }
  const teams = (raw as { teams?: unknown } | null)?.teams;
  if (!teams || typeof teams !== "object") return {};
  return Object.fromEntries(
    Object.entries(teams).flatMap(([account, value]) => {
      const team = savedTeam(value);
      return team ? [[account, team]] : [];
    }),
  );
}

async function writeAll(home: string, teams: SavedTeams): Promise<void> {
  const file = savedTeamsPath(home);
  await mkdir(home, { recursive: true });
  await writeFile(file, `${JSON.stringify({ teams }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600);
}

export async function readSavedTeam(home: string, account: string): Promise<SavedTeam | null> {
  const teams = await readAll(home);
  return Object.hasOwn(teams, account) ? teams[account]! : null;
}

export async function saveTeam(home: string, account: string, team: SavedTeam): Promise<void> {
  await writeAll(home, { ...(await readAll(home)), [account]: { id: team.id, name: team.name } });
}

export async function forgetTeam(home: string, account: string): Promise<void> {
  const teams = await readAll(home);
  if (!Object.hasOwn(teams, account)) return;
  delete teams[account];
  await writeAll(home, teams);
}

export async function moveTeam(home: string, from: string, to: string): Promise<void> {
  const teams = await readAll(home);
  const team = Object.hasOwn(teams, from) ? teams[from] : undefined;
  if (!team) return;
  delete teams[from];
  await writeAll(home, { ...teams, [to]: team });
}
