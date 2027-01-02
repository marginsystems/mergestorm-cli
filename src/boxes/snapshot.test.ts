import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFetchedFile } from "./fetch-files.js";
import { findWorktree, takeSnapshot, type Snapshot } from "./snapshot.js";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function git(source: string | Snapshot, ...args: string[]): string {
  const cwd = typeof source === "string" ? source : source.root;
  const env = typeof source === "string" ? process.env : { ...process.env, GIT_OBJECT_DIRECTORY: source.objectDirectory };
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function capture(t: TestContext, root: string): Promise<Snapshot> {
  const snapshot = await takeSnapshot(root);
  t.after(() => snapshot.dispose());
  return snapshot;
}

function put(root: string, file: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

function emptyRepo(t: TestContext): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-snap-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q", "-b", "main");
  return root;
}

function repo(t: TestContext, files: Record<string, string>): string {
  const root = emptyRepo(t);
  for (const [file, content] of Object.entries(files)) put(root, file, content);
  git(root, "add", "-A", "-f");
  git(root, "commit", "-qm", "first", "--allow-empty");
  return root;
}

function tree(snapshot: Snapshot): Record<string, string> {
  const entries = git(snapshot, "ls-tree", "-r", "-z", snapshot.commit).split("\0").filter(Boolean);
  return Object.fromEntries(entries.map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.slice(0, 6)]));
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition(); tries += 1) {
    assert.ok(tries < 1000, "waited too long");
    await sleep(10);
  }
}

function repoThatHoldsGitAdd(t: TestContext, files: Record<string, string>) {
  const root = repo(t, files);
  const gate = mkdtempSync(path.join(tmpdir(), "mg-snap-gate-"));
  t.after(() => rmSync(gate, { recursive: true, force: true }));
  git(root, "config", "filter.gate.clean", `touch '${gate}/reached'; while [ -d '${gate}' ] && [ ! -e '${gate}/open' ]; do sleep 0.01; done; cat`);
  put(root, ".git/info/attributes", ".gate filter=gate\n");
  put(root, ".gate", "first");
  return { root, foldersListed: () => until(() => existsSync(path.join(gate, "reached"))), goOn: () => put(gate, "open", "") };
}

async function halfFetched(root: string, files: string[]): Promise<() => Promise<unknown>> {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let arrived = 0;
  async function* content() {
    yield Buffer.from("half");
    arrived += 1;
    await released;
    yield Buffer.from("half");
  }
  const written = Promise.all(files.map((file) => writeFetchedFile({ root, file: { path: file, size: 8, mode: 0o644 }, content: content() })));
  await until(() => arrived === files.length);
  return () => {
    release();
    return written;
  };
}

test("a snapshot holds the working tree and leaves the index and the files alone", async (t) => {
  const root = repo(t, { ".gitignore": "dist/\n", "keep.txt": "keep", "change.txt": "old", "gone.txt": "gone", "old-name.txt": "a long enough line to rename", "tool.sh": "#!/bin/sh\n" });
  put(root, "change.txt", "staged");
  git(root, "add", "change.txt");
  put(root, "change.txt", "newer");
  put(root, "new dir/untracked ü.txt", "new");
  put(root, "dist/out.js", "built");
  rmSync(path.join(root, "gone.txt"));
  renameSync(path.join(root, "old-name.txt"), path.join(root, "new-name.txt"));
  chmodSync(path.join(root, "tool.sh"), 0o755);
  symlinkSync("keep.txt", path.join(root, "link"));
  const index = readFileSync(path.join(root, ".git/index"));
  const status = git(root, "status", "--porcelain");

  const snapshot = await capture(t, root);

  assert.deepEqual(tree(snapshot), {
    ".gitignore": "100644",
    "change.txt": "100644",
    "keep.txt": "100644",
    link: "120000",
    "new dir/untracked ü.txt": "100644",
    "new-name.txt": "100644",
    "tool.sh": "100755",
  });
  assert.equal(git(snapshot, "show", `${snapshot.commit}:change.txt`), "newer");
  assert.equal(git(snapshot, "rev-parse", `${snapshot.commit}^`).trim(), snapshot.head);
  assert.deepEqual(readFileSync(path.join(root, ".git/index")), index);
  assert.equal(git(root, "status", "--porcelain"), status);
});

test("the same content gives the same commit, other content another one", async (t) => {
  const root = repo(t, { "a.txt": "a" });
  const first = await capture(t, root);
  assert.equal((await capture(t, root)).commit, first.commit);
  put(root, "a.txt", "b");
  assert.notEqual((await capture(t, root)).commit, first.commit);
});

test("concurrent snapshots leave no objects in the repository and can be disposed independently", async (t) => {
  const root = repo(t, { "tracked.txt": "original" });
  put(root, "clip.bin", "new footage");
  const blob = git(root, "hash-object", "clip.bin").trim();
  const [first, second] = await Promise.all([capture(t, root), capture(t, root)]);
  assert.notEqual(first.objectDirectory, second.objectDirectory);
  assert.equal(first.commit, second.commit);
  for (const id of [blob, first.tree, first.commit]) {
    assert.throws(() => git(root, "cat-file", "-e", id));
  }
  assert.equal(git(first, "show", `${first.commit}:clip.bin`), "new footage");
  await first.dispose();
  await first.dispose();
  assert.equal(existsSync(first.objectDirectory), false);
  assert.equal(git(second, "show", `${second.commit}:clip.bin`), "new footage");
  assert.equal(git(second, "show", `${second.commit}:tracked.txt`), "original");
  await second.dispose();
  assert.equal(existsSync(second.objectDirectory), false);
  assert.equal(git(root, "show", "HEAD:tracked.txt"), "original");
  assert.equal(readFileSync(path.join(root, "clip.bin"), "utf8"), "new footage");
});

test("a same-size edit in the second the index was written is not missed", async (t) => {
  const root = repo(t, { "a.txt": "one" });
  git(root, "config", "core.trustctime", "false");
  const second = Math.floor(Date.now() / 1000) - 5;
  utimesSync(path.join(root, "a.txt"), second, second);
  git(root, "update-index", "--refresh");
  utimesSync(path.join(root, ".git/index"), second, second);
  put(root, "a.txt", "two");
  utimesSync(path.join(root, "a.txt"), second, second);
  assert.equal(statSync(path.join(root, "a.txt")).size, 3);
  const snapshot = await capture(t, root);
  assert.equal(git(snapshot, "show", `${snapshot.commit}:a.txt`), "two");
});

test("a secret goes only as HEAD has it", async (t) => {
  const root = repo(t, { ".env": "HEAD=1", "api/.env.local": "HEAD=2", ".env.test": "HEAD=3", "same.pem": "same", ".env.example": "A=" });
  put(root, ".env", "LOCAL_SECRET=1");
  git(root, "add", ".env");
  rmSync(path.join(root, "api/.env.local"));
  put(root, "keys/id_rsa", "LOCAL_KEY");
  put(root, ".env.example", "A=\nB=");
  renameSync(path.join(root, ".env.test"), path.join(root, ".env.moved"));

  const snapshot = await capture(t, root);

  assert.deepEqual(snapshot.withheld, [
    { path: ".env", reason: "head_version" },
    { path: ".env.moved", reason: "left_out" },
    { path: "keys/id_rsa", reason: "left_out" },
  ]);
  assert.deepEqual(Object.keys(tree(snapshot)), [".env", ".env.example", "same.pem"]);
  assert.equal(git(snapshot, "show", `${snapshot.commit}:.env`), "HEAD=1");
  assert.equal(git(snapshot, "show", `${snapshot.commit}:.env.example`), "A=\nB=");
  const sent = git(snapshot, "rev-list", "--objects", `${snapshot.commit}^{tree}`);
  assert.doesNotMatch(sent, new RegExp(git(root, "hash-object", ".env").trim()));
  const untrackedSecret = git(root, "hash-object", "keys/id_rsa").trim();
  assert.deepEqual(snapshot.changedBlobs, [git(root, "hash-object", ".env.example").trim()]);
  assert.throws(() => git(root, "cat-file", "-e", untrackedSecret));
});

test("login files stay here or go as HEAD has them, and an npmrc goes along", async (t) => {
  const root = repo(t, { "prod.env": "HEAD=1", "credentials.json": "{}", "example.env": "A=" });
  put(root, "prod.env", "LOCAL_SECRET=1");
  put(root, "example.env", "A=\nB=");
  put(root, ".dev.vars", "LOCAL_SECRET=2");
  put(root, ".npmrc", "registry=https://registry.example.test/");
  put(root, "infra/terraform.tfstate", "{}");
  put(root, "home/.aws/credentials", "LOCAL_SECRET=3");

  const snapshot = await capture(t, root);

  assert.deepEqual(snapshot.withheld, [
    { path: ".dev.vars", reason: "left_out" },
    { path: "home/.aws/credentials", reason: "left_out" },
    { path: "infra/terraform.tfstate", reason: "left_out" },
    { path: "prod.env", reason: "head_version" },
  ]);
  assert.deepEqual(Object.keys(tree(snapshot)), [".npmrc", "credentials.json", "example.env", "prod.env"]);
  assert.equal(git(snapshot, "show", `${snapshot.commit}:prod.env`), "HEAD=1");
  assert.equal(git(snapshot, "show", `${snapshot.commit}:example.env`), "A=\nB=");
});

test("a secret swapped for a symlink keeps its HEAD version", async (t) => {
  const root = repo(t, { ".env": "HEAD=1" });
  rmSync(path.join(root, ".env"));
  symlinkSync("/etc/hosts", path.join(root, ".env"));
  const snapshot = await capture(t, root);
  assert.deepEqual(tree(snapshot), { ".env": "100644" });
  assert.deepEqual(snapshot.withheld, [{ path: ".env", reason: "head_version" }]);
});

test("a hook in the worktree does not run while a snapshot is taken", async (t) => {
  const root = repo(t, { "a.txt": "a", "githooks/post-index-change": "#!/bin/sh\necho ran > ran.txt\n" });
  chmodSync(path.join(root, "githooks/post-index-change"), 0o755);
  git(root, "config", "core.hooksPath", "githooks");
  put(root, "a.txt", "b");
  await capture(t, root);
  assert.equal(existsSync(path.join(root, "ran.txt")), false);
  git(root, "add", "-A");
  assert.equal(existsSync(path.join(root, "ran.txt")), true);
});

test("submodules and LFS files are named", async (t) => {
  const root = repo(t, { ".gitattributes": "*.bin filter=lfs\n", "big.bin": "version https://git-lfs.github.com/spec/v1\n", "a.txt": "a" });
  put(root, "nested/x.txt", "x");
  git(path.join(root, "nested"), "init", "-q");
  git(path.join(root, "nested"), "add", "-A");
  git(path.join(root, "nested"), "commit", "-qm", "nested");
  const snapshot = await capture(t, root);
  assert.deepEqual(snapshot.submodules, ["nested"]);
  assert.deepEqual(snapshot.lfsFiles, ["big.bin"]);
});

test("a linked worktree and a subfolder are found, and a missing index is rebuilt", async (t) => {
  const root = repo(t, { "app/src/a.txt": "a" });
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-snap-wt-")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const linked = path.join(parent, "linked");
  git(root, "worktree", "add", "-q", "-b", "other", linked);
  put(linked, "app/b.txt", "b");
  assert.deepEqual(await findWorktree(path.join(linked, "app/src")), { root: linked, prefix: "app/src" });
  assert.deepEqual(await findWorktree(linked), { root: linked, prefix: "" });
  assert.deepEqual(Object.keys(tree(await capture(t, linked))), ["app/b.txt", "app/src/a.txt"]);

  rmSync(path.join(root, ".git/index"));
  assert.deepEqual(Object.keys(tree(await capture(t, root))), ["app/src/a.txt"]);
});

test("failure while assembling a snapshot leaves no temporary index or objects", async (t) => {
  const root = repo(t, { "app.txt": "original" });
  const scratch = mkdtempSync(path.join(tmpdir(), "mg-snap-failure-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const old = process.env.TMPDIR;
  try {
    process.env.TMPDIR = scratch;
    writeFileSync(path.join(root, ".git/index"), "invalid index");
    await assert.rejects(takeSnapshot(root), /index/);
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
  }
});

test("files that come back meanwhile neither stop a snapshot nor become part of it", async (t) => {
  const { root, foldersListed, goOn } = repoThatHoldsGitAdd(t, { "src/a.txt": "a" });
  const finishFirst = await halfFetched(root, ["first.txt", "src/first.txt", "new/deep/first.txt"]);
  const finishLast = await halfFetched(root, ["last.txt", "src/last.txt"]);
  const taking = capture(t, root);
  await foldersListed();
  await finishFirst();
  const finishLate = await halfFetched(root, ["late.txt", "src/late.txt"]);
  goOn();
  const snapshot = await taking;
  await Promise.all([finishLast(), finishLate()]);
  assert.deepEqual(Object.keys(tree(snapshot)), [".gate", "src/a.txt"]);
});

test("a half fetched file stays here even where an ignore rule lets it in", async (t) => {
  const root = repo(t, { ".gitignore": "*\n!*/\n!.*\n!*.txt\n", "src/a.txt": "a" });
  const finish = await halfFetched(root, ["out.txt", "src/deep/out.txt"]);
  assert.deepEqual(Object.keys(tree(await capture(t, root))), [".gitignore", "src/a.txt"]);
  await finish();
  assert.deepEqual(Object.keys(tree(await capture(t, root))), [".gitignore", "out.txt", "src/a.txt", "src/deep/out.txt"]);
});

test("another file that vanishes meanwhile ends a snapshot with its name, also when none is left", async (t) => {
  const { root, foldersListed, goOn } = repoThatHoldsGitAdd(t, {});
  put(root, "notes.txt", "n");
  const refused = assert.rejects(takeSnapshot(root), /^Error: git add failed: fatal: unable to stat 'notes\.txt'/);
  await foldersListed();
  for (const file of [".gate", "notes.txt"]) rmSync(path.join(root, file));
  goOn();
  await refused;
});

test("a snapshot is the same where Git is told to read patterns as names", async (t) => {
  const root = repo(t, { ".gitattributes": "*.bin filter=lfs\n", "big.bin": "version https://git-lfs.github.com/spec/v1\n" });
  put(root, "new.txt", "n");
  process.env.GIT_LITERAL_PATHSPECS = "1";
  t.after(() => {
    delete process.env.GIT_LITERAL_PATHSPECS;
  });
  const snapshot = await capture(t, root);
  assert.deepEqual(Object.keys(tree(snapshot)), [".gitattributes", "big.bin", "new.txt"]);
  assert.deepEqual(snapshot.lfsFiles, ["big.bin"]);
});

test("a sparse checkout without a single file goes as the index has it, until Git refuses a new file there", async (t) => {
  const root = repo(t, { "docs/b.md": "b", "src/a.ts": "a" });
  git(root, "config", "core.sparseCheckout", "true");
  put(root, ".git/info/sparse-checkout", "/none/\n");
  git(root, "update-index", "--skip-worktree", "docs/b.md", "src/a.ts");
  for (const folder of ["docs", "src"]) rmSync(path.join(root, folder), { recursive: true });
  put(root, ".git/info/exclude", "dist/\n");
  put(root, "dist/out.js", "built");
  const finish = await halfFetched(root, ["dist/more.js", "out.txt"]);
  const snapshot = await capture(t, root);
  await finish();
  assert.deepEqual(Object.keys(tree(snapshot)), ["docs/b.md", "src/a.ts"]);
  assert.equal(snapshot.tree, git(root, "rev-parse", "HEAD^{tree}").trim());

  rmSync(path.join(root, "out.txt"));
  git(root, "config", "core.protectNTFS", "true");
  put(root, "git~1", "a name Git never takes");
  await assert.rejects(takeSnapshot(root), /^Error: git add failed: [^]*git~1/);
});

test("a repository without commits and a plain folder are refused in words", async (t) => {
  const root = emptyRepo(t);
  await assert.rejects(takeSnapshot(root), /no commits yet/);
  const plain = mkdtempSync(path.join(tmpdir(), "mg-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  await assert.rejects(findWorktree(plain), /not inside a git worktree/);
});
