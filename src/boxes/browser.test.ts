import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { BrowserCleanupError, createBrowserClient } from "./browser.js";
import { encodeFrame, STATUS_FRAME } from "./frames.js";

async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!done()) {
    assert.ok(Date.now() < end, `nothing came of ${done}`);
    await pause(5);
  }
}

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
  const requests: { box: string; route: string; input: Record<string, unknown>; held: boolean }[] = [];
  const held = new Set<string>();
  const turns: { action: string; ticket: string; after?: string }[] = [];
  const state = {
    renderer: "Mesa", deny: false, code: 0, failStop: false, failClose: false, failImport: false,
    preflight: { status: 200, body: { eligible: true } as unknown },
    archive: gzipSync("static build output"),
  };
  let next = 0;
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url!, "http://localhost");
    if (searchParams.has("in_use")) {
      const id = pathname.split("/").at(-1)!;
      held.add(id);
      return void res.on("close", () => held.delete(id));
    }
    const [, box = "", path = ""] = /^\/api\/v1\/boxes(?:\/([^/]+)\/(?:http\/)?([^?]*))?/.exec(req.url!)!;
    const route = !box && req.method === "GET" ? "list" : path;
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const input = route === "browser/shared/import" ? { upload: Buffer.concat(body) }
      : route === "browser/export" ? { folder: new URL(req.url!, "http://localhost").searchParams.get("folder") }
      : body.length && route !== "sync" ? JSON.parse(Buffer.concat(body).toString()) : {};
    const send = (value: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/api/v1/boxes/nvidia-eligibility") {
      requests.push({ box, route: `${req.method} eligibility`, input, held: false });
      return send(state.preflight.body, state.preflight.status);
    }
    if (req.url === "/api/v1/boxes/browser-queue") {
      turns.push({ action: input.action, ticket: input.ticket, after: requests.at(-1)?.route });
      if (input.action === "leave") return send({ left: true });
      return send({
        revision: "test",
        queue: {
          position: 1, waiting: 1, connected_hosts: 1, starting_hosts: 0, available: 1, capacity: 3,
          max_capacity: 6, reason: "available",
        },
      });
    }
    if (route === "sync") await until(() => held.has(box));
    requests.push({ box, route, input, held: held.has(box) });
    if (route === "list") return send({ boxes: [] });
    if (!box && state.deny && input.machine === "nvidia") return send({ error: "gpu_daily_limit", message: "GPU allowance exhausted" }, 403);
    if (!box) return send({ box: { ...input, state: "running", id: String(++next) } });
    if (route === "stop" && state.failStop) return send({ error: "stop_failed" }, 403);
    if (route === "state") return send({ snapshots: [], runs: [] });
    if (route === "runs") return send({ run: { id: input.operation_id, state: "running" } });
    if (route.startsWith("runs/")) return res.end(encodeFrame(STATUS_FRAME, Buffer.from(JSON.stringify({ state: "exited", exit_code: state.code, next: 0 }))));
    if (route === "browser/export" && req.method === "GET") return res.end(state.archive);
    if (route === "browser/shared/reserve" && req.method === "POST") return send({ reserved: true });
    if (route === "browser/shared/import" && req.method === "POST") {
      if (state.failImport) return send({ error: "invalid_archive" }, 422);
      return send({ imported: true });
    }
    if (route === "browser/shared/close" && req.method === "POST") {
      if (state.failClose) return send({ error: "close_failed" }, 403);
      return send({ closed: true });
    }
    if (route.endsWith("/open") || route.endsWith("/capture")) return send({ frame: { image: "YWJj", mimeType: "image/jpeg", renderer: state.renderer } });
    return send({ box: { id: box, state: "ended" } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiBase = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const client = createBrowserClient({ apiKey: "test", apiBase, ignoreEnv: true });
  return { cwd, client, requests, state, turns, held };
}

test("a machine counts as in use from the upload until its browser is open or has failed", { timeout: 20_000 }, async t => {
  const { cwd, client, requests, state, held } = await fixture(t);
  const open = () => client.open({ cwd, folder: "dist", command: "build" }, new AbortController().signal, () => {});
  const { boxId } = await open();
  const used = requests.filter(r => r.box === boxId).slice(requests.findIndex(r => r.route === "sync"));
  assert.ok(used.some(r => r.route === "browser/open"));
  assert.ok(used.every(r => r.held));
  await until(() => held.size === 0);
  state.code = 12;
  await assert.rejects(open(), /exited with 12/);
  await until(() => held.size === 0);
});

test("two opens at one checkout have independent keys and snapshots, with no sync on input", async t => {
  const { cwd, client, requests, turns } = await fixture(t);
  const page = { path: "/game.html?level=2", cross_origin_isolated: true };
  const open = () => client.open({ cwd, folder: "dist", ...page, command: "build", setup: false }, new AbortController().signal, () => {});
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
  assert.deepEqual([first.input.path, first.input.cross_origin_isolated], [page.path, true]);
  assert.notEqual(first.input.session, second.input.session);
  assert.equal(route("browser/capture")[0].input.session, first.input.session);
  assert.equal(route("browser/capture")[0].input.operation_id, "input-0001");
  assert.deepEqual(route("stop").map(r => r.box), [b.boxId]);
  assert.equal(route("runs")[0].input.cwd, "game");
  assert.equal(route("runs")[0].input.setup, false);
  assert.match(String(route("runs")[1].input.command), /playwright.*chromium/);
  await a.close();
  assert.deepEqual(turns, []);
});

test("GPU eligibility and renderer failures never fall back to another machine", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  const open = () => client.open({ cwd, url: "https://example.org", size: "nvidia" }, new AbortController().signal, () => {});
  state.deny = true;
  await assert.rejects(open(), { code: "gpu_daily_limit" });
  assert.deepEqual(requests.map(r => r.route), ["list", ""]);
  state.deny = false;
  await assert.rejects(open(), /NVIDIA/);
  assert.equal(requests.at(-1)?.route, "browser/shared/close");
  assert.deepEqual(requests.at(-1)?.input, requests.find(r => r.route === "browser/shared/reserve")?.input);
  assert.ok(requests.filter(r => r.route === "").every(r => r.input.machine === "nvidia"));
  assert.ok(!requests.some(r => r.route === "stop"));
});

test("a GPU URL sends no worktree or commands and uses one reservation for every browser request", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  state.renderer = "ANGLE (NVIDIA)";
  const url = "https://game.example/";
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  await writeFile(join(cwd, "unsent.txt"), "local only");
  const messages: string[] = [];
  const connection = await client.open({ cwd, url, size: "nvidia" }, new AbortController().signal, message => messages.push(message));
  assert.equal(connection.snapshot, head);
  assert.ok(!messages.includes("Taking a worktree snapshot"));
  assert.equal(connection.shared, true);
  await connection.capture([{ type: "press", key: "w" }], "input-0001");
  await connection.close();
  assert.deepEqual(requests.map(r => r.route), [
    "list", "", "browser/shared/reserve", "browser/shared/open", "browser/shared/capture", "browser/shared/close",
  ]);
  assert.equal(requests[1].input.machine, "nvidia");
  const { session } = requests[2].input;
  assert.match(String(session), /^[0-9a-f]{64}$/);
  assert.equal(requests[3].input.url, url);
  assert.equal(requests[4].input.operation_id, "input-0001");
  for (const request of requests.slice(2)) {
    assert.equal(request.input.session, session);
    assert.equal(request.box, connection.boxId);
  }
});

test("a GPU folder needs a positive eligibility response before any Linux request or queue entry", async t => {
  const { cwd, client, state, requests, turns } = await fixture(t);
  for (const [status, body, error] of [
    [403, { error: "nvidia_not_available" }, /nvidia_not_available/],
    [403, { error: "gpu_daily_limit" }, /gpu_daily_limit/],
    [503, { error: "gpu_usage_unavailable" }, /gpu_usage_unavailable/],
    [404, { error: "not_found" }, /not_found/],
    [200, { eligible: "true" }, /Could not verify NVIDIA access/],
    [200, { eligible: false }, /Could not verify NVIDIA access/],
    [200, null, /Could not verify NVIDIA access/],
  ] as const) {
    state.preflight = { status, body };
    const input = { cwd, folder: "dist", command: "npm run build", size: "nvidia" as const };
    await assert.rejects(client.open(input, new AbortController().signal, () => {}), error);
    assert.deepEqual(requests.splice(0).map(r => r.route), ["GET eligibility"]);
    assert.deepEqual(turns, []);
  }
});

test("a GPU folder builds on Linux and transfers the static archive after releasing the builder", async t => {
  const { cwd, client, requests, state, turns } = await fixture(t);
  state.renderer = "ANGLE (NVIDIA)";
  const connection = await client.open({
    cwd, folder: "dist/build #1", size: "nvidia", command: "npm run build", setup: false,
  }, new AbortController().signal, () => {});
  await connection.close();
  assert.equal(requests[0].route, "GET eligibility");
  assert.deepEqual(requests.filter(r => r.route === "").map(r => r.input.machine), ["linux", "nvidia"]);
  const [builder] = requests.filter(r => r.route === "sync");
  assert.notEqual(builder.box, connection.boxId);
  const preparation = requests.filter(r => r.route === "runs");
  assert.deepEqual(preparation.map(r => [r.box, r.input.cwd, r.input.command, r.input.setup]), [
    [builder.box, "game", "npm run build", false],
  ]);
  const exported = requests.findIndex(r => r.route === "browser/export");
  assert.ok(exported > 0);
  assert.equal(requests[exported].input.folder, "game/dist/build #1");
  assert.equal(requests[exported].box, builder.box);
  assert.deepEqual(requests.slice(exported + 1).map(r => r.route), [
    "stop", "list", "", "browser/shared/reserve", "browser/shared/import", "browser/shared/open", "browser/shared/close",
  ]);
  assert.deepEqual(requests.filter(r => r.route === "stop").map(r => r.box), [builder.box]);
  const [reserve, upload, opened, closed] = requests.filter(r => r.box === connection.boxId);
  const session = String(reserve.input.session);
  assert.match(session, /^[0-9a-f]{64}$/);
  assert.match(turns[0].ticket, /^[0-9a-f]{64}$/);
  assert.notEqual(turns[0].ticket, session);
  assert.deepEqual(turns, [
    { action: "join", ticket: turns[0].ticket, after: "stop" },
    { action: "leave", ticket: turns[0].ticket, after: "browser/shared/reserve" },
  ]);
  assert.deepEqual(upload.input.upload, Buffer.concat([Buffer.from(session), state.archive]));
  assert.equal(opened.input.session, session);
  assert.equal(opened.input.folder, ".");
  assert.deepEqual(closed.input, { session });
});

for (const preparation of [{ command: "build" }, { setup: "install" }]) {
  test(`GPU URL with ${Object.keys(preparation)[0]} fails before requesting any machine`, async t => {
    const { cwd, client, requests } = await fixture(t);
    const options = { cwd, url: "https://game.example/", size: "nvidia" as const, ...preparation };
    await assert.rejects(client.open(options, new AbortController().signal, () => {}), /require a static folder/);
    assert.deepEqual(requests, []);
  });
}

test("a page or isolation that does not belong to a folder fails before requesting any machine", async t => {
  const { cwd, client, requests } = await fixture(t);
  const url = "https://game.example/";
  for (const target of [
    { url, path: "/" }, { url, cross_origin_isolated: true }, { folder: "dist", path: "game.html" }, { folder: "dist", path: "" },
    { folder: "dist", path: "//host/x" }, { folder: "dist", path: "/\\host" }, { folder: "dist", path: "/" + "x".repeat(2048) },
  ]) {
    await assert.rejects(client.open({ cwd, ...target }, new AbortController().signal, () => {}), /need a folder, and path starts with one \//);
  }
  assert.deepEqual(requests, []);
});

test("an empty export releases Linux without requesting a GPU host", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  state.archive = Buffer.alloc(0);
  await assert.rejects(client.open({ cwd, folder: "dist", size: "nvidia" }, new AbortController().signal, () => {}), /empty/);
  assert.deepEqual(requests.filter(r => r.route === "").map(r => r.input.machine), ["linux"]);
  assert.equal(requests.at(-1)?.route, "stop");
});

test("a failed preview import retries cleanup by reservation without stopping the shared host", async t => {
  const { cwd, client, requests, state } = await fixture(t);
  state.failImport = true;
  state.failClose = true;
  const failed = await client.open({ cwd, folder: "dist", size: "nvidia" }, new AbortController().signal, () => {})
    .catch((error: unknown) => error);
  assert.ok(failed instanceof BrowserCleanupError);
  assert.equal(failed.shared, true);
  assert.match(failed.message, /invalid_archive.*browser_close/);
  assert.doesNotMatch(failed.message, /box_stop/);
  state.failClose = false;
  await failed.retry();
  const gpu = requests.filter(r => r.box === failed.boxId);
  assert.deepEqual(gpu.map(r => r.route), [
    "browser/shared/reserve", "browser/shared/import", "browser/shared/close", "browser/shared/close",
  ]);
  assert.deepEqual(gpu[2].input, gpu[0].input);
  assert.deepEqual(gpu[3].input, gpu[0].input);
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
