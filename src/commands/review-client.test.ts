import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { reviewRefusalMessage, submitReview, type ReviewInput } from "./review-client.js";

const cfg = { apiKey: "msk_test", apiBase: "http://127.0.0.1:9" };
const input: ReviewInput = {
  thread: "feature",
  branch: "feature",
  baseLabel: "main",
  headLabel: "HEAD",
  diff: "diff --git a/a.txt b/a.txt\n-one\n+two\n",
  files: [{ path: "a.txt", content: "two\n" }],
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockPosts(responses: { status: number; body: unknown }[]): Record<string, unknown>[] {
  const posts: Record<string, unknown>[] = [];
  globalThis.fetch = async (_url, init) => {
    posts.push(JSON.parse(String(init?.body)));
    const response = responses[Math.min(posts.length - 1, responses.length - 1)]!;
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return posts;
}

test("submitReview sends the same derived idempotency key when a timed out submit is rerun", async () => {
  const posts = mockPosts([{ status: 202, body: { job_id: "job-1", status: "queued" } }]);
  await submitReview(cfg, input, { swarm: "normal", context: "why" });
  await submitReview(cfg, input, { swarm: "normal", context: "why" });
  await submitReview(cfg, { ...input, diff: `${input.diff}+three\n` }, { swarm: "normal", context: "why" });
  await submitReview(cfg, input, { swarm: "max", context: "why" });
  await submitReview(cfg, input, { swarm: "normal", context: "why", idempotencyKey: "caller-key" });
  const keys = posts.map((post) => post.idempotency_key);
  assert.match(String(keys[0]), /^mg-auto-[0-9a-f]{64}$/);
  assert.ok(String(keys[0]).length <= 128);
  assert.equal(keys[1], keys[0]);
  assert.notEqual(keys[2], keys[0]);
  assert.notEqual(keys[3], keys[0]);
  assert.equal(keys[4], "caller-key");
  assert.equal(posts[0]!.swarm, "normal");
  assert.equal(posts[3]!.swarm, "max");
  assert.equal("router_mode" in posts[0]!, false);
  assert.equal("specialists" in posts[0]!, false);
});

test("submitReview resubmits past a replayed failed job and returns a replayed live job", async () => {
  const posts = mockPosts([
    { status: 200, body: { job_id: "job-failed", status: "failed" } },
    { status: 202, body: { job_id: "job-2", status: "queued" } },
  ]);
  const submitted = await submitReview(cfg, input);
  assert.equal(submitted.status, 202);
  assert.equal(submitted.row.job_id, "job-2");
  assert.equal(posts.length, 2);
  assert.notEqual(posts[1]!.idempotency_key, posts[0]!.idempotency_key);

  const replayed = mockPosts([{ status: 200, body: { job_id: "job-1", status: "completed" } }]);
  const done = await submitReview(cfg, input);
  assert.equal(done.row.job_id, "job-1");
  assert.equal(replayed.length, 1);

  const explicit = mockPosts([{ status: 200, body: { job_id: "job-failed", status: "failed" } }]);
  const kept = await submitReview(cfg, input, { idempotencyKey: "caller-key" });
  assert.equal(kept.row.status, "failed");
  assert.equal(explicit.length, 1);
});

test("a Swarm review sends the same request and key as before Swarm Max", async () => {
  const posts = mockPosts([{ status: 202, body: { job_id: "job-1", status: "queued" } }]);
  await submitReview(cfg, input, { swarm: "max", context: "why" });
  assert.deepEqual(posts[0], {
    thread: "feature", branch: "feature", base_label: "main", head_label: "HEAD", diff: input.diff, files: input.files,
    swarm: "max", context: "why", idempotency_key: "mg-auto-f2f143d6e1d4c8b286d1bff253a25b1ecad0449d763d2734a68daf12f59f052d",
  });
});

test("reviewRefusalMessage passes on the API's words only for refusals the general text would get wrong", () => {
  assert.equal(reviewRefusalMessage({ status: 402, row: { error: "vortex_swarm_plan_required", message: "Paid plans only." } as never }), "Paid plans only.");
  assert.equal(
    reviewRefusalMessage({ status: 429, row: { error: "too_many_checkouts", message: "You already have 5." } as never, retryAfterSeconds: 60 }),
    "You already have 5. Retry after 60s.",
  );
  assert.equal(reviewRefusalMessage({ status: 402, row: { error: "Monthly limit reached" } }), null);
  assert.equal(reviewRefusalMessage({ status: 429, row: { error: "rate_limited" } }), null);
});
