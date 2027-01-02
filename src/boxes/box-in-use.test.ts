import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxApiError, type Box } from "./box-api.js";
import { keepInUse } from "./box-in-use.js";

type Answer = { takesMs?: number; state?: Box["state"]; endReason?: string; error?: Error };

function setup(answers: Answer[]) {
  let time = 0;
  const pauses: number[] = [];
  const released = new AbortController();
  const api = {
    inUse: async (id: string): Promise<Box> => {
      const { takesMs = 0, state = "running", endReason = null, error } = answers.shift()!;
      time += takesMs;
      if (answers.length === 0) released.abort();
      if (error) throw error;
      return { id, workspace_key: "k", label: "l", size: 2, state, waiting_for: null, requested_at: "", end_reason: endReason };
    },
  };
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      pauses.push(ms);
      time += ms;
    },
  };
  return { pauses, answers, done: () => keepInUse(api, "b1", released.signal, clock) };
}

const lost = (status: number, code?: string) => new BoxApiError("lost", { status, code });

test("the next request follows a held one after a second, and an early answer after 10 seconds", async () => {
  const { pauses, done } = setup([{ takesMs: 25_000 }, { takesMs: 25_000 }, {}, { takesMs: 4000 }, { endReason: "gave_way" }, {}]);
  await done();
  assert.deepEqual(pauses.slice(0, 5), [1000, 1000, 10_000, 6000, 10_000]);
});

test("every failure but a refusal is tried again with growing pauses that start over after an answer", async () => {
  const { pauses, done } = setup([{ error: lost(0) }, { error: lost(503) }, { takesMs: 25_000 }, { error: lost(429, "box_queue_full") }, { error: lost(500, "box_error") }, { error: lost(520) }, {}]);
  await done();
  assert.deepEqual(pauses.slice(0, 6), [500, 1000, 1000, 500, 1000, 2000]);
});

test("it ends with its machine and at a refusal", async () => {
  for (const last of [{ state: "ended" as const }, { error: lost(401) }, { error: lost(403) }, { error: lost(404) }, { error: lost(410) }, { error: new Error("no key") }]) {
    const { pauses, answers, done } = setup([last, {}]);
    await done();
    assert.deepEqual([pauses, answers.length], [[], 1]);
  }
});

test("a release ends the open request and the pause between two requests", { timeout: 5000 }, async () => {
  const box = { state: "running" } as Box;
  const held = (signal: AbortSignal) => new Promise<Box>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  for (const answer of [held, async () => box]) {
    const released = new AbortController();
    let asked = 0;
    const api = {
      inUse: (_id: string, signal: AbortSignal) => {
        asked += 1;
        return answer(signal);
      },
    };
    const done = keepInUse(api, "b1", released.signal);
    setImmediate(() => released.abort());
    await done;
    assert.equal(asked, 1);
  }
});
