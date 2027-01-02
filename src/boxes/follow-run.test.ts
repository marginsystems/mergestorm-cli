import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";
import { BoxApiError, type BoxApi } from "./box-api.js";
import { LostRunError, OutputClosedError, SilentBoxError, UnwritableOutputError, exitCodeOf, followRun, runHasEnded, type FollowOptions, type RunStatus } from "./follow-run.js";
import { STATUS_FRAME, STDERR_FRAME, STDOUT_FRAME, type Frame } from "./frames.js";

function status(fields: Partial<RunStatus>): RunStatus {
  return { state: "exited", exit_code: null, signal: null, next: 0, ...fields };
}

test("the exit code is the command's, 128+n for a signal and 124 for a timeout", () => {
  assert.equal(exitCodeOf(status({ exit_code: 3 })), 3);
  assert.equal(exitCodeOf(status({ signal: "SIGTERM" })), 143);
  assert.equal(exitCodeOf(status({ signal: "SIGUSR1" })), 138);
  assert.equal(exitCodeOf(status({ signal: 9 })), 137);
  assert.equal(exitCodeOf(status({ state: "timed_out", signal: "SIGKILL" })), 124);
  assert.throws(() => exitCodeOf(status({ state: "lost" })), LostRunError);
  assert.equal(runHasEnded(status({ state: "running" })), false);
  assert.equal(runHasEnded(status({ state: "a state this CLI does not know" })), false);
  assert.equal(runHasEnded(status({ state: "a state this CLI does not know", signal: "SIGKILL" })), true);
  assert.equal(runHasEnded(status({ state: "timed_out" })), true);
  assert.equal(runHasEnded(status({ state: "exited", exit_code: 0 })), true);
});

function sink() {
  let text = "";
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString();
      setImmediate(done);
    },
  });
  return { stream, text: () => text };
}

function frame(type: number, data: string | object): Frame {
  return { type, data: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)) };
}

function setup(answers: (Frame | Error | { later: number })[][]) {
  let time = 0;
  const asked: number[] = [];
  const api = {
    async *readRun(_box: string, _run: string, since: number) {
      asked.push(since);
      for (const item of answers.length > 1 ? answers.shift()! : answers[0]!) {
        if (item instanceof Error) throw item;
        if ("later" in item) time += item.later;
        else yield item;
      }
    },
  } as unknown as BoxApi;
  const out = sink();
  const err = sink();
  const clock = { now: () => time, sleep: async (ms: number) => void (time += ms) };
  const follow = (options: Partial<FollowOptions> = {}) => followRun({ api, boxId: "b", runId: "r", stdout: out.stream, stderr: err.stream, clock, ...options });
  return { asked, out, err, follow, time: () => time };
}

const lost = () => new BoxApiError("lost", { status: 0 });
const HOUR = 3_600_000;

test("both streams are written, and a dropped read goes on from the last whole frame", async () => {
  const { asked, out, err, follow } = setup([
    [frame(STDOUT_FRAME, "one\n"), frame(STDERR_FRAME, "warn\n"), lost()],
    [new BoxApiError("bad gateway", { status: 502 })],
    [new BoxApiError("internal_error", { status: 500, code: "internal_error" })],
    [frame(STDOUT_FRAME, "two\n"), frame(STATUS_FRAME, status({ state: "running", next: 28 }))],
    [frame(STATUS_FRAME, status({ exit_code: 7, next: 28 }))],
  ]);
  assert.equal((await follow()).exit_code, 7);
  assert.equal(out.text(), "one\ntwo\n");
  assert.equal(err.text(), "warn\n");
  assert.deepEqual(asked, [0, 19, 19, 19, 28]);
});

test("a read can begin at an offset and says how far it came", async () => {
  const { asked, out, follow } = setup([
    [frame(STDOUT_FRAME, "two\n"), lost()],
    [frame(STDOUT_FRAME, "three\n"), frame(STATUS_FRAME, status({ exit_code: 0, next: 39 }))],
  ]);
  const offsets: number[] = [];
  await follow({ since: 19, onOffset: (offset) => offsets.push(offset) });
  assert.equal(out.text(), "two\nthree\n");
  assert.deepEqual(asked, [19, 28]);
  assert.deepEqual([...new Set(offsets)], [28, 39]);
});

test("three minutes without an answer end the wait", async () => {
  const { follow, time } = setup([[lost()]]);
  await assert.rejects(follow(), (error: unknown) => error instanceof SilentBoxError && /180 seconds/.test(error.message));
  assert.ok(time() > 150_000 && time() <= 180_000, String(time()));
});

test("a status that cannot be read is no silent box", async () => {
  const { follow } = setup([[frame(STATUS_FRAME, "{")]]);
  await assert.rejects(follow(), (error: unknown) => error instanceof LostRunError && !(error instanceof SilentBoxError));
});

test("a computer that slept during a read goes on reading after it wakes", async () => {
  const { asked, out, follow } = setup([
    [frame(STDOUT_FRAME, "one\n"), { later: 8 * HOUR }, lost()],
    [lost()],
    [frame(STDOUT_FRAME, "two\n"), frame(STATUS_FRAME, status({ exit_code: 0, next: 18 }))],
  ]);
  assert.equal((await follow()).exit_code, 0);
  assert.equal(out.text(), "one\ntwo\n");
  assert.deepEqual(asked, [0, 9, 9]);
});

test("reads that only end in sleep count one minute each", async () => {
  const { asked, follow } = setup([[{ later: 8 * HOUR }, lost()]]);
  await assert.rejects(follow(), (error: unknown) => error instanceof LostRunError && /180 seconds/.test(error.message));
  assert.equal(asked.length, 3);
});

test("a clock that is set back does not stretch the three minutes", async () => {
  const { follow, time } = setup([[{ later: -HOUR }, lost()], [lost()]]);
  await assert.rejects(follow(), LostRunError);
  assert.ok(time() + HOUR > 150_000 && time() + HOUR <= 180_000, String(time()));
});

test("a lost box and a box that failed are not asked again", async () => {
  for (const answer of [new BoxApiError("over", { status: 410 }), new BoxApiError("broken", { status: 500, code: "box_error" })]) {
    const { follow, asked } = setup([[answer]]);
    await assert.rejects(follow(), (error: unknown) => error === answer);
    assert.equal(asked.length, 1);
  }
});

test("an output that fails ends the read, and only a reader that left counts as closed", async () => {
  const failing = (code: string, message: string) => {
    const stream = new Writable({ write: (_chunk, _encoding, done) => done(Object.assign(new Error(message), { code })) });
    return stream.on("error", () => {});
  };
  for (const code of ["EPIPE", "EOF", "ERR_STREAM_DESTROYED"]) {
    const { follow } = setup([[frame(STDOUT_FRAME, "one")]]);
    await assert.rejects(follow({ stdout: failing(code, `write ${code}`) }), OutputClosedError);
  }
  const { follow, asked } = setup([[frame(STDERR_FRAME, "one")]]);
  await assert.rejects(follow({ stderr: failing("ENOSPC", "ENOSPC: no space left on device, write") }), (error: unknown) => {
    assert.ok(error instanceof UnwritableOutputError);
    assert.equal(error.message, "The output could not be written here: ENOSPC: no space left on device, write");
    return true;
  });
  assert.equal(asked.length, 1);
});
