import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { Interrupts } from "./interrupts.js";

test("before the run a signal aborts the preparation", () => {
  const source = new EventEmitter();
  const interrupts = new Interrupts(source);
  source.emit("SIGTERM");
  assert.equal(interrupts.first, "SIGTERM");
  assert.equal(interrupts.beforeRunSignal.aborted, true);
  assert.equal(interrupts.signal.aborted, false);
  assert.throws(() => interrupts.beginRun(), /Interrupted/);
  interrupts.dispose();
  assert.equal(source.listenerCount("SIGINT") + source.listenerCount("SIGTERM"), 0);
});

test("a signal while the run is being started reaches it once it has started", async () => {
  const source = new EventEmitter();
  const interrupts = new Interrupts(source);
  const sent: string[] = [];
  interrupts.beginRun();
  source.emit("SIGINT");
  assert.equal(interrupts.beforeRunSignal.aborted, false);
  interrupts.forwardTo((signal) => sent.push(signal));
  assert.deepEqual(sent, ["SIGINT"]);
  source.emit("SIGTERM");
  await interrupts.second;
  assert.deepEqual(sent, ["SIGINT"]);
});

test("after the run a signal stops what is left", () => {
  const source = new EventEmitter();
  const interrupts = new Interrupts(source);
  interrupts.beginRun();
  interrupts.forwardTo(() => assert.fail("the run is over"));
  interrupts.endRun();
  source.emit("SIGINT");
  assert.equal(interrupts.signal.aborted, true);
});
