import { MERGE_QUEUE_NEXT_BATCH_NOTE } from "./stack-dto.js";

export function ownPrInWaitReason(waitReason: string | null): string | null {
  const namesAnotherPr = waitReason?.startsWith(MERGE_QUEUE_NEXT_BATCH_NOTE);
  return namesAnotherPr ? null : waitReason?.match(/#([1-9]\d*)\b/)?.[1] ?? null;
}
