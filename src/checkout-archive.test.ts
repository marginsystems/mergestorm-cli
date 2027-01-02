import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { LEFT_OUT_FILE_BYTES, buildCheckoutArchive, commitDiff, isLeftOutOfCheckout } from "./checkout-archive.js";
import { CommandError } from "./errors.js";

async function repository(t: TestContext, files: Record<string, string | Buffer>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mg-checkout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: root })
      .toString().trim();
  git("init", "-q", "-b", "main");
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(root, name), content);
  git("add", "-A");
  git("commit", "-qm", "first");
  return { root, git, commit: git("rev-parse", "HEAD") };
}

const refusedAs = (message: RegExp) => (error: unknown) =>
  error instanceof CommandError && error.code === "payload_too_large" && message.test(error.message) &&
  /Nothing was uploaded/.test(error.message);

test("the archive starts with the diff, then holds the files of the commit under head/", async (t) => {
  const { root, commit } = await repository(t, { "a.txt": "one\n", "empty.txt": "" });
  const { archive, files } = await buildCheckoutArchive({ root, commit, diff: Buffer.from("the diff") });
  const tar = gunzipSync(archive);
  assert.equal(files, 2);
  assert.equal(tar.length % 512, 0);
  assert.match(tar.subarray(0, 12).toString("latin1"), /^change\.diff\0/);
  assert.equal(tar.subarray(512, 520).toString(), "the diff");
  assert.ok(tar.includes("head/a.txt\0"));
  assert.ok(tar.includes("head/empty.txt\0"));
  assert.ok(tar.subarray(-1024).every((byte) => byte === 0));
});

test("building stops at each limit and says which one", async (t) => {
  const { root, commit } = await repository(t, { "a.txt": randomBytes(60_000).toString("hex"), "b.txt": "b" });
  const build = (limits: Parameters<typeof buildCheckoutArchive>[0]["limits"]) =>
    buildCheckoutArchive({ root, commit, diff: Buffer.from("d"), limits });
  await assert.rejects(build({ compressedBytes: 20_000 }), refusedAs(/over 20,000 bytes compressed/));
  await assert.rejects(build({ unpackedBytes: 50_000 }), refusedAs(/over 50,000 bytes unpacked/));
  await assert.rejects(build({ entries: 2 }), refusedAs(/more than 2 files/));
  await build({ entries: 3 });
  const whole = gunzipSync((await build({})).archive).length;
  await build({ unpackedBytes: whole });
  await assert.rejects(build({ unpackedBytes: whole - 1 }), refusedAs(/bytes unpacked/));
});

test("a file over the size the server keeps is packed as a path without its content", async (t) => {
  const { root, commit } = await repository(t, {
    "a-big.json": randomBytes((LEFT_OUT_FILE_BYTES + 2) / 2).toString("hex"),
    "b-largest-kept.txt": "k".repeat(LEFT_OUT_FILE_BYTES),
    "c-after.txt": "after\n",
  });
  const limits = { compressedBytes: 100_000 };
  const tar = gunzipSync((await buildCheckoutArchive({ root, commit, diff: Buffer.from("d"), limits })).archive);
  const header = (name: string) => tar.subarray(tar.indexOf(`head/${name}\0`)).subarray(0, 512);
  const sizeAndType = (name: string) => [parseInt(header(name).toString("latin1", 124, 135), 8), header(name).toString("latin1", 156, 157)];
  assert.deepEqual(sizeAndType("a-big.json"), [0, "2"]);
  assert.deepEqual(sizeAndType("b-largest-kept.txt"), [LEFT_OUT_FILE_BYTES, "0"]);
  assert.ok(tar.includes("after\n"));
  assert.ok(tar.length < LEFT_OUT_FILE_BYTES + 10_000);
});

test(".nc source is packed whole and .nc data as a path without its content", async (t) => {
  const { root, commit } = await repository(t, {
    "a-data.nc": Buffer.concat([Buffer.from("CDF\x01"), Buffer.alloc(4_000)]),
    "b-source.nc": "module kernel.fs\n",
    "c-empty.nc": "",
    "d-after.txt": "after\n",
  });
  const tar = gunzipSync((await buildCheckoutArchive({ root, commit, diff: Buffer.from("d") })).archive);
  const header = (name: string) => tar.subarray(tar.indexOf(`head/${name}\0`)).subarray(0, 512);
  const sizeAndType = (name: string) => [parseInt(header(name).toString("latin1", 124, 135), 8), header(name).toString("latin1", 156, 157)];
  assert.deepEqual(["a-data.nc", "b-source.nc", "c-empty.nc", "d-after.txt"].map(sizeAndType), [[0, "2"], [17, "0"], [0, "0"], [6, "0"]]);
  assert.ok(tar.includes("module kernel.fs\n"));
  assert.ok(tar.includes("after\n"));
  assert.ok(!tar.includes("CDF\x01"));
});

test("a diff over its limit is refused, and one over a megabyte is read whole", async (t) => {
  const { root, git } = await repository(t, { "a.txt": "one\n" });
  git("checkout", "-q", "-b", "feature");
  await writeFile(path.join(root, "a.txt"), `${"x".repeat(99)}\n`.repeat(20_000));
  git("commit", "-qam", "big");
  const head = git("rev-parse", "HEAD");
  assert.ok(commitDiff(root, "main", head).length > 2_000_000);
  assert.throws(() => commitDiff(root, "main", head, 1_000), refusedAs(/diff is over 1,000 bytes/));
});

test("git settings do not change the uploaded diff", async (t) => {
  const { root, git } = await repository(t, { "a.txt": "one\n\ntwo\n", "café.txt": "one\n", "gone.txt": "one\n" });
  const pinLibrary = (commit: string) => git("update-index", "--add", "--cacheinfo", `160000,${commit},library`);
  pinLibrary("1".repeat(40));
  git("commit", "-qm", "library");
  git("checkout", "-q", "-b", "feature");
  await writeFile(path.join(root, "a.txt"), "one\n\nthree\n");
  await writeFile(path.join(root, "café.txt"), "two\n");
  git("add", "a.txt", "café.txt");
  git("rm", "-q", "gone.txt");
  pinLibrary("2".repeat(40));
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  const plain = commitDiff(root, "main", head).toString();
  for (const [key, value] of [
    ["color.ui", "always"], ["color.diff", "always"], ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"],
    ["diff.srcPrefix", "x/"], ["diff.dstPrefix", "y/"], ["diff.submodule", "log"],
    ["diff.suppressBlankEmpty", "true"], ["core.quotePath", "true"],
  ] as const) {
    await t.test(`${key}=${value}`, (setting) => {
      git("config", key, value);
      setting.after(() => git("config", "--unset", key));
      assert.equal(commitDiff(root, "main", head).toString(), plain);
    });
  }
  for (const line of ["+++ b/a.txt", "+++ b/café.txt", "--- a/gone.txt", "+++ b/library"]) assert.ok(plain.split("\n").includes(line), line);
});

test("a base that looks like a git option is never read as one", async (t) => {
  const { root, commit } = await repository(t, { "a.txt": "one\n" });
  const target = path.join(root, "written");
  assert.throws(() => commitDiff(root, `--output=${target}`, commit));
  assert.equal(execFileSync("ls", [root]).toString(), "a.txt\n");
});

test("an aborted build rejects with the abort", async (t) => {
  const { root, commit } = await repository(t, { "a.txt": "one\n" });
  await assert.rejects(
    buildCheckoutArchive({ root, commit, diff: Buffer.from("d"), signal: AbortSignal.abort() }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
});

test("a missing object fails with the object's name", async (t) => {
  const { root, git, commit } = await repository(t, { "a.txt": "one\n" });
  const sha = git("rev-parse", "HEAD:a.txt");
  await rm(path.join(root, ".git", "objects", sha.slice(0, 2), sha.slice(2)), { force: true });
  await assert.rejects(buildCheckoutArchive({ root, commit, diff: Buffer.from("d") }), new RegExp(sha));
});

test("isLeftOutOfCheckout matches extensions in any case and folders at any depth", () => {
  for (const name of ["logo.PNG", "a/node_modules/b.js", "dist/index.js", "x/vendor/y/z.go"]) assert.equal(isLeftOutOfCheckout(name), true, name);
  for (const name of ["distribution/index.js", "png", "src/out.ts", ".gitignore", "a.b/Makefile"]) assert.equal(isLeftOutOfCheckout(name), false, name);
});
