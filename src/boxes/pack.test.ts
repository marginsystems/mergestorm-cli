import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { PackStream, estimatedPackBytes, objectsToSend, snapshotsKnownHere } from "./pack.js";
import { takeSnapshot, type Snapshot } from "./snapshot.js";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function git(cwd: string, args: string[], input?: Buffer): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}

function repo(t: TestContext): string {
  const root = mkdtempSync(path.join(tmpdir(), "mg-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-q", "-b", "main"]);
  return root;
}

function lines(...from: number[]): string {
  return Array.from({ length: 400 }, (_, i) => `line ${i} ${from.includes(i) ? "changed" : "same"}`).join("\n");
}

async function capture(t: TestContext, root: string): Promise<Snapshot> {
  const snapshot = await takeSnapshot(root);
  t.after(() => snapshot.dispose());
  return snapshot;
}

async function packed(source: Snapshot, objects: Buffer): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const stream = new PackStream(source, objects);
  for await (const part of stream) parts.push(part);
  const pack = Buffer.concat(parts);
  assert.equal(stream.bytes, pack.length);
  return pack;
}

test("the second pack holds only new objects and is complete on its own", async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, "big.txt"), lines());
  writeFileSync(path.join(root, "still.txt"), "still");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  const first = await capture(t, root);
  writeFileSync(path.join(root, "big.txt"), lines(7));
  const second = await capture(t, root);

  const full = await objectsToSend(first, []);
  const delta = await objectsToSend(second, [first.tree]);
  const ids = delta.toString().trim().split("\n").map((line) => line.split(" ")[0]).sort();
  const blob = git(root, ["hash-object", "big.txt"]).trim();
  assert.deepEqual(ids, [second.commit, second.head, second.tree, blob].sort());
  assert.ok((await estimatedPackBytes(first, full)) > 0);

  const box = repo(t);
  git(box, ["index-pack", "--stdin"], await packed(first, full));
  git(box, ["index-pack", "--stdin"], await packed(second, delta));
  assert.equal(git(box, ["show", `${second.commit}:big.txt`]), lines(7));
  assert.equal(git(box, ["show", `${second.head}:big.txt`]), lines());
});

test("only snapshots that exist here are used, and odd ids never reach git", async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, "a.txt"), "a");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  const source = await capture(t, root);
  const { commit, tree } = source;
  const known = await snapshotsKnownHere(source, [{ commit, tree: "0".repeat(39) + "1" }, { commit, tree }, { commit, tree: "--all" }, { commit, tree: `${tree}\nHEAD` }]);
  assert.deepEqual(known, [tree]);
  assert.deepEqual(await snapshotsKnownHere(source, [{ commit: "--all", tree }]), []);
});

test("a pack git cannot make fails instead of ending early", async (t) => {
  const root = repo(t);
  git(root, ["commit", "--allow-empty", "-qm", "first"]);
  const stream = new PackStream(await capture(t, root), Buffer.from(`${"1".repeat(40)}\n`));
  await assert.rejects(async () => {
    for await (const _part of stream);
  }, /git pack-objects failed/);
  assert.match(stream.failure?.message ?? "", /git pack-objects failed/);
});

test("a pack over the limit fails at the limit and ends its git process", async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, "noise.bin"), randomBytes(4_000_000));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  const snapshot = await capture(t, root);
  const stream = new PackStream(snapshot, await objectsToSend(snapshot, []), 1_000_000);
  let received = 0;
  await assert.rejects(async () => {
    for await (const part of stream) received += part.length;
  }, /^Error: the source to send is larger than 510 MiB/);
  assert.ok(received > 0 && received <= 1_000_000, String(received));
  assert.equal(stream.bytes, received);
  assert.match(stream.failure?.message ?? "", /larger than 510 MiB/);
  await noGitChildren();
});

function gitChildren(): string[] {
  const listed = spawnSync("ps", ["-A", "-o", "ppid=,stat=,command="], { encoding: "utf8" }).stdout.split("\n");
  return listed.filter((line) => {
    const [parent, state] = line.trim().split(/\s+/);
    return Number(parent) === process.pid && !state?.startsWith("Z") && line.includes("pack-objects");
  });
}

async function noGitChildren(): Promise<void> {
  for (let i = 0; i < 100 && gitChildren().length; i += 1) await sleep(50);
  assert.deepEqual(gitChildren(), []);
}

test("closing a pack ends its git process when nobody reads the rest", async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, "noise.bin"), randomBytes(4_000_000));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  const snapshot = await capture(t, root);
  const objects = await objectsToSend(snapshot, []);
  const stream = new PackStream(snapshot, objects);
  const reading = stream[Symbol.asyncIterator]();
  assert.equal((await reading.next()).done, false);
  assert.equal(gitChildren().length, 1);
  stream.close();
  await noGitChildren();
});

test("closing a pack before its first read starts no git process, and closing a finished one is harmless", async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, "a.txt"), "a");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  const snapshot = await capture(t, root);
  const objects = await objectsToSend(snapshot, []);
  const unread = new PackStream(snapshot, objects);
  unread.close();
  for await (const _ of unread) assert.fail("a closed pack gave data");
  assert.deepEqual(gitChildren(), []);
  const finished = new PackStream(snapshot, objects);
  for await (const part of finished) assert.ok(part.length);
  finished.close();
  assert.equal(finished.failure, null);
});
