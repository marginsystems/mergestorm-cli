import { loadConfig, mergestormHome, resolveApiKey, savedLogin, type Config } from "../config.js";
import { CommandError, REVIEW_EXIT, missingKeyError } from "../errors.js";
import { PERSONAL } from "../team-choice.js";
import { forgetTeam, saveTeam } from "../team-store.js";
import { listTeams, resolveTeam, workspaceLabel, type Team, type Workspace } from "../teams.js";
import { ansi } from "../ui/ansi.js";
import { present } from "../ui/present.js";

export const TEAM_USAGE = "usage: mergestorm team [--json] | list [--json] | use <name|id|personal>";

const PERSONAL_WORKSPACE: Workspace = { type: "personal", id: null, name: null, role: "owner" };

type ChosenTeam = { team: Team | null; left: string | null };

async function chosenTeam(cfg: Config): Promise<ChosenTeam> {
  const choice = cfg.team;
  if (!choice || choice.source === "pinned") return { team: null, left: null };
  if (choice.source !== "saved") {
    return { team: choice.name.toLowerCase() === PERSONAL ? null : await resolveTeam(cfg, choice.name), left: null };
  }
  const team = (await listTeams(cfg)).find(({ id }) => id === choice.id) ?? null;
  return { team, left: team ? null : `You are no longer in team ${choice.name}, the one saved for this login. Run \`mergestorm team use <name>\` or \`mergestorm team use personal\`.` };
}

const CHOSEN_BY: Record<NonNullable<Config["team"]>["source"], string> = {
  flag: "chosen with --team",
  variable: "chosen with MERGESTORM_TEAM",
  saved: "saved for this login",
  pinned: "chosen for this command",
};

async function showTeam(cfg: Config, asJson: boolean): Promise<void> {
  const { team, left } = await chosenTeam(cfg);
  if (left) throw new CommandError(left, 1, "not_team_member");
  const workspace: Workspace = team ? { type: "team", ...team } : PERSONAL_WORKSPACE;
  if (asJson) {
    console.log(JSON.stringify({ workspace, source: cfg.team?.source ?? null }, null, 2));
    return;
  }
  await present("Team", [
    `  Team  ${ansi.bold(workspaceLabel(workspace))}${cfg.team ? ansi.dim(` · ${CHOSEN_BY[cfg.team.source]}`) : ""}`,
    ansi.dim("  A command about a repository, review or stack runs in the account that has it."),
  ]);
}

async function showTeams(cfg: Config, asJson: boolean): Promise<void> {
  const teams = await listTeams(cfg);
  const { team: inUse, left } = await chosenTeam(cfg);
  if (asJson) {
    console.log(JSON.stringify({ active: inUse?.id ?? null, teams }, null, 2));
    return;
  }
  if (teams.length === 0) {
    await present("Teams", ["  You are not in a team.", ...(left ? ["", `  ${left}`] : [])]);
    return;
  }
  const width = Math.max(...teams.map(({ name }) => name.length));
  await present("Teams", [
    ...teams.map((team) => {
      const mark = team.id === inUse?.id ? ansi.brightGreen("●") : ansi.dim("○");
      return `  ${mark} ${team.name.padEnd(width)}  ${team.role.padEnd(6)}  ${ansi.dim(team.id)}`;
    }),
    ...(left ? ["", `  ${left}`] : []),
    "",
    ansi.dim("  team use <name> saves one for this login · --team <name> runs one command in a team"),
  ]);
}

async function useTeam(cfg: Config, name: string): Promise<void> {
  const login = savedLogin(cfg);
  if (!login) {
    throw new CommandError("MERGESTORM_API_KEY supplies the key here, so there is no saved login to keep a team for. Set MERGESTORM_TEAM instead.", REVIEW_EXIT.usage, "usage");
  }
  if (name.toLowerCase() === PERSONAL) {
    await forgetTeam(mergestormHome(), login);
    await present("Team", ["  Commands that name no repository now use your personal account."]);
    return;
  }
  const team = await resolveTeam(cfg, name);
  await saveTeam(mergestormHome(), login, team);
  await present("Team", [`  Commands that name no repository now use team ${ansi.bold(team.name)} (${team.role}).`]);
}

export async function cmdTeam(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const [sub, ...rest] = args.filter((arg) => arg !== "--json");
  if (sub === "--help" || sub === "-h" || sub === "help") {
    console.log(TEAM_USAGE);
    return;
  }
  const name = rest.join(" ").trim();
  if (sub !== undefined && sub !== "list" && sub !== "use") throw new CommandError(`unknown team subcommand: ${sub}\n${TEAM_USAGE}`, REVIEW_EXIT.usage, "usage");
  if (sub === "use" ? !name : rest.length > 0) throw new CommandError(TEAM_USAGE, REVIEW_EXIT.usage, "usage");
  const cfg = await loadConfig();
  if (!resolveApiKey(cfg)) throw missingKeyError();
  if (sub === "use") await useTeam(cfg, name);
  else if (sub === "list") await showTeams(cfg, asJson);
  else await showTeam(cfg, asJson);
}
