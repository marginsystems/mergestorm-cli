import assert from "node:assert/strict";
import { test } from "node:test";
import { autoReviewSkipText } from "./skip-reason.js";

test("a review that auto-review skipped names the setting that is off, and no place when the server names none", () => {
  const text = (place?: unknown) => autoReviewSkipText({ skip_reason: "auto_review_off", ...(place === undefined ? {} : { auto_review_off_for: place as "stack" }) });
  assert.equal(text("stack"), "auto-review is off for this stack");
  assert.equal(text("repository"), "auto-review is off for this repository");
  assert.equal(text("account"), "auto-review is off for the account");
  assert.equal(text(null), "auto-review was off when this head was pushed and is on now");
  assert.equal(text(), "auto-review is off for this pull request");
  assert.equal(text("a place a newer server names"), "auto-review is off for this pull request");
});

test("any other review has no such text", () => {
  for (const skip_reason of [null, "quota_exceeded", "nothing_new"]) assert.equal(autoReviewSkipText({ skip_reason }), null);
  assert.equal(autoReviewSkipText({}), null);
});
