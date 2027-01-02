import assert from "node:assert/strict";
import { test } from "node:test";
import { apiFetch, getSettings } from "./api.js";
import { loadConfig, mergestormHome, type Config } from "./config.js";
import { CommandError } from "./errors.js";
import { withTeam } from "./team-choice.js";
import { ACME, API, GLOBEX, signedIn, teamServer } from "./team-server.testkit.js";
import { saveTeam } from "./team-store.js";
import { inTeam, isTeamRefusal, listTeams, pinAnswered, resolveTeam, workspaceInUse, workspaceLabel } from "./teams.js";

const key: Config = { apiKey: "msk_live_mark1234rest", apiBase: API, ignoreEnv: true };
const flag = (name: string): Config => ({ ...key, team: { source: "flag", name } });
const code = (wanted: string, text?: RegExp) => (err: unknown) => err instanceof CommandError && err.code === wanted && (!text || text.test(err.message));
const OK = { body: {} };

test("a chosen team is looked up once and sent with every request", async (t) => {
  await signedIn(t);
  const calls = teamServer(t, { answer: () => OK });
  await withTeam("acme", async () => {
    await apiFetch(await loadConfig(), "/api/v1/me");
    await apiFetch(await loadConfig(), "/api/v1/threads");
  });
  assert.deepEqual(calls.map(({ route, team }) => [route, team]), [["/api/v1/teams", null], ["/api/v1/me", ACME.id], ["/api/v1/threads", ACME.id]]);
});

test("flag, then variable, then the saved team, which is only a default", async (t) => {
  await signedIn(t);
  const calls = teamServer(t, { answer: () => OK });
  await saveTeam(mergestormHome(), "mark", ACME);
  await apiFetch(await loadConfig(), "/api/v1/me");
  assert.deepEqual([calls.at(-1)?.team, calls.at(-1)?.saved], [null, ACME.id]);
  process.env.MERGESTORM_TEAM = GLOBEX.id.toUpperCase();
  await apiFetch(await loadConfig(), "/api/v1/me");
  assert.deepEqual([calls.at(-1)?.team, calls.at(-1)?.saved], [GLOBEX.id, null]);
  await withTeam("personal", async () => apiFetch(await loadConfig(), "/api/v1/me"));
  assert.deepEqual([calls.at(-1)?.team, calls.at(-1)?.saved], ["personal", null]);
});

test("the saved team is not used with a key from the environment", async (t) => {
  await signedIn(t);
  await saveTeam(mergestormHome(), "mark", ACME);
  assert.equal((await loadConfig()).team?.source, "saved");
  process.env.MERGESTORM_API_KEY = "msk_live_ci";
  assert.equal((await loadConfig()).team, undefined);
});

test("machines, memories, repository scans and the key itself never carry a team", async (t) => {
  const calls = teamServer(t, { answer: () => ({ body: {}, workspace: null }) });
  for (const route of ["/api/v1/boxes", "/api/v1/memories?scope=user", "/api/v1/me/key", "/api/v1/web/search", "/api/v1/repo-scans"]) await apiFetch(flag("Acme"), route);
  assert.deepEqual(calls.map(({ team }) => team), [null, null, null, null, null]);
});

test("an older server stops a chosen team before anything is sent, but not the personal account", async (t) => {
  const calls = teamServer(t, { teams: null, answer: () => ({ body: {}, workspace: null }) });
  await assert.rejects(apiFetch(flag("Acme"), "/api/v1/reviews", { method: "POST", json: {} }), code("teams_unavailable", /cannot run a command in a team yet/));
  assert.deepEqual(calls.map(({ route }) => route), ["/api/v1/teams"]);
  assert.equal((await apiFetch(flag("personal"), "/api/v1/me")).status, 200);
});

test("an answer for another account fails and says which one answered", async (t) => {
  let workspace: string | null = "personal";
  teamServer(t, { answer: () => ({ body: {}, workspace }) });
  await assert.rejects(apiFetch(flag("Acme"), "/api/v1/me"), code("workspace_mismatch", /answered for your personal account, not for team Acme/));
  workspace = GLOBEX.id;
  await assert.rejects(apiFetch(flag("Acme"), "/api/v1/me"), code("workspace_mismatch", /answered for team Globex Labs, not for team Acme/));
  await assert.rejects(apiFetch(flag("personal"), "/api/v1/me"), code("workspace_mismatch", /not for your personal account/));
  workspace = null;
  await assert.rejects(apiFetch(flag("Acme"), "/api/v1/me"), code("workspace_mismatch", /an account it did not name/));
});

test("an error without a workspace is reported as that error", async (t) => {
  teamServer(t, { answer: () => ({ status: 503, body: { error: "busy" }, workspace: null }) });
  assert.equal((await apiFetch(flag("Acme"), "/api/v1/me")).status, 503);
});

test("a team is found by name without case or by id, and two of one name list their ids", async (t) => {
  const twin = { ...ACME, id: "33333333-3333-4333-8333-333333333333" };
  teamServer(t, { teams: [ACME, twin, GLOBEX], answer: () => OK });
  assert.equal((await resolveTeam(key, " globex LABS ")).id, GLOBEX.id);
  assert.equal((await resolveTeam(key, twin.id)).id, twin.id);
  await assert.rejects(resolveTeam(key, "acme"), code("team_ambiguous", new RegExp(`${ACME.id}, ${twin.id}`)));
  await assert.rejects(resolveTeam(key, "Initech"), code("team_unknown", /Your teams: Acme, Acme, Globex Labs/));
});

test("a person without a team is told so, and a failed lookup is tried again", async (t) => {
  const calls = teamServer(t, { teams: [], answer: () => OK });
  await assert.rejects(apiFetch(flag("Acme"), "/api/v1/me"), code("team_unknown", /You are not in a team\./));
  const choice = flag("Acme");
  for (const _ of [1, 2]) await assert.rejects(apiFetch(choice, "/api/v1/me"));
  assert.ok(calls.every(({ route }) => route === "/api/v1/teams"));
});

test("a repository in two teams lists the --team form of each", async (t) => {
  teamServer(t, { answer: () => ({ status: 409, body: { error: "team_choice_required", message: "x", teams: [ACME, GLOBEX].map(({ id, name }) => ({ id, name })) }, workspace: null }) });
  await assert.rejects(getSettings(key, { repository: { owner: "acme", repo: "app" } }), (err: unknown) => {
    assert.ok(err instanceof CommandError);
    assert.equal(err.code, "team_choice_required");
    assert.match(err.message, /--team Acme {2}\(1{8}/);
    assert.match(err.message, /--team "Globex Labs" {2}\(2{8}/);
    assert.deepEqual(err.teams, [{ id: ACME.id, name: "Acme" }, { id: GLOBEX.id, name: "Globex Labs" }]);
    return true;
  });
});

test("a saved team the person left says how to choose another, and a sign-in refusal shows the server's text", async (t) => {
  let error = "not_team_member";
  teamServer(t, { answer: () => ({ status: 403, body: { error, message: "Confirm your sign-in." }, workspace: null }) });
  await assert.rejects(apiFetch({ ...key, team: { source: "saved", id: ACME.id, name: "Acme" } }, "/api/v1/me"), code("not_team_member", /no longer in team Acme.*mergestorm team use/));
  await assert.rejects(apiFetch(flag("Acme"), "/api/v1/me"), code("not_team_member", /^Confirm your sign-in\.$/));
  for (error of ["team_mfa_required", "team_sso_required", "team_sign_in_required"]) {
    await assert.rejects(apiFetch(key, "/api/v1/me"), code(error, /^Confirm your sign-in\.$/));
  }
  await apiFetch(key, "/api/v1/me").catch((err: unknown) => assert.equal(isTeamRefusal(err), true));
  assert.equal(isTeamRefusal(new CommandError("x", 1, "forbidden")), false);
  error = "forbidden";
  assert.equal((await apiFetch(key, "/api/v1/me")).status, 403);
});

test("pinAnswered keeps the following requests in the account that answered", async (t) => {
  const calls = teamServer(t, { ownerOf: ({ route }) => (route.includes("repo=app") ? GLOBEX.id : null), answer: () => OK });
  const cfg = { ...key };
  assert.equal(pinAnswered(cfg), cfg);
  await getSettings(cfg, { repository: { owner: "acme", repo: "app" } });
  const pinned = pinAnswered(cfg);
  await apiFetch(pinned, "/api/v1/settings/repos");
  assert.equal(calls.at(-1)?.team, GLOBEX.id);
  assert.deepEqual(await workspaceInUse(pinned), { type: "team", ...GLOBEX });
  assert.deepEqual(await workspaceInUse(inTeam(cfg, ACME.id)), null);
});

test("the workspace is named for people, and unknown for a server that does not say", async (t) => {
  let workspace: string | null = null;
  teamServer(t, { answer: () => ({ body: {}, workspace }) });
  const cfg = { ...key };
  await apiFetch(cfg, "/api/v1/me");
  assert.equal(await workspaceInUse(cfg), null);
  workspace = "personal";
  await apiFetch(cfg, "/api/v1/me");
  const personal = await workspaceInUse(cfg);
  assert.equal(workspaceLabel(personal!), "none, your personal account");
  workspace = ACME.id;
  await apiFetch(cfg, "/api/v1/me");
  assert.equal(workspaceLabel((await workspaceInUse(cfg))!), "Acme (member)");
  assert.equal(workspaceLabel({ type: "team", id: "t9", name: null, role: null }), "t9");
});

test("server text in a team name cannot move the cursor", async (t) => {
  teamServer(t, { teams: [{ ...ACME, name: "Ac\u001b[2Jme" }], answer: () => OK });
  assert.equal((await listTeams(key))[0]?.name, "Acme");
});
