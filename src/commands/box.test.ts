import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoxApiError, type Box, type BoxApi } from "../boxes/box-api.js";
import { workspaceKey } from "../boxes/workspace.js";
import { CommandError } from "../errors.js";
import { ageLabel, cmdBox, formatBoxes } from "./box.js";

const NOW = Date.parse("2026-12-23T12:00:00Z");

function box(fields: Partial<Box>): Box {
  return { id: "b1", workspace_key: "k", label: "shop", size: 2, state: "running", waiting_for: null, requested_at: "2026-12-23T10:55:00Z", end_reason: null, ...fields };
}

function setup(boxes: Box[], cwd?: string) {
  const printed: string[] = [];
  const stopped: string[] = [];
  const api = {
    list: async () => boxes,
    stop: async (id: string) => {
      stopped.push(id);
      return box({ id, state: "ended" });
    },
  } as unknown as BoxApi;
  const run = (...args: string[]) => cmdBox(args, { loadConfig: async () => ({}), createApi: () => api, cwd, now: () => NOW, print: (line) => printed.push(line) });
  return { printed, stopped, run };
}

function worktree(t: TestContext): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-box-")));
  const previous = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(root, "home");
  t.after(() => {
    if (previous === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

test("box list prints one row a box, or the raw list", async () => {
  const boxes = [box({}), box({ id: "b2", label: "cart\u001b[31m (shop)", size: 4, state: "waiting", waiting_for: "server", requested_at: "2026-12-23T11:59:40Z" })];
  assert.equal(
    formatBoxes(boxes, NOW),
    ["ID  LABEL        STATE             SIZE    AGE", "b1  shop         running           4 vCPU  1h 5m", "b2  cart (shop)  waiting (server)  8 vCPU  <1m"].join("\n"),
  );
  assert.equal(ageLabel("2026-12-23T11:18:00Z", NOW), "42m");
  const { printed, run } = setup(boxes);
  await run("list", "--json");
  assert.deepEqual(JSON.parse(printed[0]!), boxes);
  const none = setup([]);
  await none.run("list");
  assert.match(none.printed[0]!, /^No boxes/);
});

test("box stop takes an id, --all, or this worktree's box", async (t) => {
  const root = worktree(t);
  const mine = box({ id: "mine", workspace_key: await workspaceKey(root) });
  const { stopped, run } = setup([box({ id: "other" }), mine], root);
  await run("stop");
  await run("stop", "named");
  await run("stop", "--all");
  assert.deepEqual(stopped, ["mine", "named", "other", "mine"]);
  const without = setup([box({ id: "other" })], root);
  await without.run("stop");
  assert.deepEqual([without.stopped, without.printed], [[], ["This worktree has no box."]]);
});

test("wrong arguments stop nothing", async () => {
  const { stopped, run } = setup([box({})]);
  for (const args of [[], ["start"], ["list", "x"], ["stop", "a", "b"], ["stop", "--every"]]) {
    await assert.rejects(run(...args), (error: unknown) => error instanceof CommandError && error.exitCode === 2);
  }
  assert.deepEqual(stopped, []);
});

test("an account without machines gets the same refusal as mergestorm run", async () => {
  const refuse = async () => {
    throw new BoxApiError("Boxes are not available on this account.", { status: 403, code: "boxes_not_available" });
  };
  const api = { list: refuse, stop: refuse } as unknown as BoxApi;
  for (const args of [["list"], ["stop", "named"], ["stop", "--all"]]) {
    await assert.rejects(
      cmdBox(args, { loadConfig: async () => ({}), createApi: () => api, print: () => undefined }),
      (error: unknown) => error instanceof CommandError && error.message === "Mergestorm machines are not available on this account yet.",
    );
  }
});
