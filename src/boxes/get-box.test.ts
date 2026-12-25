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
  const stopped: string[] = [];
  const next = (): Box => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const api = {
    request: async () => next(),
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
  return { said, waits, stopped, start, now: clock.now };
}

test("a running box is returned without a word", async () => {
  const { start, said, waits } = setup([box({ state: "running", waiting_for: null })]);
  assert.equal((await start()).id, "b1");
  assert.deepEqual([said, waits], [[], []]);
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

test("a box that ends for lack of minutes or at the spend cap says what to do", async () => {
  const ending = (end_reason: string) => setup([box({ state: "ended", end_reason })]).start();
  await assert.rejects(ending("balance"), /No Surge minutes left\. Buy minutes/);
  await assert.rejects(ending("cap"), /spend cap is reached\. Raise it/);
});
