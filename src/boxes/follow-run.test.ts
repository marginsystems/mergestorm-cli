import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";
import { BoxApiError, type BoxApi } from "./box-api.js";
import { LostRunError, OutputClosedError, exitCodeOf, followRun, runHasEnded, type RunStatus } from "./follow-run.js";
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

function setup(answers: (Frame | Error)[][]) {
  let time = 0;
  const asked: number[] = [];
  const api = {
    async *readRun(_box: string, _run: string, since: number) {
      asked.push(since);
      for (const item of answers.length > 1 ? answers.shift()! : answers[0]!) {
        if (item instanceof Error) throw item;
        yield item;
      }
    },
  } as unknown as BoxApi;
  const out = sink();
  const err = sink();
  const clock = { now: () => time, sleep: async (ms: number) => void (time += ms) };
  const follow = (stdout: Writable = out.stream) => followRun({ api, boxId: "b", runId: "r", stdout, stderr: err.stream, clock });
  return { asked, out, err, follow, time: () => time };
}

const lost = () => new BoxApiError("lost", { status: 0 });

test("both streams are written, and a dropped read goes on from the last whole frame", async () => {
  const { asked, out, err, follow } = setup([
    [frame(STDOUT_FRAME, "one\n"), frame(STDERR_FRAME, "warn\n"), lost()],
    [new BoxApiError("bad gateway", { status: 502 })],
    [frame(STDOUT_FRAME, "two\n"), frame(STATUS_FRAME, status({ state: "running", next: 28 }))],
    [frame(STATUS_FRAME, status({ exit_code: 7, next: 28 }))],
  ]);
  assert.equal((await follow()).exit_code, 7);
  assert.equal(out.text(), "one\ntwo\n");
  assert.equal(err.text(), "warn\n");
  assert.deepEqual(asked, [0, 19, 19, 28]);
});

test("three minutes without an answer end the wait", async () => {
  const { follow, time } = setup([[lost()]]);
  await assert.rejects(follow(), (error: unknown) => error instanceof LostRunError && /180 seconds/.test(error.message));
  assert.ok(time() > 150_000 && time() <= 180_000, String(time()));
});

test("a lost box is not asked again", async () => {
  const { follow, asked } = setup([[new BoxApiError("over", { status: 410 })]]);
  await assert.rejects(follow(), (error: unknown) => error instanceof BoxApiError && error.status === 410);
  assert.equal(asked.length, 1);
});

test("a closed output ends the read", async () => {
  const { follow } = setup([[frame(STDOUT_FRAME, "one")]]);
  const closed = new Writable({ write: (_chunk, _encoding, done) => done(new Error("EPIPE")) });
  closed.on("error", () => {});
  await assert.rejects(follow(closed), OutputClosedError);
});
