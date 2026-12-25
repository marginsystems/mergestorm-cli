import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { boxKey, machineId, workspaceKey, workspaceLabel } from "./workspace.js";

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
  const key = await workspaceKey("/work/one", home);
  const id = readFileSync(path.join(home, "box-machine-id"), "utf8").trim();
  assert.equal(key, createHash("sha256").update(`${id}\n/work/one`).digest("hex"));
  assert.notEqual(await workspaceKey("/work/two", home), key);
});

test("a Linux box keeps the worktree's key and an NVIDIA box has one of its own", async (t) => {
  const home = folder(t);
  const key = await workspaceKey("/work/one", home);
  assert.equal(await boxKey("/work/one", "linux", home), key);
  assert.equal(await boxKey("/work/one", "nvidia", home), createHash("sha256").update(`${key}\nnvidia`).digest("hex"));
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
