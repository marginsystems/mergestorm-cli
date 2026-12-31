import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoxApiError, type BoxApi, type BoxFile } from "./box-api.js";
import { fetchFiles, refusalReason, snapshotFiles, writeFetchedFile } from "./fetch-files.js";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function setup(t: TestContext, files: Record<string, string | Error>, listed?: BoxFile[]) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-fetch-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "tree");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(path.join(root, "src.txt"), "as sent");
  git("add", "-A");
  git("commit", "-qm", "first");
  const asked: string[] = [];
  const api = {
    files: async () => listed ?? Object.entries(files).map(([name, content]) => ({ path: name, size: String(content).length, mode: name.endsWith(".sh") ? 0o100755 : 0o100644 })),
    file: async function* (_id: string, name: string) {
      asked.push(name);
      const content = files[name] ?? "x";
      if (content instanceof Error) throw content;
      yield Buffer.from(content);
    },
  } as unknown as BoxApi;
  let time = 0;
  const clock = { now: () => time, sleep: async (ms: number) => void (time += ms) };
  const fetch = async (patterns: string[], keepLocal: string[] = []) => fetchFiles({ api, boxId: "b", root, sent: await snapshotFiles(root, "HEAD^{tree}"), patterns, keepLocal: new Set(keepLocal), clock });
  return { base, root, asked, fetch };
}

test("matching files are written with their mode, and nothing else is left behind", async (t) => {
  const { root, fetch } = setup(t, { "dist/a.js": "a", "dist/deep/run.sh": "#!", "src.txt": "as sent" });
  writeFileSync(path.join(root, "src.txt"), "edited here while the command ran");
  mkdirSync(path.join(root, "dist"));
  writeFileSync(path.join(root, "dist/a.js"), "old");
  const result = await fetch(["**"]);
  assert.deepEqual(result, { written: 2, bytes: 3, failed: [], keptSecrets: [], emptyPatterns: [] });
  assert.equal(readFileSync(path.join(root, "dist/a.js"), "utf8"), "a");
  assert.equal(statSync(path.join(root, "dist/a.js")).mode & 0o777, 0o644);
  assert.equal(statSync(path.join(root, "dist/deep/run.sh")).mode & 0o777, 0o755);
  assert.equal(readFileSync(path.join(root, "src.txt"), "utf8"), "edited here while the command ran");
  assert.deepEqual(readdirSync(root).sort(), [".git", "dist", "src.txt"]);
  assert.deepEqual(readdirSync(path.join(root, "dist")).sort(), ["a.js", "deep"]);
});

test("paths that leave the worktree, touch .git or miss the pattern are refused unread", async (t) => {
  const listed = ["../evil", "a/../../evil", "/tmp/evil", ".git/hooks/pre-commit", "sub/.GIT/config", ".g\u200cit/config", "a//b", "./a", "", "a\0b"].map((name) => ({ path: name, size: 1, mode: 0o100644 }));
  const { base, asked, fetch } = setup(t, {}, listed);
  const result = await fetch(["**"]);
  assert.equal(result.failed.length, listed.length);
  assert.equal(result.written, 0);
  assert.deepEqual(asked, []);
  assert.deepEqual(readdirSync(base), ["tree"]);
  assert.equal(refusalReason("other/a.js", (file) => file.startsWith("dist/")), "it does not match the pattern");
  assert.equal(refusalReason("dist/.github/a.js", () => true), null);
});

test("names that Windows reads as another path are refused there and allowed elsewhere", () => {
  const every = () => true;
  for (const name of ["..\\out.txt", "dist\\..\\..\\out.txt", "C:\\out.txt", "C:out.txt", ".git\\config", "git~1/config", "dist/GIT~2/x", ".git./config", ".git /config", "a.txt:stream", "dist/a.", "dist/a ", "dist/nul", "CON.txt", "aux/x", "com1.log", "lpt¹", "CONIN$", "dist/conout$", "clock$"]) {
    assert.equal(refusalReason(name, every, "win32"), "Windows reads its name as another path", name);
    assert.equal(refusalReason(name, every, "linux"), null, name);
  }
  for (const name of ["dist/a.js", ".github/a b.yml", "a..b/c", "git~x/y", "v1.2/.env", "console.log", "com/nullable.ts"]) {
    for (const platform of ["win32", "linux"] as const) assert.equal(refusalReason(name, every, platform), null, name);
  }
});

test("a symlink is never written through or over, and only regular files are taken", async (t) => {
  const { base, root, fetch } = setup(t, { "out/a.txt": "a", "link.txt": "b", "src.txt/x": "c", "folder": "d" });
  mkdirSync(path.join(base, "outside"));
  writeFileSync(path.join(base, "outside/target.txt"), "mine");
  symlinkSync(path.join(base, "outside"), path.join(root, "out"));
  symlinkSync(path.join(base, "outside/target.txt"), path.join(root, "link.txt"));
  mkdirSync(path.join(root, "folder"));
  const result = await fetch(["**"]);
  assert.deepEqual(result.failed.map((failure) => failure.path).sort(), ["folder", "link.txt", "out/a.txt", "src.txt/x"]);
  assert.deepEqual(readdirSync(path.join(base, "outside")), ["target.txt"]);
  assert.equal(readFileSync(path.join(base, "outside/target.txt"), "utf8"), "mine");
  assert.equal(lstatSync(path.join(root, "link.txt")).isSymbolicLink(), true);

  const special = setup(t, {}, [{ path: "s", size: 1, mode: 0o120777 }]);
  assert.match((await special.fetch(["*"])).failed[0]!.reason, /not a regular file/);
  assert.equal(existsSync(path.join(special.root, "s")), false);
});

test("a withheld secret keeps its local content", async (t) => {
  const { root, asked, fetch } = setup(t, { ".env": "from the box" });
  writeFileSync(path.join(root, ".env"), "LOCAL");
  const result = await fetch(["**"], [".env"]);
  assert.deepEqual([result.keptSecrets, result.failed, asked], [[".env"], [], []]);
  assert.equal(readFileSync(path.join(root, ".env"), "utf8"), "LOCAL");
});

test("a broad fetch keeps ignored secrets and creates private files with owner-only access", async (t) => {
  const { root, asked, fetch } = setup(t, { ".env": "remote", "service.KEY": "new", ".env.example": "template" });
  writeFileSync(path.join(root, ".gitignore"), ".env\n");
  writeFileSync(path.join(root, ".env"), "local");
  const result = await fetch(["**"]);
  assert.deepEqual(result.keptSecrets, [".env"]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(asked.sort(), [".env.example", "service.KEY"]);
  assert.equal(readFileSync(path.join(root, ".env"), "utf8"), "local");
  assert.equal(readFileSync(path.join(root, "service.KEY"), "utf8"), "new");
  assert.equal(statSync(path.join(root, "service.KEY")).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(root, ".env.example")).mode & 0o777, 0o644);
});

test("a secret created locally during a download wins", async (t) => {
  const { root } = setup(t, {});
  const key = path.join(root, "id_ed25519");
  async function* download() {
    yield Buffer.from("remote");
    writeFileSync(key, "local");
  }
  const outcome = await writeFetchedFile({ root, file: { path: "id_ed25519", size: 6, mode: 0o755 }, content: download() });
  assert.equal(outcome, "kept");
  assert.equal(readFileSync(key, "utf8"), "local");
  assert.equal(readdirSync(root).some((name) => name.startsWith(".mergestorm-fetch-")), false);
});

test("a short file is asked for once more, and a lost box ends the downloads", async (t) => {
  const short = setup(t, { a: "abc" }, [{ path: "a", size: 9, mode: 0o100644 }]);
  assert.deepEqual((await short.fetch(["a"])).failed, [{ path: "a", reason: "3 of 9 bytes arrived" }]);
  assert.deepEqual(short.asked, ["a", "a"]);
  assert.equal(existsSync(path.join(short.root, "a")), false);

  const names = Array.from({ length: 30 }, (_, i) => `f${i}`);
  const gone = setup(t, Object.fromEntries(names.map((name) => [name, new BoxApiError("It is over.", { status: 410 })])));
  const result = await gone.fetch(["*"]);
  assert.equal(result.failed.length, 30);
  assert.ok(gone.asked.length < 30);
});

test("a pattern without files is reported", async (t) => {
  const { fetch } = setup(t, {}, []);
  assert.deepEqual((await fetch(["nothing"])).emptyPatterns, ["nothing"]);
});
