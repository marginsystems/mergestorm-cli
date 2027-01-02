import { resolveClientHeader, MERGESTORM_CLIENT_HEADER } from "./client-header.js";
import { apiBase, resolveApiKey, type Config } from "./config.js";
import { CommandError, REVIEW_EXIT, invalidKeyError, missingKeyError, plainServerText, type CommandErrorCode } from "./errors.js";
import { DEFAULT_API_TIMEOUT_MS, fetchText } from "./limited-fetch.js";
import { PERSONAL, type NamedTeamChoice } from "./team-choice.js";
import { ansi } from "./ui/ansi.js";

export const TEAM_HEADER = "x-mergestorm-team-id";
export const DEFAULT_TEAM_HEADER = "x-mergestorm-default-team-id";
export const WORKSPACE_HEADER = "x-mergestorm-workspace";

export type Team = { id: string; name: string; role: string };
export type Workspace = { type: "personal" | "team"; id: string | null; name: string | null; role: string | null };

const PERSONAL_ROUTE = /^\/api\/(?:v1\/(?:memories|boxes|stormeval|teams|repo-scans|web|me\/key)|analytics)(?:[/?]|$)/;
const SIGN_IN_REFUSALS = ["team_mfa_required", "team_sso_required", "team_sign_in_required"] as const satisfies readonly CommandErrorCode[];

const knownTeams = new WeakMap<Config, Promise<Team[]>>();
const resolvedChoices = new WeakMap<NamedTeamChoice, { login: string; team: Promise<Team> }>();
const answeredBy = new WeakMap<Config, string>();

const isPersonal = (name: string) => name.toLowerCase() === PERSONAL;

function textOf(body: unknown, key: "error" | "message"): string {
  const value = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" ? plainServerText(value).trim() : "";
}

function teamsIn(body: unknown): Team[] {
  const teams = (body as { teams?: unknown } | null)?.teams;
  if (!Array.isArray(teams)) return [];
  return teams.flatMap((value: unknown) => {
    const { id, name, role } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return typeof id === "string" && typeof name === "string"
      ? [{ id, name: plainServerText(name), role: typeof role === "string" ? plainServerText(role) : "" }]
      : [];
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function fetchTeams(cfg: Config): Promise<Team[]> {
  const key = resolveApiKey(cfg);
  if (!key) throw missingKeyError();
  const { res, text } = await fetchText(
    `${apiBase(cfg)}/api/v1/teams`,
    { headers: { Authorization: `Bearer ${key}`, [MERGESTORM_CLIENT_HEADER]: resolveClientHeader(cfg) } },
    DEFAULT_API_TIMEOUT_MS,
  );
  const body = parsed(text);
  if (res.status === 401) throw invalidKeyError();
  if (res.status === 404) {
    throw new CommandError("This Mergestorm server cannot run a command in a team yet. Nothing was sent.", 1, "teams_unavailable");
  }
  if (res.status !== 200) {
    throw new CommandError(`Could not read your teams (HTTP ${res.status}). ${textOf(body, "message")}`.trim(), 1, "teams_unavailable");
  }
  return teamsIn(body);
}

export function listTeams(cfg: Config): Promise<Team[]> {
  const known = knownTeams.get(cfg);
  if (known) return known;
  const teams = fetchTeams(cfg);
  knownTeams.set(cfg, teams);
  teams.catch(() => knownTeams.delete(cfg));
  return teams;
}

const named = (teams: readonly { name: string }[]) => teams.map(({ name }) => name).join(", ");

export async function resolveTeam(cfg: Config, nameOrId: string): Promise<Team> {
  const teams = await listTeams(cfg);
  const wanted = nameOrId.trim().toLowerCase();
  const byId = teams.find(({ id }) => id.toLowerCase() === wanted);
  if (byId) return byId;
  const matches = teams.filter(({ name }) => name.trim().toLowerCase() === wanted);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new CommandError(`You are in ${matches.length} teams named "${nameOrId}". Use an id: ${matches.map(({ id }) => id).join(", ")}.`, REVIEW_EXIT.usage, "team_ambiguous");
  }
  const yours = teams.length > 0 ? `Your teams: ${named(teams)}.` : "You are not in a team.";
  throw new CommandError(`You are not in a team named "${nameOrId}". ${yours}`, REVIEW_EXIT.usage, "team_unknown");
}

function chosenTeam(cfg: Config, choice: NamedTeamChoice): Promise<Team> {
  const login = `${apiBase(cfg)} ${resolveApiKey(cfg) ?? ""}`;
  const resolved = resolvedChoices.get(choice);
  if (resolved?.login === login) return resolved.team;
  const team = resolveTeam(cfg, choice.name);
  resolvedChoices.set(choice, { login, team });
  team.catch(() => resolvedChoices.delete(choice));
  return team;
}

export type TeamRequest = { headers: Record<string, string>; expected: string | null };

export async function teamRequest(cfg: Config, route: string): Promise<TeamRequest> {
  const choice = cfg.team;
  if (!choice || PERSONAL_ROUTE.test(route)) return { headers: {}, expected: null };
  if (choice.source === "saved") return { headers: { [DEFAULT_TEAM_HEADER]: choice.id }, expected: null };
  const id = choice.source === "pinned" ? choice.id : isPersonal(choice.name) ? PERSONAL : (await chosenTeam(cfg, choice)).id;
  return { headers: { [TEAM_HEADER]: id }, expected: id };
}

async function describe(cfg: Config, id: string): Promise<string> {
  if (id === PERSONAL) return "your personal account";
  const team = (await listTeams(cfg).catch((): Team[] => [])).find((candidate) => candidate.id === id);
  return team ? `team ${team.name}` : `team ${id}`;
}

export async function checkAnswer(cfg: Config, request: TeamRequest, answer: { ok: boolean; workspace: string | null }): Promise<void> {
  const { expected } = request;
  const { workspace } = answer;
  if (workspace) answeredBy.set(cfg, workspace);
  if (!expected || workspace === expected) return;
  if (!workspace && (!answer.ok || expected === PERSONAL)) return;
  const answered = workspace ? await describe(cfg, workspace) : "an account it did not name";
  throw new CommandError(`Mergestorm answered for ${answered}, not for ${await describe(cfg, expected)}. Stopped here.`, 1, "workspace_mismatch");
}

export function teamRefusal(cfg: Config, status: number, body: unknown): CommandError | null {
  const error = textOf(body, "error");
  const message = textOf(body, "message");
  if (status === 409 && error === "team_choice_required") {
    const teams = teamsIn(body);
    const listed = teams.map(({ id, name }) => `  --team ${/^[\w.-]+$/.test(name) ? name : JSON.stringify(name)}  (${id})`);
    return new CommandError(["This is in more than one of your teams. Choose one:", ...listed].join("\n"), REVIEW_EXIT.usage, "team_choice_required", {
      teams: teams.map(({ id, name }) => ({ id, name })),
    });
  }
  if (status !== 403) return null;
  if (error === "not_team_member") {
    const saved = cfg.team?.source === "saved" ? cfg.team.name : null;
    return saved
      ? new CommandError(`You are no longer in team ${saved}, the one saved for this login. Run \`mergestorm team use <name>\` or \`mergestorm team use personal\`.`, 1, "not_team_member")
      : new CommandError(message || "You are not in this team.", 1, "not_team_member");
  }
  const code = SIGN_IN_REFUSALS.find((refusal) => refusal === error);
  return code ? new CommandError(message || code, REVIEW_EXIT.auth, code) : null;
}

const TEAM_REFUSALS: readonly (CommandErrorCode | undefined)[] = [...SIGN_IN_REFUSALS, "team_choice_required", "not_team_member", "team_unknown", "team_ambiguous", "teams_unavailable", "workspace_mismatch"];

export function isTeamRefusal(err: unknown): err is CommandError {
  return err instanceof CommandError && TEAM_REFUSALS.includes(err.code);
}

function derived(cfg: Config, team: NonNullable<Config["team"]>): Config {
  const next: Config = { ...cfg, team };
  const known = knownTeams.get(cfg);
  if (known) knownTeams.set(next, known);
  return next;
}

export function inTeam(cfg: Config, id: string): Config {
  return derived(cfg, { source: "pinned", id });
}

export function pinAnswered(cfg: Config): Config {
  const id = answeredBy.get(cfg);
  return id ? inTeam(cfg, id) : cfg;
}

export async function workspaceInUse(cfg: Config): Promise<Workspace | null> {
  const id = answeredBy.get(cfg);
  if (!id) return null;
  if (id === PERSONAL) return { type: "personal", id: null, name: null, role: "owner" };
  const team = (await listTeams(cfg).catch((): Team[] => [])).find((candidate) => candidate.id === id);
  return { type: "team", id, name: team?.name ?? null, role: team?.role || null };
}

export function workspaceLabel(workspace: Workspace): string {
  if (workspace.type === "personal") return "none, your personal account";
  const name = workspace.name ?? workspace.id ?? "unknown";
  return workspace.role ? `${name} (${workspace.role})` : name;
}

export function workspaceLines(workspace: Workspace | null): string[] {
  return workspace ? [ansi.dim(`  Team  ${workspaceLabel(workspace)}`)] : [];
}

export function workspaceField(workspace: Workspace | null): { workspace?: Workspace } {
  return workspace ? { workspace } : {};
}
