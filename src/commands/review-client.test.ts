import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CommandError } from "../errors.js";
import {
  pollPrVortexReview,
  pollReview,
  PrReviewPollTimeoutError,
  REVIEW_POLL_INTERVAL_MS,
  reviewRefusalMessage,
  ReviewPollTimeoutError,
  submitReview,
  type ReviewInput,
} from "./review-client.js";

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

type PollAnswer = { status: number; body?: unknown } | Error;

function mockPolls(answers: PollAnswer[]) {
  let time = 0;
  let calls = 0;
  globalThis.fetch = async () => {
    const answer = answers[Math.min(calls, answers.length - 1)]!;
    calls += 1;
    time += 10;
    if (answer instanceof Error) throw answer;
    return Response.json(answer.body ?? {}, { status: answer.status });
  };
  const clock = {
    timeoutMs: 120_000,
    now: () => time,
    random: () => 0,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  return { clock, calls: () => calls };
}

const outages: [string, PollAnswer, RegExp][] = [
  ["a 502", { status: 502 }, /The API last answered 502\.$/],
  ["a dropped connection", new TypeError("fetch failed"), /The API could not be reached: fetch failed\.$/],
];

for (const [name, answer, lastError] of outages) {
  test(`pollReview keeps waiting through ${name} and returns the finished review`, async () => {
    const polls = mockPolls([...Array<PollAnswer>(10).fill(answer), { status: 200, body: { status: "completed" } }]);
    assert.equal((await pollReview(cfg, "job-1", polls.clock)).status, "completed");
    assert.equal(polls.calls(), 11);
  });

  test(`pollReview times out, and does not call the review failed, when ${name} lasts`, async () => {
    const polls = mockPolls([{ status: 200, body: { status: "in_progress" } }, answer]);
    await assert.rejects(pollReview(cfg, "job-1", polls.clock), (err: unknown) => {
      assert.ok(err instanceof ReviewPollTimeoutError);
      assert.equal(err.lastRow.status, "in_progress");
      assert.match(err.detail, lastError);
      return true;
    });
  });

  test(`pollPrVortexReview keeps waiting through ${name}`, async () => {
    const polls = mockPolls([...Array<PollAnswer>(10).fill(answer), { status: 200, body: { status: "completed", head_sha: "abc1234" } }]);
    assert.equal((await pollPrVortexReview(cfg, "acme", "widgets", 12, polls.clock)).head_sha, "abc1234");
    assert.equal(polls.calls(), 11);
  });

  test(`pollPrVortexReview times out naming the last error when ${name} lasts`, async () => {
    const polls = mockPolls([answer]);
    await assert.rejects(pollPrVortexReview(cfg, "acme", "widgets", 12, polls.clock), (err: unknown) => {
      assert.ok(err instanceof PrReviewPollTimeoutError);
      assert.equal(err.reviewSeen, true);
      assert.match(err.message, lastError);
      return true;
    });
  });
}

function mockPollsAfterTheDeadline(body: Record<string, unknown>) {
  const polls = mockPolls([{ status: 200, body }]);
  let looks = 0;
  return { ...polls, clock: { ...polls.clock, now: () => (looks++ === 0 ? 0 : polls.clock.timeoutMs + polls.clock.now()) } };
}

test("a wait whose time is up before its first read still reads once and returns a finished review", async () => {
  const job = mockPollsAfterTheDeadline({ status: "completed" });
  assert.equal((await pollReview(cfg, "job-1", job.clock)).status, "completed");
  assert.equal(job.calls(), 1);

  const pass = mockPollsAfterTheDeadline({ status: "completed", head_sha: "abc1234" });
  assert.equal((await pollPrVortexReview(cfg, "acme", "widgets", 12, pass.clock)).head_sha, "abc1234");
  assert.equal(pass.calls(), 1);
});

test("a wait whose time is up before its first read times out with what that read saw", async () => {
  const job = mockPollsAfterTheDeadline({ status: "in_progress" });
  await assert.rejects(
    pollReview(cfg, "job-1", job.clock),
    (err: unknown) => err instanceof ReviewPollTimeoutError && err.lastRow.status === "in_progress",
  );
  assert.equal(job.calls(), 1);

  const pass = mockPollsAfterTheDeadline({ status: "in_progress", head_sha: "abc1234" });
  await assert.rejects(
    pollPrVortexReview(cfg, "acme", "widgets", 12, pass.clock),
    (err: unknown) => err instanceof PrReviewPollTimeoutError && err.lastEnvelope?.head_sha === "abc1234",
  );
  assert.equal(pass.calls(), 1);
});

test("the read of a wait whose time is up gets as long as the pause between two reads", async (t) => {
  const job = mockPollsAfterTheDeadline({ status: "completed" });
  const { setTimeout: realSetTimeout } = globalThis;
  const limits: unknown[] = [];
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms: number) => {
    limits.push(ms);
    return realSetTimeout(run, ms);
  }) as typeof setTimeout);
  await pollReview(cfg, "job-1", job.clock);
  assert.deepEqual(limits, [REVIEW_POLL_INTERVAL_MS]);
});

test("a good answer clears the last error from the timeout text", async () => {
  const polls = mockPolls([{ status: 502 }, { status: 200, body: { status: "in_progress" } }]);
  await assert.rejects(
    pollReview(cfg, "job-1", polls.clock),
    (err: unknown) => err instanceof ReviewPollTimeoutError && err.detail === "Timed out waiting for review.",
  );
});

test("a rate limit still gets its own three retries after an outage", async () => {
  const polls = mockPolls([...Array<PollAnswer>(5).fill({ status: 502 }), { status: 429 }]);
  await assert.rejects(
    pollReview(cfg, "job-1", polls.clock),
    (err: unknown) => err instanceof CommandError && err.code === "rate_limited",
  );
  assert.equal(polls.calls(), 9);
});

test("a refused poll still fails at once", async () => {
  const polls = mockPolls([{ status: 403 }]);
  await assert.rejects(pollReview(cfg, "job-1", polls.clock), (err: unknown) => err instanceof CommandError);
  assert.equal(polls.calls(), 1);
});
