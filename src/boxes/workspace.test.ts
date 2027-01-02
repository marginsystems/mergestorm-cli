import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Box } from "./box-api.js";
import { boxKey, boxesOf, machineId, workspaceKey, workspaceLabel } from "./workspace.js";

function folder(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mg-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("parallel first runs agree on one saved id, readable by the user only", async (t) => {
  const home = path.join(folder(t), "home");
  const ids = await Promise.all(Array.from({ length: 8 }, () => machineId(home)));
  assert.equal(new Set(ids).size, 1);
  assert.equal(await machineId(home), ids[0]);
  assert.deepEqual(readdirSync(home), ["box-machine-id"]);
  assert.equal(statSync(path.join(home, "box-machine-id")).mode & 0o777, 0o600);
  writeFileSync(path.join(home, "box-machine-id"), "junk");
  await assert.rejects(machineId(home), /is damaged/);
});

test("the key is a sha256 of the saved id and the worktree's path", async (t) => {
  const home = folder(t);
  const key = await workspaceKey("/work/one", home, null);
  const id = readFileSync(path.join(home, "box-machine-id"), "utf8").trim();
  assert.equal(key, createHash("sha256").update(`${id}\n/work/one`).digest("hex"));
  assert.notEqual(await workspaceKey("/work/two", home, null), key);
});

test("two Breeze chats that share a home and a folder name get a machine each, and one chat keeps its own", async (t) => {
  const home = folder(t);
  const [first, second] = ["6a1f0000-0000-4000-8000-000000000001", "6a1f0000-0000-4000-8000-000000000002"] as const;
  const before = process.env.MERGESTORM_CHAT_ID;
  t.after(() => {
    if (before === undefined) delete process.env.MERGESTORM_CHAT_ID;
    else process.env.MERGESTORM_CHAT_ID = before;
  });
  const keysOf = async (chatId: string | undefined) => {
    if (chatId === undefined) delete process.env.MERGESTORM_CHAT_ID;
    else process.env.MERGESTORM_CHAT_ID = chatId;
    return [await boxKey("/workspace/shop", "linux", home), await boxKey("/workspace/shop", "nvidia", home)];
  };
  const own = await keysOf(first);
  assert.deepEqual(await keysOf(first), own);
  const all = [...own, ...await keysOf(second), ...await keysOf(undefined)];
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(await keysOf("not-a-chat"), await keysOf(undefined));
});

test("a worktree has its own Linux and NVIDIA box in the account's list", async (t) => {
  const before = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = folder(t);
  t.after(() => {
    if (before === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = before;
  });
  const { signal } = new AbortController();
  const boxOf = async (id: string, root: string, machine: "linux" | "nvidia"): Promise<Box> => ({
    id, workspace_key: await boxKey(root, machine), label: "", size: 2, state: "running", waiting_for: null, requested_at: "", end_reason: null,
  });
  const all = [await boxOf("b1", "/work/one", "nvidia"), await boxOf("b2", "/work/two", "linux"), await boxOf("b3", "/work/one", "linux")];
  const api = { list: async (given?: AbortSignal) => (given === signal ? all : []) };
  assert.deepEqual((await boxesOf(api, "/work/one", signal)).map((box) => box.id), ["b1", "b3"]);
});

test("a Linux box keeps the worktree's key and an NVIDIA box has one of its own", async (t) => {
  const home = folder(t);
  const key = await workspaceKey("/work/one", home, null);
  assert.equal(await boxKey("/work/one", "linux", home, null), key);
  assert.equal(await boxKey("/work/one", "nvidia", home, null), createHash("sha256").update(`${key}\nnvidia`).digest("hex"));
});

test("the label names the worktree's folder and the repository's", async (t) => {
  const repo = path.join(folder(t), "shop");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  assert.equal(await workspaceLabel(repo), "shop");
  const linked = path.join(path.dirname(repo), `cart-${"x".repeat(195)}`);
  git("worktree", "add", "-q", "--detach", linked);
  const label = await workspaceLabel(linked);
  assert.equal(label.length, 200);
  git("worktree", "add", "-q", "--detach", path.join(path.dirname(repo), "cart"));
  assert.equal(await workspaceLabel(path.join(path.dirname(repo), "cart")), "cart (shop)");
});
