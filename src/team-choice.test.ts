import assert from "node:assert/strict";
import { test } from "node:test";
import { CommandError } from "./errors.js";
import { namedTeamChoice, splitTeamFlag, teamIsIgnored, withTeam, withoutTeam } from "./team-choice.js";

test("splitTeamFlag lifts --team out of any position and leaves the command after -- alone", () => {
  assert.deepEqual(splitTeamFlag(["--team", "Acme", "credits", "--json"]), { team: "Acme", args: ["credits", "--json"] });
  assert.deepEqual(splitTeamFlag(["stack", "list", "--team=Globex Labs"]), { team: "Globex Labs", args: ["stack", "list"] });
  assert.deepEqual(splitTeamFlag(["review", "main"]), { args: ["review", "main"] });
  assert.deepEqual(splitTeamFlag(["run", "--", "deploy", "--team", "x"]), { args: ["run", "--", "deploy", "--team", "x"] });
});

test("--team without a value is a usage error", () => {
  for (const args of [["--team"], ["--team="], ["--team", "--json"], ["--team", "--", "x"]]) {
    assert.throws(() => splitTeamFlag(args), (err: unknown) => err instanceof CommandError && err.code === "usage" && /--team needs a team name or id/.test(err.message));
  }
});

test("the flag beats the variable, and a personal command sees neither", async () => {
  const env = { MERGESTORM_TEAM: " Acme " };
  assert.deepEqual(namedTeamChoice(false, env), { source: "variable", name: "Acme" });
  assert.equal(namedTeamChoice(false, env), namedTeamChoice(false, env));
  assert.equal(namedTeamChoice(true, env), undefined);
  assert.equal(namedTeamChoice(false, {}), undefined);
  await withTeam("Globex Labs", async () => {
    assert.deepEqual(namedTeamChoice(false, env), { source: "flag", name: "Globex Labs" });
    await withoutTeam(async () => {
      assert.equal(teamIsIgnored(), true);
      assert.equal(namedTeamChoice(false, env), undefined);
    });
    await withTeam(undefined, async () => assert.equal(namedTeamChoice(false, env)?.name, "Globex Labs"));
  });
  assert.equal(teamIsIgnored(), false);
});
