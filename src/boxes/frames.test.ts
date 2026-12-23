import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameDecoder, STATUS_FRAME, STDERR_FRAME, STDOUT_FRAME, encodeFrame, outputBytes } from "./frames.js";

test("frames survive any split of the bytes", () => {
  const bytes = Buffer.concat([encodeFrame(STDOUT_FRAME, Buffer.from("héllo")), encodeFrame(STDERR_FRAME, Buffer.alloc(0)), encodeFrame(STATUS_FRAME, Buffer.from("{}"))]);
  for (let size = 1; size <= bytes.length; size += 1) {
    const decoder = new FrameDecoder();
    const frames = [];
    for (let at = 0; at < bytes.length; at += size) frames.push(...decoder.push(bytes.subarray(at, at + size)));
    assert.deepEqual(frames.map((frame) => [frame.type, frame.data.toString("utf8")]), [[1, "héllo"], [2, ""], [0, "{}"]]);
    assert.deepEqual(frames.map(outputBytes), [11, 5, 0]);
  }
});

test("a frame that is not whole is held back, and an impossible length is refused", () => {
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(encodeFrame(STDOUT_FRAME, Buffer.from("abc")).subarray(0, 7)), []);
  assert.throws(() => new FrameDecoder().push(Buffer.from([1, 0xff, 0xff, 0xff, 0xff])), /cannot read/);
});
