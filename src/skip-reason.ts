import type { PrVortexReview } from "./api.js";

const SWITCHED_OFF_FOR: Record<string, string> = {
  stack: "this stack",
  repository: "this repository",
  account: "the account",
};

export function autoReviewSkipText(review: Partial<Pick<PrVortexReview, "skip_reason" | "auto_review_off_for">>): string | null {
  if (review.skip_reason !== "auto_review_off") return null;
  if (review.auto_review_off_for === null) return "auto-review was off when this head was pushed and is on now";
  return `auto-review is off for ${SWITCHED_OFF_FOR[review.auto_review_off_for ?? ""] ?? "this pull request"}`;
}
