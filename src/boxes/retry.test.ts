import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxApiError } from "./box-api.js";
import { pauseBeforeRetry, systemClock, withRetry, type Clock } from "./retry.js";

function fakeClock(): Clock & { pauses: number[] } {
  let time = 0;
  const pauses: number[] = [];
  return {
    pauses,
    now: () => time,
    async sleep(ms) {
      pauses.push(ms);
      time += ms;
    },
  };
}

const lost = () => new BoxApiError("lost", { status: 0 });

test("a lost connection, 429, 500, 502, 503 and 504 are tried again, other answers are not", async () => {
  for (const status of [0, 429, 500, 502, 503, 504]) {
    let calls = 0;
    const answer = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new BoxApiError("no", { status });
        return "ok";
      },
      { clock: fakeClock() },
    );
    assert.equal(answer, "ok");
    assert.equal(calls, 3);
  }
  for (const error of [new BoxApiError("gone", { status: 410 }), new BoxApiError("bug", { status: 500, code: "box_error" }), new Error("other")]) {
    let calls = 0;
    await assert.rejects(withRetry(async () => { calls += 1; throw error; }, { clock: fakeClock() }), (seen) => seen === error);
    assert.equal(calls, 1);
  }
});

test("retries back off and stop at the limit", async () => {
  const clock = fakeClock();
  await assert.rejects(withRetry(async () => { throw lost(); }, { clock, giveUpMs: 20_000 }), /lost/);
  assert.deepEqual(clock.pauses, [500, 1000, 2000, 4000, 8000]);
  assert.equal(pauseBeforeRetry(0, new BoxApiError("slow down", { status: 429, retryAfterSeconds: 7 })), 7000);
  assert.equal(pauseBeforeRetry(50, lost()), 15_000);
});

test("the system clock's sleep ends at once on an abort", async () => {
  const stop = new AbortController();
  const slept = systemClock.sleep(60_000, stop.signal);
  stop.abort(new Error("stopped"));
  await assert.rejects(slept, /stopped/);
  await assert.rejects(systemClock.sleep(60_000, stop.signal), /stopped/);
});
