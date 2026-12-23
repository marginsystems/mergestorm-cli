import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { PackStream, estimatedPackBytes, objectsToSend, snapshotsKnownHere } from "./pack.js";
import { takeSnapshot } from "./snapshot.js";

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

async function packed(root: string, objects: Buffer): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const stream = new PackStream(root, objects);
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
  const first = await takeSnapshot(root);
  writeFileSync(path.join(root, "big.txt"), lines(7));
  const second = await takeSnapshot(root);

  const full = await objectsToSend({ root, commit: first.commit, head: first.head }, []);
  const delta = await objectsToSend({ root, commit: second.commit, head: second.head }, [first.commit]);
  const ids = delta.toString().trim().split("\n").map((line) => line.split(" ")[0]).sort();
  const blob = git(root, ["hash-object", "big.txt"]).trim();
  assert.deepEqual(ids, [second.commit, second.head, second.tree, blob].sort());
  assert.ok((await estimatedPackBytes(root, full)) > 0);

  const box = repo(t);
  git(box, ["index-pack", "--stdin"], await packed(root, full));
  git(box, ["index-pack", "--stdin"], await packed(root, delta));
  assert.equal(git(box, ["show", `${second.commit}:big.txt`]), lines(7));
  assert.equal(git(box, ["show", `${second.head}:big.txt`]), lines());
});

test("only snapshots that exist here are used, and odd ids never reach git", async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, "a.txt"), "a");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  const { commit, tree } = await takeSnapshot(root);
  const known = await snapshotsKnownHere(root, [{ commit: "0".repeat(39) + "1", tree }, { commit, tree }, { commit: "--all", tree }, { commit: `${commit}\nHEAD`, tree }]);
  assert.deepEqual(known, [commit]);
});

test("a pack git cannot make fails instead of ending early", async (t) => {
  const root = repo(t);
  const stream = new PackStream(root, Buffer.from(`${"1".repeat(40)}\n`));
  await assert.rejects(async () => {
    for await (const _part of stream);
  }, /git pack-objects failed/);
  assert.match(stream.failure?.message ?? "", /git pack-objects failed/);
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
  const snapshot = await takeSnapshot(root);
  const objects = await objectsToSend({ root, commit: snapshot.commit, head: snapshot.head }, []);
  const stream = new PackStream(root, objects);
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
  const snapshot = await takeSnapshot(root);
  const objects = await objectsToSend({ root, commit: snapshot.commit, head: snapshot.head }, []);
  const unread = new PackStream(root, objects);
  unread.close();
  for await (const _ of unread) assert.fail("a closed pack gave data");
  assert.deepEqual(gitChildren(), []);
  const finished = new PackStream(root, objects);
  for await (const part of finished) assert.ok(part.length);
  finished.close();
  assert.equal(finished.failure, null);
});
