import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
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
const home = mkdtempSync(path.join(tmpdir(), "mg-sync-home-"));
process.env.MERGESTORM_HOME = home;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const TOO_LARGE = /^Error: the source to send is larger than 510 MiB, the most one upload can have\. Add large files that the command does not need to \.gitignore or \.git\/info\/exclude\. When Git already tracks one, also remove it/;

function repository(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "mg-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: root });
  git("init", "-q");
  const commit = (files: Record<string, string | Buffer>) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
    git("add", "-A");
    git("commit", "-qm", "files");
  };
  const capture = async () => {
    const source = await takeSnapshot(root);
    t.after(() => source.dispose());
    return source;
  };
  return { root, git, commit, capture };
}

async function realApi(t: TestContext, answer: RequestListener): Promise<BoxApi> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return createBoxApi({ apiBase: `http://127.0.0.1:${port}`, apiKey: "test-key" } as Config);
}

async function twoSnapshots(t: TestContext): Promise<[Snapshot, Snapshot]> {
  const { root, commit } = repository(t);
  commit({ "a.txt": "a".repeat(5000) });
  const first = await takeSnapshot(root);
  await first.dispose();
  writeFileSync(path.join(root, "b.txt"), "b");
  const second = await takeSnapshot(root);
  t.after(() => second.dispose());
  return [first, second];
}

async function noGitLeft(): Promise<void> {
  const left = () =>
    spawnSync("ps", ["-A", "-o", "ppid=,stat=,command="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((line) => new RegExp(`^\\s*${process.pid}\\s+[^Z\\s]\\S*\\s.*pack-objects`).test(line));
  for (let i = 0; i < 100 && left().length; i += 1) await sleep(50);
  assert.deepEqual(left(), []);
}

function objectCount(pack: Buffer): number {
  assert.equal(pack.subarray(0, 4).toString(), "PACK");
  return pack.readUInt32BE(8);
}

function setup(snapshots: BoxSnapshot[], answers: (Error | null)[] = [], card?: string | null, maxBytes?: number) {
  const packs: (number | null)[] = [];
  const said: string[] = [];
  const api = {
    state: async () => ({ snapshots, runs: [], card }),
    sync: async (_id: string, _target: unknown, pack: AsyncIterable<Uint8Array> | null) => {
      const at = packs.push(null) - 1;
      const parts: Uint8Array[] = [];
      if (pack) {
        for await (const part of pack) parts.push(part);
        packs[at] = objectCount(Buffer.concat(parts));
      }
      const answer = answers.shift();
      if (answer) throw answer;
    },
  } as unknown as BoxApi;
  const clock = { now: () => 0, sleep: async () => {} };
  const sync = (source: Snapshot) => syncSource({ api, boxId: "b", source, clock, say: (line) => said.push(line), maxBytes });
  return { api, packs, said, sync };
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

test("a warm upload skips identical untracked media after cleanup and recovers if the box lost it", async (t) => {
  const [{ root }] = await twoSnapshots(t);
  writeFileSync(path.join(root, "b.txt"), randomBytes(1_100_000));
  const first = await takeSnapshot(root);
  t.after(() => first.dispose());
  assert.ok((await setup([]).sync(first)) > 1_000_000);
  await first.dispose();
  writeFileSync(path.join(root, "script.js"), "updated");
  const next = await takeSnapshot(root);
  t.after(() => next.dispose());
  const state = [{ commit: first.commit, tree: first.tree }];
  const warm = setup(state);
  assert.ok((await warm.sync(next)) < 10_000);
  assert.deepEqual(warm.packs, [4]);
  const stale = setup(state);
  assert.ok((await stale.sync(next)) > 1_000_000);
  assert.deepEqual(stale.packs, [5]);
  writeFileSync(path.join(root, "script.js"), "updated again");
  const last = await takeSnapshot(root);
  t.after(() => last.dispose());
  const missing = new BoxApiError("missing", { status: 409, missingObjects: true });
  const recover = setup([{ commit: next.commit, tree: next.tree }], [missing]);
  await recover.sync(last);
  assert.deepEqual(recover.packs, [4, 7]);
});

test("the card of the machine is named once, also when the source is sent twice", async (t) => {
  const [first, second] = await twoSnapshots(t);
  const missing = new BoxApiError("missing", { status: 409, missingObjects: true });
  const resent = setup([{ commit: first.commit, tree: first.tree }], [missing], "NVIDIA A10G");
  await resent.sync(second);
  assert.deepEqual([resent.packs, resent.said], [[4, 6], ["GPU: NVIDIA A10G"]]);
  for (const card of [null, undefined]) {
    const unnamed = setup([], [], card);
    await unnamed.sync(second);
    assert.deepEqual(unnamed.said, []);
  }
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
  t.after(() => source.dispose());
  const api = await realApi(t, (req, res) => {
    if (req.method === "POST") res.writeHead(400, { "content-type": "application/json" }).end('{"error":"refused"}');
    else res.writeHead(200, { "content-type": "application/json" }).end('{"snapshots":[],"runs":[]}');
  });
  await assert.rejects(syncSource({ api, boxId: "b", source, clock: systemClock, say: () => {} }));
  await noGitLeft();
});

test("source over the limit is refused before anything is sent, also when the box asks for all of it", async (t) => {
  const { commit, capture } = repository(t);
  commit({ "movie.mp4": randomBytes(1_500_000) });
  const source = await capture();
  const cold = setup([], [], undefined, 1_000_000);
  await assert.rejects(cold.sync(source), TOO_LARGE);
  assert.deepEqual(cold.packs, []);
  assert.deepEqual(cold.said, ["checking whether about 1.5 MB of source fits into one upload"]);
  const missing = new BoxApiError("missing", { status: 409, missingObjects: true });
  const warm = setup([{ commit: source.commit, tree: source.tree }], [missing], undefined, 1_000_000);
  await assert.rejects(warm.sync(source), TOO_LARGE);
  assert.deepEqual(warm.packs, [null]);
});

test("a stop while the size is checked ends at once and sends nothing", async (t) => {
  const { commit, capture } = repository(t);
  commit({ "movie.mp4": randomBytes(4_000_000) });
  const { api, packs } = setup([]);
  const stop = new AbortController();
  const say = () => void setImmediate(() => stop.abort(new Error("stopped")));
  await assert.rejects(syncSource({ api, boxId: "b", source: await capture(), clock: systemClock, signal: stop.signal, say, maxBytes: 1_000_000 }), /^Error: stopped$/);
  assert.deepEqual(packs, []);
  await noGitLeft();
});

test("source that only looks too large is sent", async (t) => {
  const { commit, capture } = repository(t);
  const noise = randomBytes(400_000);
  commit(Object.fromEntries([1, 2, 3, 4, 5].map((end) => [`copy-${end}.bin`, Buffer.concat([noise, Buffer.from([end])])])));
  const { packs, said, sync } = setup([], [], undefined, 1_000_000);
  const bytes = await sync(await capture());
  assert.ok(bytes > 400_000 && bytes < 1_000_000, String(bytes));
  assert.equal(packs.length, 1);
  assert.deepEqual(said, ["checking whether about 2.0 MB of source fits into one upload", "sending about 2.0 MB of source"]);
});

test("an upload that turns out too large stops at the limit, says why and is not sent again", async (t) => {
  const { git, commit, capture } = repository(t);
  const noise = randomBytes(3_000_000);
  commit({ "movie.mp4": noise });
  commit({ "movie.mp4": noise.subarray(0, 2_500_000) });
  git("repack", "-adfq");
  const uploads = { started: 0, arrived: 0, closed: 0 };
  let received = 0;
  const server = await realApi(t, (req, res) => {
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end('{"snapshots":[],"runs":[]}');
    uploads.arrived += 1;
    req.on("error", () => {});
    req.on("data", (part: Buffer) => void (received += part.length));
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    req.on("close", () => void (uploads.closed += 1));
  });
  const sync: BoxApi["sync"] = (...upload) => {
    uploads.started += 1;
    return server.sync(...upload);
  };
  const api = { ...server, sync };
  const said: string[] = [];
  await assert.rejects(syncSource({ api, boxId: "b", source: await capture(), clock: systemClock, say: (line) => said.push(line), maxBytes: 1_000_000 }), TOO_LARGE);
  for (let i = 0; i < 200 && uploads.closed < uploads.started; i += 1) await sleep(50);
  assert.deepEqual([uploads, said], [{ started: 1, arrived: 1, closed: 1 }, []]);
  assert.ok(received <= 1_000_000, String(received));
});
