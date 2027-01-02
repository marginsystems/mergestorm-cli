import assert from "node:assert/strict";
import { test } from "node:test";
import { repoNotConnectedMessage } from "./repo-not-connected.js";

test("a repository missing from the connected list names both ways to connect it", () => {
  assert.equal(
    repoNotConnectedMessage("acme", "app"),
    "acme/app is not connected to this account. Install Vortex on it (https://github.com/apps/mergestorm-vortex/installations/new), or if Vortex is already installed, turn the repository on under Settings → Reviews (https://mergestorm.ai/settings#reviews).",
  );
});

test("a person in a team is told that a team may have the repository", () => {
  assert.match(repoNotConnectedMessage("acme", "app", [{ name: "Acme" }, { name: "Globex" }]), / If a team has it, choose the team: Acme, Globex\.$/);
});
