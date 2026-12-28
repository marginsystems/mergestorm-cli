import { MERGE_QUEUE_NEXT_BATCH_NOTE, type MergeQueueEntryState } from "./stack-dto.js";

const LEFT_OUT_OF_BATCH = "left out of merge queue batch ";

export function ownPrInWaitReason(waitReason: string | null, state: MergeQueueEntryState): string | null {
  const namesAnotherPr = waitReason?.startsWith(MERGE_QUEUE_NEXT_BATCH_NOTE) ||
    (state === "queued" && !waitReason?.startsWith(LEFT_OUT_OF_BATCH));
  return namesAnotherPr ? null : waitReason?.match(/#([1-9]\d*)\b/)?.[1] ?? null;
}
