import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../config.js";
import { BoxApiError, createBoxApi, type BoxApi, type BoxSnapshot } from "./box-api.js";
import { systemClock } from "./retry.js";
import { takeSnapshot, type Snapshot } from "./snapshot.js";
import { syncSource } from "./sync.js";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

async function twoSnapshots(t: TestContext): Promise<[Snapshot, Snapshot]> {
  const root = mkdtempSync(path.join(tmpdir(), "mg-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: root });
  git("init", "-q");
  writeFileSync(path.join(root, "a.txt"), "a".repeat(5000));
  git("add", "-A");
  git("commit", "-qm", "first");
  const first = await takeSnapshot(root);
  writeFileSync(path.join(root, "b.txt"), "b");
  return [first, await takeSnapshot(root)];
}

function objectCount(pack: Buffer): number {
  assert.equal(pack.subarray(0, 4).toString(), "PACK");
  return pack.readUInt32BE(8);
}

function setup(snapshots: BoxSnapshot[], answers: (Error | null)[] = []) {
  const packs: (number | null)[] = [];
  const api = {
    state: async () => ({ snapshots, runs: [] }),
    sync: async (_id: string, _target: unknown, pack: AsyncIterable<Uint8Array> | null) => {
      const parts: Uint8Array[] = [];
      if (pack) for await (const part of pack) parts.push(part);
      packs.push(pack ? objectCount(Buffer.concat(parts)) : null);
      const answer = answers.shift();
      if (answer) throw answer;
    },
  } as unknown as BoxApi;
  const clock = { now: () => 0, sleep: async () => {} };
  return { packs, sync: (source: Snapshot) => syncSource({ api, boxId: "b", source, clock, say: () => {} }) };
}

test("a new box gets everything, a warm one only the difference, and the same snapshot no pack", async (t) => {
  const [first, second] = await twoSnapshots(t);
  const cold = setup([]);
  assert.ok((await cold.sync(second)) > 0);
  assert.deepEqual(cold.packs, [6]);
  const warm = setup([{ commit: first.commit, tree: first.tree }]);
  await warm.sync(second);
  assert.deepEqual(warm.packs, [4]);
  const same = setup([{ commit: first.commit, tree: first.tree }, { commit: second.commit, tree: second.tree }]);
  assert.equal(await same.sync(second), 0);
  assert.deepEqual(same.packs, [null]);
});

test("a box that lacks objects gets one full pack, and says so twice only once", async (t) => {
  const [first, second] = await twoSnapshots(t);
  const missing = () => new BoxApiError("missing", { status: 409, missingObjects: true });
  const once = setup([{ commit: first.commit, tree: first.tree }], [missing()]);
  await once.sync(second);
  assert.deepEqual(once.packs, [4, 6]);
  const twice = setup([{ commit: second.commit, tree: second.tree }], [missing(), missing()]);
  await assert.rejects(twice.sync(second), /missing/);
  assert.deepEqual(twice.packs, [null, 6]);
});

test("a pack lost on the way is made and sent again", async (t) => {
  const [, second] = await twoSnapshots(t);
  const { packs, sync } = setup([], [new BoxApiError("lost", { status: 0 })]);
  await sync(second);
  assert.deepEqual(packs, [6, 6]);
});

test("a real upload that the server refuses before reading it leaves no git process behind", async (t) => {
  const [{ root }] = await twoSnapshots(t);
  writeFileSync(path.join(root, "noise.bin"), randomBytes(12_000_000));
  const source = await takeSnapshot(root);
  const server = createServer((req, res) => {
    if (req.method === "POST") res.writeHead(400, { "content-type": "application/json" }).end('{"error":"refused"}');
    else res.writeHead(200, { "content-type": "application/json" }).end('{"snapshots":[],"runs":[]}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const api = createBoxApi({ apiBase: `http://127.0.0.1:${port}`, apiKey: "test-key" } as Config);
  await assert.rejects(syncSource({ api, boxId: "b", source, clock: systemClock, say: () => {} }));
  const left = () =>
    spawnSync("ps", ["-A", "-o", "ppid=,stat=,command="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((line) => new RegExp(`^\\s*${process.pid}\\s+[^Z\\s]\\S*\\s.*pack-objects`).test(line));
  for (let i = 0; i < 100 && left().length; i += 1) await sleep(50);
  assert.deepEqual(left(), []);
});
