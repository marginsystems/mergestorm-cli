import assert from "node:assert/strict";
import { it } from "node:test";
import { ownPrInWaitReason } from "./queue-wait-reason.js";
import { MERGE_QUEUE_NEXT_BATCH_NOTE } from "./stack-dto.js";

it("reads the entry's own PR from its wait reason, never the PR it waits behind", () => {
  assert.equal(ownPrInWaitReason("ci_pending on #41", "waiting"), "41");
  assert.equal(ownPrInWaitReason(`${MERGE_QUEUE_NEXT_BATCH_NOTE}kept apart from #12`, "queued"), null);
  assert.equal(ownPrInWaitReason("waiting for CI", "running"), null);
  assert.equal(ownPrInWaitReason(null, "queued"), null);
});

it("takes a queued entry's number only from the reason it was left out of a batch, which names itself (#12410)", () => {
  assert.equal(ownPrInWaitReason("left out of merge queue batch abcd1234: #12 conflicts with #11", "queued"), "12");
  assert.equal(ownPrInWaitReason("#11 head moved before it landed", "queued"), null);
});
