import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BrowserCleanupError, createBrowserClient } from "./browser.js";
import { encodeFrame, STATUS_FRAME } from "./frames.js";

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "browser-client-"));
  const old = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  const cwd = join(home, "repo", "game");
  await mkdir(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
  git("init", "-q", "..");
  await writeFile(join(cwd, "index.html"), "hello");
  git("add", ".");
  git("commit", "-qm", "first");
  const requests: { box: string; route: string; input: Record<string, unknown> }[] = [];
  const state = { renderer: "Mesa", deny: false, code: 0, failStop: false };
  let next = 0;
  const server = createServer(async (req, res) => {
    const [, box = "", route = ""] = /^\/api\/v1\/boxes(?:\/([^/]+)\/(?:http\/)?([^?]*))?/.exec(req.url!)!;
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const input = body.length && route !== "sync" ? JSON.parse(Buffer.concat(body).toString()) : {};
    requests.push({ box, route, input });
    const send = (value: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (!box && state.deny) return send({ error: "gpu_daily_limit", message: "GPU allowance exhausted" }, 403);
    if (!box) return send({ box: { ...input, state: "running", id: String(++next) } });
    if (route === "stop" && state.failStop) return send({ error: "stop_failed" }, 403);
    if (route === "state") return send({ snapshots: [], runs: [] });
    if (route === "runs") return send({ run: { id: input.operation_id, state: "running" } });
    if (route.startsWith("runs/")) return res.end(encodeFrame(STATUS_FRAME, Buffer.from(JSON.stringify({ state: "exited", exit_code: state.code, next: 0 }))));
    if (route.startsWith("browser/")) return send({ frame: { image: "YWJj", mimeType: "image/jpeg", renderer: state.renderer } });
    return send({ box: { id: box, state: "ended" } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiBase = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const client = createBrowserClient({ apiKey: "test", apiBase, ignoreEnv: true });
  return { cwd, client, requests, state };
}

test("two opens at one checkout have independent keys and snapshots, with no sync on input", async t => {
  const { cwd, client, requests } = await fixture(t);
  const open = () => client.open({ cwd, folder: "dist", command: "build", setup: false }, new AbortController().signal, () => {});
  const a = await open();
  await writeFile(join(cwd, "index.html"), "changed");
  const b = await open();
  await a.capture([{ type: "press", key: "w" }], "input-0001");
  await b.close();
  const route = (name: string) => requests.filter(r => r.route === name);
  assert.notEqual(a.snapshot, b.snapshot);
  assert.notEqual(route("")[0].input.workspace_key, route("")[1].input.workspace_key);
  assert.equal(route("sync").length, 2);
  const [first, second] = route("browser/open");
  assert.equal(first.input.folder, "game/dist");
  assert.notEqual(first.input.session, second.input.session);
  assert.equal(route("browser/capture")[0].input.session, first.input.session);
  assert.equal(route("browser/capture")[0].input.operation_id, "input-0001");
  assert.deepEqual(route("stop").map(r => r.box), [b.boxId]);
  assert.equal(route("runs")[0].input.cwd, "game");
  assert.equal(route("runs")[0].input.setup, false);
  assert.match(String(route("runs")[1].input.command), /playwright.*chromium/);
  await a.close();
});

test("GPU eligibility and renderer failures never fall back to another machine", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  const open = () => client.open({ cwd, url: "https://example.org", size: "nvidia" }, new AbortController().signal, () => {});
  state.deny = true;
  await assert.rejects(open(), { code: "gpu_daily_limit" });
  assert.equal(requests.length, 1);
  state.deny = false;
  await assert.rejects(open(), /NVIDIA/);
  assert.equal(requests.at(-1)?.route, "stop");
  state.renderer = "ANGLE (NVIDIA)";
  const connection = await open();
  await connection.close();
  assert.ok(requests.filter(r => !r.box).every(r => r.input.machine === "nvidia"));
  assert.equal(requests.filter(r => r.route === "runs").length, 0);
});

test("a failed build releases its dedicated box before browser startup", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  state.code = 12;
  await assert.rejects(client.open({ cwd, folder: "dist", command: "build" }, new AbortController().signal, () => {}), /exited with 12/);
  assert.equal(requests.at(-1)?.route, "stop");
  assert.ok(!requests.some(r => r.route === "browser/open"));
});

test("a failed release after a failed build can retry the same box", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  state.code = 12;
  state.failStop = true;
  const failed = await client.open({ cwd, folder: "dist", command: "build" }, new AbortController().signal, () => {}).catch((error: unknown) => error);
  assert.ok(failed instanceof BrowserCleanupError);
  assert.equal(failed.boxId, "1");
  state.failStop = false;
  await failed.retry();
  assert.deepEqual(requests.filter(r => r.route === "stop").map(r => r.box), ["1", "1"]);
});
