import assert from "node:assert/strict";
import { it } from "node:test";
import { ownPrInWaitReason } from "./queue-wait-reason.js";
import { MERGE_QUEUE_NEXT_BATCH_NOTE } from "./stack-dto.js";

it("reads the entry's own PR from its wait reason, never the PR it waits behind", () => {
  assert.equal(ownPrInWaitReason("ci_pending on #41"), "41");
  assert.equal(ownPrInWaitReason(`${MERGE_QUEUE_NEXT_BATCH_NOTE}kept apart from #12`), null);
  assert.equal(ownPrInWaitReason("waiting for CI"), null);
  assert.equal(ownPrInWaitReason(null), null);
});
