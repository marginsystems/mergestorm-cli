import assert from "node:assert/strict";
import { test } from "node:test";
import { describeBrowserQueue, readBrowserQueue } from "./browser-queue.js";

const queue = {
  position: 2, waiting: 3, connected_hosts: 1, starting_hosts: 1, capacity: 3, available: 0, max_capacity: 6, reason: "provider_quota",
};

test("progress shows the caller's position, free slots and the reason for the wait", () => {
  const status = readBrowserQueue(queue);
  const text = describeBrowserQueue(status);
  assert.match(text, /Position 2 of 3/);
  assert.match(text, /0 of 3 slots free/);
  assert.match(text, /quota/);
  assert.match(describeBrowserQueue({ ...status, reason: "provider_capacity" }), /capacity/);
  assert.match(describeBrowserQueue({ ...status, reason: "full" }), /occupied/);
  assert.match(describeBrowserQueue({ ...status, reason: "machine_starting" }), /starting/);
});

test("the summary distinguishes unknown availability from zero free slots and filters arbitrary reasons", () => {
  const status = readBrowserQueue({ ...queue, position: null, reason: "private", available: null });
  assert.equal(status.reason, "unknown");
  const text = describeBrowserQueue(status);
  assert.match(text, /3 waiting/);
  assert.match(text, /unknown/);
  assert.doesNotMatch(text, /Position|private|0 of 3/);
});

test("invalid queue data cannot grant a turn", () => {
  for (const bad of [null, 1, [], { ...queue, position: 4 }, { ...queue, available: 4 }, { ...queue, waiting: -1 },
    { ...queue, waiting: 2.5 }, { ...queue, position: 0 }, { ...queue, reason: [] }]) {
    assert.throws(() => readBrowserQueue(bad), /Invalid NVIDIA browser queue/);
  }
});
