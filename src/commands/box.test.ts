import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoxApiError, type Box, type BoxApi } from "../boxes/box-api.js";
import { boxKey } from "../boxes/workspace.js";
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
  return { printed, stopped, api, run };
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
  assert.match(formatBoxes([box({ machine: "nvidia" })], NOW), /^b1 +shop +running +NVIDIA GPU +1h 5m$/m);
  assert.equal(ageLabel("2026-12-23T11:18:00Z", NOW), "42m");
  const { printed, run } = setup(boxes);
  await run("list", "--json");
  assert.deepEqual(JSON.parse(printed[0]!), boxes);
  const none = setup([]);
  await none.run("list");
  assert.match(none.printed[0]!, /^No boxes/);
});

test("box list shows the Surge minutes and the hold of each machine when the server sends them", () => {
  const unknown = JSON.parse('{"surge_minutes":4,"billing_hold":"later\\u001b[31m"}') as Partial<Box>;
  const boxes = [
    box({ surge_minutes: 6, billing_hold: null }),
    box({ id: "b2", size: 4, surge_minutes: 120, billing_hold: "balance" }),
    box({ id: "b3", surge_minutes: 2, billing_hold: "cap" }),
    box({ id: "b4", state: "waiting", waiting_for: "slot", surge_minutes: 0, billing_hold: null }),
    box({ id: "b5", surge_minutes: null }),
    box({ id: "b6", ...unknown }),
  ];
  assert.equal(
    formatBoxes(boxes, NOW),
    [
      "ID  LABEL  STATE                            SIZE    AGE    SURGE MINUTES",
      "b1  shop   running                          4 vCPU  1h 5m  6",
      "b2  shop   running (no Surge minutes left)  8 vCPU  1h 5m  120",
      "b3  shop   running (spend cap reached)      4 vCPU  1h 5m  2",
      "b4  shop   waiting (slot)                   4 vCPU  1h 5m  0",
      "b5  shop   running                          4 vCPU  1h 5m  -",
      "b6  shop   running (later)                  4 vCPU  1h 5m  4",
    ].join("\n"),
  );
});

test("box stop takes an id or this worktree's box, and leaves the others alone", async (t) => {
  const root = worktree(t);
  const mine = box({ id: "mine", workspace_key: await boxKey(root, "linux") });
  const { stopped, run } = setup([box({ id: "other" }), mine], root);
  await run("stop");
  await run("stop", "named");
  assert.deepEqual(stopped, ["mine", "named"]);
  const without = setup([box({ id: "other" })], root);
  await without.run("stop");
  assert.deepEqual([without.stopped, without.printed], [[], ["This worktree has no box."]]);
});

test("box stop ends the worktree's Linux box and its NVIDIA box, and says which", async (t) => {
  const root = worktree(t);
  const linux = box({ id: "one", workspace_key: await boxKey(root, "linux") });
  const card = box({ id: "two", workspace_key: await boxKey(root, "nvidia"), machine: "nvidia" });
  const { stopped, printed, run } = setup([linux, box({ id: "other" }), card], root);
  await run("stop");
  assert.deepEqual(stopped, ["one", "two"]);
  assert.deepEqual(printed, ["Stopped one (shop)", "Stopped two (shop, NVIDIA GPU)"]);
});

test("a box that cannot be stopped does not keep the other one running, and both are named", async (t) => {
  const root = worktree(t);
  const linux = box({ id: "one", workspace_key: await boxKey(root, "linux") });
  const card = box({ id: "two", workspace_key: await boxKey(root, "nvidia"), machine: "nvidia" });
  const { stopped, printed, api, run } = setup([linux, card], root);
  const stop = api.stop;
  api.stop = async (id) => (id === "one" ? Promise.reject(new BoxApiError("Lost the connection", { status: 0 })) : stop(id));
  await assert.rejects(run("stop"), (error: unknown) => error instanceof CommandError && error.message === "Did not stop one (shop): Lost the connection");
  assert.deepEqual([stopped, printed], [["two"], ["Stopped two (shop, NVIDIA GPU)"]]);
});

test("wrong arguments stop nothing", async () => {
  const { stopped, run } = setup([box({})]);
  for (const args of [[], ["start"], ["list", "x"], ["stop", "a", "b"], ["stop", "--every"], ["stop", "--all"], ["stop", "b1", "--all"]]) {
    await assert.rejects(run(...args), (error: unknown) => error instanceof CommandError && error.exitCode === 2);
  }
  assert.deepEqual(stopped, []);
});

test("an account without machines gets the same refusal as mergestorm run", async () => {
  const refuse = async () => {
    throw new BoxApiError("Boxes are not available on this account.", { status: 403, code: "boxes_not_available" });
  };
  const api = { list: refuse, stop: refuse } as unknown as BoxApi;
  for (const args of [["list"], ["stop", "named"]]) {
    await assert.rejects(
      cmdBox(args, { loadConfig: async () => ({}), createApi: () => api, print: () => undefined }),
      (error: unknown) => error instanceof CommandError && error.message === "Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing.",
    );
  }
});
