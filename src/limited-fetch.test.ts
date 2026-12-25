import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { CommandError } from "./errors.js";
import { fetchText, rejectOnAbort } from "./limited-fetch.js";

const realFetch = globalThis.fetch;
const never = new Promise<never>(() => {});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const timedOut = (err: unknown) => err instanceof CommandError && err.code === "api_timeout";

async function outcomeWithin<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the request is still waiting after its limit")), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function blockThreadFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test("a request ends at its limit when a compressed answer has arrived but is not unpacked yet", async (t) => {
  const packed = gzipSync("x".repeat(8_000_000));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-encoding": "gzip", "content-length": packed.length });
    res.write(packed.subarray(0, 2_000));
    setTimeout(() => {
      res.end(packed.subarray(2_000));
      setTimeout(() => blockThreadFor(150), 5);
    }, 30);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  for (let round = 0; round < 5; round += 1) {
    await assert.rejects(outcomeWithin(3_000, fetchText(url, {}, 100)), timedOut);
  }
});

test("a request ends at its limit when neither the request nor its body reacts to the abort", async () => {
  globalThis.fetch = () => never;
  await assert.rejects(outcomeWithin(3_000, fetchText("https://api.example.test/", {}, 20)), timedOut);
  globalThis.fetch = async () => ({ text: () => never }) as unknown as Response;
  await assert.rejects(outcomeWithin(3_000, fetchText("https://api.example.test/", {}, 20)), timedOut);
});

test("a caller's own cancel ends a request that ignores it, as an AbortError", async () => {
  globalThis.fetch = async () => ({ text: () => never }) as unknown as Response;
  const caller = new AbortController();
  const pending = fetchText("https://api.example.test/", { signal: caller.signal }, 60_000);
  setTimeout(() => caller.abort(), 10);
  await assert.rejects(outcomeWithin(3_000, pending), { name: "AbortError" });
});

test("work that settles in time keeps its own result, and its late failure after an abort is not unhandled", async () => {
  const signal = new AbortController().signal;
  assert.equal(await rejectOnAbort(signal, Promise.resolve(7)), 7);
  await assert.rejects(rejectOnAbort(signal, Promise.reject(new Error("refused"))), /refused/);

  const aborted = new AbortController();
  let fail: (err: Error) => void = () => {};
  const pending = rejectOnAbort(aborted.signal, new Promise((_resolve, reject) => { fail = reject; }));
  aborted.abort(new Error("limit"));
  await assert.rejects(pending, /limit/);
  fail(new Error("too late"));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(rejectOnAbort(aborted.signal, never), /limit/);
});
