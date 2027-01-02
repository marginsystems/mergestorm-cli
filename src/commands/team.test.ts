import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { configPath, loadConfig, readStore, removeAccount, renameAccount, saveAccount, serializeStore } from "../config.js";
import { CommandError } from "../errors.js";
import { withTeam } from "../team-choice.js";
import { ACME, GLOBEX, printed, signedIn, teamServer } from "../team-server.testkit.js";
import { cmdTeam } from "./team.js";

const NO_OTHER_REQUEST = { answer: () => ({ status: 500, body: {} }) };

test("team list marks the team in use and prints JSON on request", async (t) => {
  await signedIn(t);
  teamServer(t, NO_OTHER_REQUEST);
  assert.match(await printed(() => cmdTeam(["list"])), /○ Acme {9}member.*\n.*○ Globex Labs {2}admin/);
  await printed(() => cmdTeam(["use", "globex", "labs"]));
  assert.match(await printed(() => cmdTeam(["list"])), /● Globex Labs/);
  assert.deepEqual(JSON.parse(await printed(() => cmdTeam(["list", "--json"]))), { active: GLOBEX.id, teams: [ACME, GLOBEX] });
});

test("team use saves a team for the login, and personal drops it", async (t) => {
  await signedIn(t);
  teamServer(t, NO_OTHER_REQUEST);
  assert.match(await printed(() => cmdTeam([])), /Team {2}none, your personal account/);
  assert.match(await printed(() => cmdTeam(["use", ACME.id])), /now use team Acme \(member\)/);
  assert.deepEqual((await loadConfig()).team, { source: "saved", id: ACME.id, name: "Acme" });
  assert.match(await printed(() => cmdTeam([])), /Team {2}Acme \(member\) · saved for this login/);
  assert.match(await printed(() => withTeam("Globex Labs", () => cmdTeam([]))), /Globex Labs \(admin\) · chosen with --team/);
  assert.deepEqual(JSON.parse(await printed(() => cmdTeam(["--json"]))), { workspace: { type: "team", ...ACME }, source: "saved" });
  await printed(() => cmdTeam(["use", "Personal"]));
  assert.equal((await loadConfig()).team, undefined);
});

test("the saved team survives an older version rewriting the config, a rename and another login", async (t) => {
  await signedIn(t);
  teamServer(t, NO_OTHER_REQUEST);
  await printed(() => cmdTeam(["use", "Acme"]));
  writeFileSync(configPath(), JSON.stringify(serializeStore(await readStore())));
  assert.equal((await loadConfig()).team?.source, "saved");
  await renameAccount("mark", "marks");
  assert.deepEqual((await loadConfig()).team, { source: "saved", id: ACME.id, name: "Acme" });
  await saveAccount("work", { apiKey: "msk_live_work1234rest" }, { activate: true });
  assert.equal((await loadConfig()).team, undefined);
  await removeAccount("marks");
  await saveAccount("marks", { apiKey: "msk_live_mark5678rest" }, { activate: true });
  assert.equal((await loadConfig()).team, undefined);
});

test("a saved team the person left is an error that says what to run", async (t) => {
  await signedIn(t);
  const server = { teams: [ACME, GLOBEX], answer: () => ({ status: 500, body: {} }) };
  teamServer(t, server);
  await printed(() => cmdTeam(["use", "Acme"]));
  server.teams = [GLOBEX];
  await assert.rejects(cmdTeam([]), (err: unknown) => err instanceof CommandError && err.code === "not_team_member" && /mergestorm team use/.test(err.message));
});

test("team list still shows the teams to choose from after the person left the saved one", async (t) => {
  await signedIn(t);
  const server = { teams: [ACME, GLOBEX], answer: () => ({ status: 500, body: {} }) };
  teamServer(t, server);
  await printed(() => cmdTeam(["use", "Acme"]));
  server.teams = [GLOBEX];
  assert.match(await printed(() => cmdTeam(["list"])), /○ Globex Labs[\s\S]*no longer in team Acme.*mergestorm team use/);
  assert.deepEqual(JSON.parse(await printed(() => cmdTeam(["list", "--json"]))), { active: null, teams: [GLOBEX] });
  server.teams = [];
  assert.match(await printed(() => cmdTeam(["list"])), /not in a team[\s\S]*no longer in team Acme/);
});

test("team use needs a saved login, and wrong forms are usage errors", async (t) => {
  await signedIn(t);
  teamServer(t, NO_OTHER_REQUEST);
  const usage = (err: unknown) => err instanceof CommandError && err.code === "usage";
  for (const args of [["use"], ["nope"], ["list", "x"]]) await assert.rejects(cmdTeam(args), usage);
  await assert.rejects(cmdTeam(["use", "Initech"]), (err: unknown) => err instanceof CommandError && err.code === "team_unknown");
  process.env.MERGESTORM_API_KEY = "msk_live_ci";
  await assert.rejects(cmdTeam(["use", "Acme"]), (err: unknown) => usage(err) && /MERGESTORM_TEAM/.test((err as Error).message));
});

test("a person without a team sees that", async (t) => {
  await signedIn(t);
  teamServer(t, { ...NO_OTHER_REQUEST, teams: [] });
  assert.match(await printed(() => cmdTeam(["list"])), /You are not in a team/);
});
