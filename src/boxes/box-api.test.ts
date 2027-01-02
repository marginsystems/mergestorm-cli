import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { CommandError } from "../errors.js";
import { BoxApiError, createBoxApi } from "./box-api.js";
import { getBrowserQueue } from "./browser.js";
import { STATUS_FRAME, STDOUT_FRAME, encodeFrame } from "./frames.js";

type Seen = { method: string; url: string; auth: string | undefined; client: string | undefined; type: string | undefined; body: Buffer };

async function serve(t: TestContext, answer: (seen: Seen, res: ServerResponse, req: IncomingMessage) => void, silenceLimitMs?: number, unpackLimitMs?: number) {
  const calls: Seen[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    try {
      for await (const part of req) parts.push(part as Buffer);
    } catch {
      return;
    }
    const seen = {
      method: req.method!,
      url: req.url!,
      auth: req.headers.authorization,
      client: req.headers["x-mergestorm-client"] as string | undefined,
      type: req.headers["content-type"],
      body: Buffer.concat(parts),
    };
    calls.push(seen);
    answer(seen, res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cfg = { apiKey: "msk_live_test", apiBase, ignoreEnv: true };
  return { calls, cfg, api: createBoxApi(cfg, { silenceLimitMs, unpackLimitMs }) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const BOX = { id: "b 1", workspace_key: "k", label: "l", size: 2, state: "running", waiting_for: null, requested_at: "2026-12-23T00:00:00Z", end_reason: null };

test("read-only queue and ticket polls use the same authenticated route without disclosing private metadata", async t => {
  const queue = {
    position: null, waiting: 3, connected_hosts: 1, starting_hosts: 1, capacity: 3, available: 0, max_capacity: 6, reason: "provider_capacity",
  };
  const ticket = "a".repeat(64);
  let events = 0;
  const { calls, cfg, api } = await serve(t, (seen, res) => {
    if (seen.method === "GET") return json(res, 200, { queue: { ...queue, token: "private" }, revision: "r" });
    const { action } = JSON.parse(seen.body.toString());
    if (action === "leave") return json(res, 200, { left: true });
    events += 1;
    json(res, 200, { queue: { ...queue, position: events === 1 ? 2 : 1, ticket, host: "private" }, revision: String(events) });
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await getBrowserQueue(cfg, signal), queue);
  const joined = await api.browserTurn(ticket, undefined, signal);
  assert.deepEqual(joined.queue, { ...queue, position: 2 });
  const head = await api.browserTurn(ticket, joined, signal);
  await api.browserTurn(ticket, head, signal);
  await api.leaveBrowserQueue(ticket, signal);
  for (const call of calls) {
    assert.equal(call.auth, "Bearer msk_live_test");
    assert.equal(call.url, "/api/v1/boxes/browser-queue");
  }
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].body.length, 0);
  assert.deepEqual(calls.slice(1).map(call => JSON.parse(call.body.toString())), [
    { action: "join", ticket },
    { action: "wait", ticket, revision: "1", wait_s: 12 },
    { action: "wait", ticket, revision: "2", wait_s: 5 },
    { action: "leave", ticket },
  ]);
});

test("every call goes to its route with the API key", async (t) => {
  const { api, calls } = await serve(t, (seen, res) => {
    if (seen.url.includes("/http/state")) json(res, 200, { snapshots: [], runs: [] });
    else if (seen.url.includes("/http/files")) json(res, 200, { files: [] });
    else if (seen.url.includes("/http/file?")) res.end("bytes");
    else if (seen.url.includes("/http/runs")) json(res, 200, { run: { id: "r", state: "running" } });
    else if (seen.url.includes("/http/sync")) json(res, 200, { snapshot: "s" });
    else if (seen.method === "GET" && seen.url === "/api/v1/boxes") json(res, 200, { boxes: [BOX] });
    else json(res, 200, { box: BOX });
  });
  assert.deepEqual(await api.request({ workspace_key: "k", label: "l", size: 2 }), BOX);
  assert.deepEqual(await api.list(), [BOX]);
  await api.get("b 1", 25);
  await api.stop("b 1");
  await api.state("b1");
  await api.sync("b1", { snapshot: "s", head: "h" }, (async function* () { yield Buffer.from("pa"); yield Buffer.from("ck"); })());
  await api.sync("b1", { snapshot: "s", head: "h" }, null);
  const request = { operation_id: "r", command: "ls", cwd: "", env: {}, setup: null, timeout_seconds: 5 };
  await api.startRun("b1", request);
  await api.stopRun("b1", "r", "SIGINT");
  await api.files("b1", "dist/**");
  const parts: Uint8Array[] = [];
  for await (const part of api.file("b1", "a b.txt")) parts.push(part);
  assert.equal(Buffer.concat(parts).toString(), "bytes");
  await api.inUse("b 1", new AbortController().signal);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    "POST /api/v1/boxes",
    "GET /api/v1/boxes",
    "GET /api/v1/boxes/b%201?wait=25",
    "POST /api/v1/boxes/b%201/stop",
    "GET /api/v1/boxes/b1/http/state",
    "POST /api/v1/boxes/b1/http/sync?snapshot=s&head=h",
    "POST /api/v1/boxes/b1/http/sync?snapshot=s&head=h",
    "POST /api/v1/boxes/b1/http/runs",
    "POST /api/v1/boxes/b1/http/runs/r/stop",
    "GET /api/v1/boxes/b1/http/files?pattern=dist%2F**",
    "GET /api/v1/boxes/b1/http/file?path=a+b.txt",
    "GET /api/v1/boxes/b%201?wait=25&in_use=1",
  ]);
  for (const call of calls) {
    assert.equal(call.auth, "Bearer msk_live_test");
    assert.match(call.client ?? "", /^mergestorm-cli\//);
  }
  assert.equal(calls[5]!.body.toString(), "pack");
  assert.equal(calls[5]!.type, "application/octet-stream");
  assert.equal(calls[6]!.body.length, 0);
  assert.deepEqual(JSON.parse(calls[7]!.body.toString()), request);
  assert.deepEqual(JSON.parse(calls[8]!.body.toString()), { signal: "SIGINT" });
});

test("a missing object, a box that is not running and a lost box are told apart", async (t) => {
  const answers = [
    [409, { missing: true }],
    [409, { error: "box_not_running", message: "It waits." }],
    [410, { error: "box_ended", message: "It is over." }],
    [504, { error: "box_no_answer" }],
    [429, { error: "too_many_boxes" }],
    [429, { error: "box_queue_full" }],
    [500, { error: "internal_error" }],
    [500, { error: "box_error", message: "The disk is full." }],
  ] as const;
  let next = 0;
  const { api } = await serve(t, (_seen, res) => {
    const [status, body] = answers[next++]!;
    json(res, status, body);
  });
  const errors: BoxApiError[] = [];
  for (let i = 0; i < answers.length; i += 1) {
    await api.sync("b", { snapshot: "s", head: "h" }, null).catch((error: BoxApiError) => errors.push(error));
  }
  assert.deepEqual(errors.map((error) => [error.status, error.code, error.missingObjects, error.retryable]), [
    [409, null, true, false],
    [409, "box_not_running", false, false],
    [410, "box_ended", false, false],
    [504, "box_no_answer", false, true],
    [429, "too_many_boxes", false, false],
    [429, "box_queue_full", false, false],
    [500, "internal_error", false, true],
    [500, "box_error", false, false],
  ]);
  assert.equal(errors[2]!.message, "It is over.");
  assert.equal(errors[7]!.message, "The disk is full.");
});

test("a plain server error can be tried again, for a single answer and for a read", async (t) => {
  const { api } = await serve(t, (_seen, res) => void res.writeHead(500, { "content-type": "text/plain" }).end("Internal Server Error"));
  const read = async () => {
    for await (const _frame of api.readRun("b", "r", 0));
  };
  for (const ask of [() => api.list(), read]) {
    await assert.rejects(ask, (error: unknown) => error instanceof BoxApiError && error.retryable && error.message === "Mergestorm answered HTTP 500");
  }
});

test("a refused connection can be retried and a bad key cannot", async (t) => {
  const { api } = await serve(t, (_seen, res) => json(res, 401, {}));
  await assert.rejects(api.list(), (error: unknown) => error instanceof CommandError && error.code === "auth_invalid");
  const nowhere = createBoxApi({ apiKey: "msk_live_test", apiBase: "http://127.0.0.1:1", ignoreEnv: true });
  await assert.rejects(nowhere.list(), (error: unknown) => error instanceof BoxApiError && error.retryable && /Lost the connection/.test(error.message));
  await assert.rejects(nowhere.sync("b", { snapshot: "s", head: "h" }, null), (error: unknown) => error instanceof BoxApiError && error.retryable);
});

test("run output is read up to its status, and an answer cut before it is an error after its whole frames", async (t) => {
  let cut = false;
  const { api, calls } = await serve(t, (_seen, res) => {
    res.write(encodeFrame(STDOUT_FRAME, Buffer.from("one")));
    if (cut) res.end(encodeFrame(STDOUT_FRAME, Buffer.from("two")).subarray(0, 6));
    else res.end(encodeFrame(STATUS_FRAME, Buffer.from("{}")));
  });
  const read = async () => {
    const seen: string[] = [];
    let error: unknown = null;
    try {
      for await (const frame of api.readRun("b", "r", 12)) seen.push(frame.data.toString());
    } catch (caught) {
      error = caught;
    }
    return { seen, error };
  };
  assert.deepEqual(await read(), { seen: ["one", "{}"], error: null });
  cut = true;
  const second = await read();
  assert.deepEqual(second.seen, ["one"]);
  assert.ok(second.error instanceof BoxApiError && second.error.retryable);
  assert.equal(calls[0]!.url, "/api/v1/boxes/b/http/runs/r?since=12&wait=25");
});

test("an answer that goes silent is dropped as a lost connection", async (t) => {
  const { api } = await serve(t, (_seen, res) => void res.write(encodeFrame(STDOUT_FRAME, Buffer.from("one"))), 100);
  await assert.rejects(
    (async () => {
      for await (const _frame of api.readRun("b", "r", 0));
    })(),
    (error: unknown) => error instanceof BoxApiError && error.retryable,
  );
});

test("a read that ignores its silence limit is dropped as a lost connection", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })));
  const api = createBoxApi({ apiKey: "msk_live_test", apiBase: "https://api.example.test", ignoreEnv: true }, { silenceLimitMs: 20 });
  await assert.rejects(
    (async () => {
      for await (const _frame of api.readRun("b", "r", 0));
    })(),
    (error: unknown) => error instanceof BoxApiError && error.retryable,
  );
});

test("a source upload that stalls, or is never answered, fails and can be tried again", async (t) => {
  const { api } = await serve(t, () => {}, 100, 100);
  const lost = (error: unknown) => error instanceof BoxApiError && error.retryable;
  await assert.rejects(api.sync("b1", { snapshot: "s", head: "h" }, null), lost);
  const stalled = async function* () {
    yield Buffer.from("pa");
    await new Promise((resolve) => setTimeout(resolve, 2000).unref());
  };
  await assert.rejects(api.sync("b1", { snapshot: "s", head: "h" }, stalled()), lost);
});

test("a key that is refused while bytes are sent or read says to log in", async (t) => {
  const { api } = await serve(t, (_seen, res) => json(res, 401, { error: "unauthorized" }));
  const login = (error: unknown) => error instanceof CommandError && error.code === "auth_invalid" && /mergestorm login/.test(error.message);
  await assert.rejects(api.sync("b1", { snapshot: "s", head: "h" }, null), login);
  await assert.rejects(api.file("b1", "a").next(), login);
});
