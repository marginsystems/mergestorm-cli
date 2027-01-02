import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoxApiError, type BoxApi, type BoxFile } from "./box-api.js";
import { fetchFiles, refusalReason, snapshotFiles, writeFetchedFile, type FetchOptions } from "./fetch-files.js";
import { fetchPattern } from "./file-pattern.js";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function setup(t: TestContext, files: Record<string, string | Error>, listed?: BoxFile[], committed: Record<string, string> = { "src.txt": "as sent" }) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-fetch-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "tree");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  for (const [name, content] of Object.entries(committed)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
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
  const fetch = async (patterns: string[], keepLocal: string[] = [], prefix = "", more: Partial<FetchOptions> = {}) =>
    fetchFiles({ api, boxId: "b", root, sent: await snapshotFiles(root, "HEAD^{tree}"), patterns: patterns.map((pattern) => fetchPattern(pattern, prefix)!), keepLocal: new Set(keepLocal), clock, ...more });
  const local = (name: string) => readFileSync(path.join(root, name), "utf8");
  return { base, root, git, asked, fetch, local };
}

test("matching files are written with their mode, and nothing else is left behind", async (t) => {
  const { root, fetch } = setup(t, { "dist/a.js": "a", "dist/deep/run.sh": "#!", "src.txt": "as sent" });
  writeFileSync(path.join(root, "src.txt"), "edited here while the command ran");
  mkdirSync(path.join(root, "dist"));
  writeFileSync(path.join(root, "dist/a.js"), "old");
  const result = await fetch(["**"]);
  assert.deepEqual(result, { written: 2, bytes: 3, replaced: [], hidden: [], failed: [], keptSecrets: [], emptyPatterns: [], stopped: false });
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
  const { root, asked, fetch } = setup(t, { ".env": "remote", "credentials.json": "remote", "service.KEY": "new", ".env.example": "template" });
  writeFileSync(path.join(root, ".gitignore"), ".env\ncredentials.json\n");
  for (const name of [".env", "credentials.json"]) writeFileSync(path.join(root, name), "local");
  const result = await fetch(["**"]);
  assert.deepEqual(result.keptSecrets.sort(), [".env", "credentials.json"]);
  assert.deepEqual(result.hidden, [".env.example"]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(asked, ["service.KEY"]);
  for (const name of [".env", "credentials.json"]) assert.equal(readFileSync(path.join(root, name), "utf8"), "local");
  assert.equal(readFileSync(path.join(root, "service.KEY"), "utf8"), "new");
  assert.equal(statSync(path.join(root, "service.KEY")).mode & 0o777, 0o600);
  assert.equal(existsSync(path.join(root, ".env.example")), false);
});

test("a broad pattern leaves hidden names and git hooks in the box and names them", async (t) => {
  const files = { ".mcp.json": "{}", ".github/new.yml": "on: push", "a/.vscode/tasks.json": "{}", "githooks/pre-commit": "#!", "GitHooks/post-checkout": "#!", "a.txt": "a" };
  const { root, git, asked, fetch } = setup(t, files);
  git("config", "core.hooksPath", "githooks");
  for (const pattern of ["**", ".", "./**"]) {
    const result = await fetch([pattern]);
    assert.deepEqual(result.hidden, [".github/new.yml", ".mcp.json", "GitHooks/post-checkout", "a/.vscode/tasks.json", "githooks/pre-commit"], pattern);
    assert.deepEqual([result.written, result.failed], [1, []], pattern);
  }
  assert.deepEqual(new Set(asked), new Set(["a.txt"]));
  assert.deepEqual(readdirSync(root).sort(), [".git", "a.txt", "src.txt"]);
});

test("the default hooks folder and one outside the worktree need no rule", async (t) => {
  const { base, git, fetch } = setup(t, { "hooks/a.js": "a" });
  assert.deepEqual((await fetch(["**"])).hidden, []);
  git("config", "core.hooksPath", path.join(base, "hooks"));
  assert.deepEqual((await fetch(["**"])).hidden, []);
});

test("a pattern that names hidden files brings them back, beside a broad one too", async (t) => {
  const files = { ".mcp.json": "{}", "dist/.vite/manifest.json": "{}", ".storybook/main.ts": "x", ".storybook/.cache/a": "y" };
  for (const patterns of [["**", ".mcp.json"], [".mcp.json", "**"]]) {
    const { root, fetch } = setup(t, files);
    const result = await fetch(patterns);
    assert.deepEqual(result.hidden, [".storybook/.cache/a", ".storybook/main.ts", "dist/.vite/manifest.json"]);
    assert.equal(existsSync(path.join(root, ".mcp.json")), true);
  }
  const named = setup(t, files);
  assert.deepEqual((await named.fetch(["**/.vite/*"])).hidden, []);
  assert.equal(named.local("dist/.vite/manifest.json"), "{}");
  const inside = setup(t, { ".storybook/main.ts": "x", ".storybook/.cache/a": "y" });
  const result = await inside.fetch(["**"], [], ".storybook");
  assert.deepEqual([result.written, result.hidden], [1, [".storybook/.cache/a"]]);
  assert.equal(inside.local(".storybook/main.ts"), "x");
});

test("a hidden file that was sent is named only when the command changed it, and never fails the fetch", async (t) => {
  const committed = { ".github/same.yml": "same", ".github/changed.yml": "before", ".github/mode.sh": "#!", ".github/short.yml": "short" };
  const files = { ".github/same.yml": "same", ".github/changed.yml": "after", ".github/mode.sh": "#!", ".github/short.yml": new BoxApiError("gone", { status: 404 }) };
  const { fetch, local } = setup(t, files, undefined, committed);
  const result = await fetch(["**"]);
  assert.deepEqual(result.hidden, [".github/changed.yml", ".github/mode.sh", ".github/short.yml"]);
  assert.deepEqual([result.written, result.failed], [0, []]);
  assert.equal(local(".github/changed.yml"), "before");
});

test("a sent file that changed here while the command ran keeps the local version", async (t) => {
  const { root, fetch, local } = setup(t, { "src.txt": "from the box", "new.txt": "n" });
  writeFileSync(path.join(root, "src.txt"), "edited here");
  const result = await fetch(["**"]);
  assert.deepEqual(result.failed, [{ path: "src.txt", reason: "it changed here while the command ran, so your version was kept" }]);
  assert.deepEqual([result.written, result.replaced, local("src.txt")], [1, [], "edited here"]);
  assert.deepEqual(readdirSync(root).sort(), [".git", "new.txt", "src.txt"]);
});

test("in a worktree that changed since the box got it, no sent file is replaced, and one missing here is written", async (t) => {
  const { root, fetch, local } = setup(t, { "src.txt": "from the box", "same.txt": "s", "gone.txt": "g2", "new.txt": "n" }, undefined, { "src.txt": "as sent", "same.txt": "s", "gone.txt": "g1" });
  rmSync(path.join(root, "gone.txt"));
  const result = await fetch(["**"], [], "", { worktreeChanged: true });
  assert.deepEqual(result.failed, [{ path: "src.txt", reason: "this worktree changed since the box got it, so your version was kept; move it away and fetch again" }]);
  assert.deepEqual([result.written, result.replaced, local("src.txt"), local("gone.txt"), local("new.txt")], [2, [], "as sent", "g2", "n"]);
});

test("a sent file that is unchanged here is replaced and named, one deleted here is written", async (t) => {
  const { root, fetch, local } = setup(t, { "src.txt": "from the box", "b.txt": "b2", "run.sh": "#!" }, undefined, { "src.txt": "as sent", "b.txt": "b1", "run.sh": "#!" });
  rmSync(path.join(root, "b.txt"));
  const result = await fetch(["*"]);
  assert.deepEqual([result.written, result.replaced, result.failed], [3, ["run.sh", "src.txt"], []]);
  assert.deepEqual([local("src.txt"), local("b.txt")], ["from the box", "b2"]);
  assert.equal(statSync(path.join(root, "run.sh")).mode & 0o777, 0o755);
});

test("the same new content here and in the box is neither written nor a failure", async (t) => {
  const { root, fetch } = setup(t, { "src.txt": "new", "run.sh": "#! new" }, undefined, { "src.txt": "old", "run.sh": "#! old" });
  writeFileSync(path.join(root, "src.txt"), "new");
  writeFileSync(path.join(root, "run.sh"), "#! new");
  const result = await fetch(["*"]);
  assert.deepEqual([result.written, result.replaced, result.failed], [1, ["run.sh"], []]);
  chmodSync(path.join(root, "run.sh"), 0o755);
  assert.equal((await fetch(["*"])).written, 0);
});

test("line endings that Git converts are no local change", async (t) => {
  const { root, git, fetch, local } = setup(t, { "a.txt": "one\ntwo\n", "b.txt": "box\n" }, undefined, { "a.txt": "one\n", "b.txt": "b\n" });
  git("config", "core.autocrlf", "true");
  writeFileSync(path.join(root, "a.txt"), "one\r\n");
  writeFileSync(path.join(root, "b.txt"), "edited\r\n");
  const result = await fetch(["*"]);
  assert.deepEqual([result.replaced, result.failed.map((failure) => failure.path)], [["a.txt"], ["b.txt"]]);
  assert.deepEqual([local("a.txt"), local("b.txt")], ["one\ntwo\n", "edited\r\n"]);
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
  const over = new BoxApiError("It is over.", { status: 410 });
  const gone = setup(t, { ...Object.fromEntries(names.map((name) => [name, over])), ".sent": over }, undefined, { ".sent": "s" });
  const result = await gone.fetch(["*"]);
  assert.equal(result.failed.length, 30);
  assert.deepEqual(result.hidden, [".sent"]);
  assert.ok(gone.asked.length < 30);
});

test("a file over the limit is named and never asked for, and the files next to it come back", async (t) => {
  const large = "x".repeat(11);
  const { asked, fetch, local } = setup(t, { "movie.mp4": large, "dist/a.js": "0123456789", "dist/movie.mp4": large, ".cache/movie.mp4": large, "z.txt": "z" });
  const result = await fetch(["**"], [], "", { maxBytes: 10 });
  const reason = "it is larger than 510 MiB, the most one file can have";
  assert.deepEqual(result.failed, [{ path: "movie.mp4", reason }, { path: "dist/movie.mp4", reason }]);
  assert.deepEqual([result.hidden, result.written], [[".cache/movie.mp4"], 2]);
  assert.deepEqual(asked.sort(), ["dist/a.js", "z.txt"]);
  assert.deepEqual([local("dist/a.js"), local("z.txt")], ["0123456789", "z"]);
});

test("a pattern without files is reported", async (t) => {
  const { fetch } = setup(t, {}, []);
  assert.deepEqual((await fetch(["nothing"])).emptyPatterns, ["nothing"]);
});
