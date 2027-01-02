import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxApiError, type Box, type BoxApi, type BoxRequest } from "./box-api.js";
import { NoBoxError, getBox } from "./get-box.js";

const WORKSPACE = { workspace_key: "k", label: "l", size: 2 } as const;

function box(fields: Partial<Box>): Box {
  return { id: "b1", workspace_key: "k", label: "l", size: 2, state: "waiting", waiting_for: "slot", requested_at: "", end_reason: null, ...fields };
}

function setup(answers: (Box | Error)[], pollMs = 25_000) {
  let time = 0;
  const said: string[] = [];
  const waits: number[] = [];
  const requests: BoxRequest[] = [];
  const stopped: string[] = [];
  const next = (): Box => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const api = {
    request: async (input: BoxRequest) => {
      requests.push(input);
      return next();
    },
    get: async (_id: string, wait: number) => {
      waits.push(wait);
      time += Math.min(pollMs, wait * 1000);
      return next();
    },
    stop: async (id: string) => {
      stopped.push(id);
      return box({ state: "ended" });
    },
  } as unknown as BoxApi;
  const clock = { now: () => time, sleep: async (ms: number) => void (time += ms) };
  const start = (waitSeconds = 600, workspace: BoxRequest = WORKSPACE) => getBox({ api, workspace, waitSeconds, clock, say: (line) => said.push(line) });
  return { said, waits, requests, stopped, start, now: clock.now };
}

test("a running box is returned without a word", async () => {
  const { start, said, waits } = setup([box({ state: "running", waiting_for: null })]);
  assert.equal((await start()).id, "b1");
  assert.deepEqual([said, waits], [[], []]);
});

test("a full queue backs off past the first answer limit and keeps the same workspace", async () => {
  for (const code of ["box_queue_full", "too_many_boxes"]) {
    const full = new BoxApiError("full", { status: 429, code, retryAfterSeconds: 12 });
    const { start, said, requests, waits, now } = setup([full, full, full, box({}), box({ state: "running" })]);
    assert.equal((await start(45)).id, "b1");
    assert.deepEqual(requests, Array(4).fill(WORKSPACE));
    assert.deepEqual(said, ["waiting for space in the machine queue", "waiting for a free machine"]);
    assert.deepEqual(waits, [9]);
    assert.equal(now(), 45_000);
  }
});

test("queue retries end at the wait deadline without placing a late request", async () => {
  const full = new BoxApiError("full", { status: 429, code: "box_queue_full" });
  const { start, requests, waits, stopped, now } = setup([full]);
  await assert.rejects(start(3), /No machine was free within 3 seconds/);
  assert.equal(now(), 3000);
  assert.equal(requests.length, 3);
  assert.deepEqual([waits, stopped], [[], []]);
});

test("a real billing or entitlement refusal ends the queue wait immediately", async () => {
  for (const [status, code] of [[403, "gpu_daily_limit"], [402, "balance"], [402, "cap"], [403, "boxes_not_available"]] as const) {
    const denied = new BoxApiError(code, { status, code });
    const { start, requests, now } = setup([new BoxApiError("full", { status: 429, code: "box_queue_full" }), denied]);
    await assert.rejects(start(), (error) => error === denied);
    assert.equal(requests.length, 2);
    assert.equal(now(), 500);
  }
});

test("the wait says what it waits for, once each, and rides over a lost connection", async () => {
  const { start, said } = setup([box({}), box({}), new BoxApiError("lost", { status: 502 }), box({ waiting_for: "server" }), box({ waiting_for: "server" }), box({ state: "running" })]);
  assert.equal((await start()).state, "running");
  assert.deepEqual(said, ["waiting for a free machine", "a new machine is starting (about a minute)"]);
});

test("a wait for an NVIDIA machine says that it can be long", async () => {
  const { start, said, stopped } = setup([box({ machine: "nvidia", waiting_for: "nvidia" }), box({ machine: "nvidia", state: "running", waiting_for: null })]);
  assert.equal((await start(600, { ...WORKSPACE, machine: "nvidia" })).state, "running");
  assert.deepEqual([said, stopped], [["waiting for an NVIDIA machine; when AWS has none free this can take a while"], []]);
});

test("the GPU time left is said once, before the wait, and only when the server sends it", async () => {
  const gpu = { remaining_minutes: 12, limit_minutes: 180, shared: false, resets_at: "2026-12-24T00:00:00.000Z" };
  const ready = box({ machine: "nvidia", state: "running", waiting_for: null });
  const nvidia = { ...WORKSPACE, machine: "nvidia" } as const;
  const queued = setup([box({ machine: "nvidia", waiting_for: "nvidia", gpu }), box({ machine: "nvidia", waiting_for: "nvidia" }), ready]);
  await queued.start(600, nvidia);
  assert.deepEqual(queued.said, [
    "12 of 180 GPU minutes left today; the machine stops when they run out",
    "waiting for an NVIDIA machine; when AWS has none free this can take a while",
  ]);
  const shared = setup([{ ...ready, gpu: { ...gpu, limit_minutes: 27, shared: true } }]);
  await shared.start(600, nvidia);
  assert.deepEqual(shared.said, ["12 of 27 GPU minutes left today for all accounts together; the machine stops when they run out"]);
  const older = setup([ready]);
  await older.start(600, nvidia);
  assert.deepEqual(older.said, []);
});

test("a server that answers an NVIDIA request with another machine gets it back", async () => {
  for (const other of [box({ state: "running" }), box({ machine: "linux" })]) {
    const { start, stopped, waits } = setup([other]);
    await assert.rejects(start(600, { ...WORKSPACE, machine: "nvidia" }), (error: unknown) => error instanceof NoBoxError && error.message === "The server has no NVIDIA machines yet");
    assert.deepEqual([stopped, waits], [["b1"], []]);
  }
});

test("no machine in time gives up and leaves the box to other runs of the worktree", async () => {
  const { start, stopped, waits } = setup([box({})]);
  await assert.rejects(start(60), (error: unknown) => error instanceof NoBoxError && /within 60 seconds/.test(error.message));
  assert.deepEqual(waits, [25, 25, 10]);
  assert.deepEqual(stopped, []);
});

test("answers that keep failing do not stretch the wait", async () => {
  const { start, waits, now } = setup([box({}), new BoxApiError("no answer", { status: 504 })]);
  await assert.rejects(start(60), (error: unknown) => error instanceof NoBoxError);
  assert.ok(now() <= 75_000, `gave up after ${now()} ms`);
  assert.ok(waits.every((seconds) => seconds >= 1 && seconds <= 25), waits.join());
});

test("a box that ends while it waits says why", async () => {
  const { start } = setup([box({}), box({ state: "ended", end_reason: "server_lost" })]);
  await assert.rejects(start(), /ended before it was ready \(server_lost\)/);
});

test("a box that ends for lack of minutes or at the spend limit says what to do", async () => {
  const ending = (end_reason: string) => setup([box({ state: "ended", end_reason })]).start();
  await assert.rejects(ending("balance"), /No Surge minutes left\. Buy minutes/);
  await assert.rejects(ending("cap"), /spend limit is reached\. Raise it on the Cloud page: https:\/\/mergestorm\.ai\/dashboard\?view=cloud$/);
});

test("a box that a limit or a rule ended says so in words", async () => {
  const words = {
    gpu_daily_limit: "today's GPU time is used up",
    gpu_usage_unavailable: "GPU usage could not be read for a while",
    max_age: "it reached the longest time a machine may run (3 hours with an NVIDIA GPU, 8 hours without)",
    nvidia_off: "NVIDIA machines were turned off",
    suspended: "Mergestorm Cloud is suspended on this account. Write to contact@mergestorm.ai",
    unmetered_revoked: "this account has no access to NVIDIA machines any more",
  };
  for (const [end_reason, text] of Object.entries(words)) {
    const { start } = setup([box({ state: "ended", end_reason })]);
    await assert.rejects(start(), (error: unknown) => error instanceof NoBoxError && error.message === `The box ended before it was ready: ${text}.`);
  }
});
