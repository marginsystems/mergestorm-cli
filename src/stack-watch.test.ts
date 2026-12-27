import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApiFetchInit, ApiFetchResult } from "./api.js";
import type { MergeQueueBounceKind, StackDto, StackLayerDto, MergeQueueEntryDto, StackVerdict } from "./stack-dto.js";
import { stackVerdict } from "./stack-verdict.js";
import {
  pollStackWatch, waitForStack, StackWatchError, StackWatchTimeoutError,
  STACK_WATCH_CLOSING_READ_RESERVE_MS, STACK_WATCH_DEADLINE_SNAPSHOT_TIMEOUT_MS, STACK_WATCH_ONE_SHOT_READ_TIMEOUT_MS,
  type PollStackWatchOptions, type StackWatchEnvelope,
} from "./stack-watch.js";
import { conflictRepairSteps, encodeCiFailureSeen, landGateIsPending, stackBlockers, stackBlockersSummary } from "./stack-blockers.js";
import { STACK_WATCH_NOT_DONE_SENTENCE, stackTerminalReason } from "./stack-watch-obligation.js";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const cfg = { apiKey: "test" };
function layer(overrides: Partial<StackLayerDto> = {}): StackLayerDto {
  return {
    branch: "feature", parentBranch: "main", prNumber: 42, position: 0, state: "clean",
    openedAt: null, mergedAt: null, closedAt: null, additions: null, deletions: null,
    openAdditions: null, openDeletions: null, title: null, htmlUrl: null,
    ciStatus: "success", reviewStatus: "approved", checks: null, vortexStatus: null,
    cycloneStatus: null, conflictDetail: null, lastRestackedSha: null,
    mergeable: true, mergeableState: "clean", headSha: HEAD, mergeableHeadSha: HEAD,
    ...overrides,
  };
}
function stack(layers = [layer()]): StackDto {
  return { id: "stack", owner: "owner", repo: "repo", trunkBranch: "main", landTarget: "main", archivedAt: null,
    cycloneConflictOff: "account_auto_resolve_off", layers };
}
function bounce(overrides: Partial<MergeQueueEntryDto> = {}): MergeQueueEntryDto {
  return {
    id: "bounce", stackId: "stack", owner: "owner", repo: "repo", state: "bounced", position: 0,
    waitReason: null, bounceReason: null, bounceDetail: { kind: "ci_failure", headSha: HEAD, failingCheck: "lint" },
    enqueuedBy: "agent", enqueuedVia: "cli", enqueuedAt: "2026-01-01T00:00:00Z", attempts: 1,
    landedPrNumbers: [], verifyHeadSha: NEXT, verifyBaseSha: null, finishedAt: "2026-01-01T00:01:00Z",
    ...overrides,
  };
}
function harness(initial = stack(), initialEntries: MergeQueueEntryDto[] = []) {
  let time = 0;
  const calls: { route: string; timeoutMs: number | undefined }[] = [];
  const sleeps: number[] = [];
  const ticks: StackWatchEnvelope[] = [];
  const state = {
    stack: initial, entries: initialEntries,
    respond: undefined as ((route: string, init: ApiFetchInit) => ApiFetchResult | undefined) | undefined,
    advance: (ms: number) => { time += ms; },
  };
  const options: PollStackWatchOptions = {
    timeoutMs: 4_000, now: () => time, random: () => 1,
    sleep: async (ms) => { sleeps.push(ms); time += ms; },
    onTick: (envelope) => { ticks.push(envelope); },
    fetch: async (_cfg, route, init = {}) => {
      calls.push({ route, timeoutMs: init.timeoutMs });
      const response = state.respond?.(route, init);
      return response ?? { status: 200, body: route.includes("/queue") ? { entries: state.entries } : { stacks: [state.stack] } };
    },
  };
  return { state, options, calls, sleeps, ticks };
}
async function timedOut(options: PollStackWatchOptions): Promise<StackWatchEnvelope> {
  try { await pollStackWatch(cfg, "stack", options); }
  catch (err) {
    assert.ok(err instanceof StackWatchTimeoutError);
    assert.equal(err.lastEnvelope.status, "waiting");
    return err.lastEnvelope;
  }
  assert.fail("Expected timeout");
}

test("attention at enrollment: CI on the current head", async () => {
  const h = harness(stack([layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: " lint " } })]));
  const { repair, watch, landGatePending, queueWait, ...result } = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(landGatePending, null);
  assert.equal(queueWait, null);
  assert.equal(repair?.kind, "ci_failure");
  assert.equal(repair?.kind === "ci_failure" ? repair.failingCheck : null, "lint");
  assert.equal(watch.done, false);
  const ciFailureSeen = encodeCiFailureSeen({ headSha: HEAD, seenAt: new Date(0).toISOString(), check: "lint", failures: 1 });
  assert.deepEqual(watch.next?.args, { stack_id: "stack", enrolled_head_sha: HEAD, ci_failure_seen: ciFailureSeen, timeout_s: 45 });
  assert.deepEqual(result, {
    schema: "mergestorm.stack_watch/v1", status: "attention", stackId: "stack",
    blocker: "CI failed — lint", bounceKind: null, prNumber: 42, headSha: HEAD,
    cursor: { stackId: "stack", enrolledHeadSha: HEAD, ciFailureSeen },
    issues: [], currentCandidate: { prNumber: 42, headSha: HEAD }, assessment: "available", busy: [],
    actAfter: null, waitingOn: [],
    agents: { prNumber: 42, headSha: HEAD, vortexStatus: null, cycloneStatus: null, vortexReview: null,
      busy: { vortex: false, cyclone: false } },
  });
  assert.deepEqual(h.calls.map((call) => call.route), ["/api/v1/stacks/enrich?stackId=stack", "/api/v1/stacks/queue?stackId=stack"]);
  assert.deepEqual(h.sleeps, []);
});

test("draft with an empty queue returns pr_draft attention without a bounce cursor", async () => {
  const h = harness(stack([layer({ draft: true })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Draft PR");
  assert.equal(result.bounceKind, "pr_draft");
  assert.deepEqual(result.cursor, { stackId: "stack", enrolledHeadSha: HEAD });
});

test("draft with a matching pr_draft bounce stamps the cursor", async () => {
  const entry = bounce({ bounceDetail: { kind: "pr_draft", headSha: HEAD, prNumber: 42 } });
  const h = harness(stack([layer({ draft: true })]), [entry]);
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Draft PR");
  assert.equal(result.bounceKind, "pr_draft");
  assert.deepEqual(result.cursor, {
    stackId: "stack", enrolledHeadSha: HEAD, bounceId: entry.id, afterFinishedAt: entry.finishedAt,
  });
});

test("timeout resume keeps enrollment and selectors through changed heads and retries", async () => {
  const h = harness();
  h.options.onTick = () => { h.state.stack = stack([layer({ headSha: NEXT })]); };
  const first = await timedOut(h.options);
  assert.equal(first.headSha, NEXT);
  assert.equal(first.cursor.enrolledHeadSha, HEAD);
  const cursor = Object.freeze({ ...first.cursor, afterFinishedAt: "2026-01-01T00:00:00Z", bounceId: "reported" });
  let retry = true;
  h.state.respond = () => {
    if (retry) { retry = false; return { status: 429, body: {}, retryAfterSeconds: 1 }; }
  };
  const second = await timedOut({ ...h.options, cursor });
  assert.deepEqual(second.cursor, cursor);
  assert.equal(second.headSha, NEXT);
});

test("stale bounce uses current head, not verify or enrolled head", async () => {
  const h = harness(stack([layer({ headSha: NEXT })]), [bounce({ verifyHeadSha: NEXT })]);
  const result = await timedOut({ ...h.options, cursor: { stackId: "stack", enrolledHeadSha: HEAD } });
  assert.equal(result.blocker, null);
  h.state.entries = [bounce({ bounceDetail: { kind: "ci_failure", headSha: NEXT.slice(0, 7).toUpperCase(), failingCheck: "lint" }, verifyHeadSha: HEAD })];
  const attention = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(attention.blocker, "CI failed — lint");
  assert.equal(attention.bounceKind, "ci_failure");
});

test("a ci_failure bounce waits while its failed check is rerun on the same head and clears once it is green", async () => {
  const red = { total: 2, success: 1, pending: 0, failure: 1, failingName: "Workspace tests" };
  const rerun = { total: 2, success: 1, pending: 1, failure: 0, failingName: null };
  const green = { total: 2, success: 2, pending: 0, failure: 0, failingName: null };
  const ciBounce = bounce({ bounceDetail: { kind: "ci_failure", headSha: HEAD, failingCheck: "Workspace tests" }, verifyHeadSha: HEAD });
  const atRed = stackBlockers(stack([layer({ ciStatus: "failure", checks: red })]), [ciBounce]);
  assert.equal(atRed.attention?.blocker, "CI failed — Workspace tests");
  const atRerun = stackBlockers(stack([layer({ ciStatus: "pending", checks: rerun })]), [ciBounce]);
  assert.equal(atRerun.attention, null);
  assert.equal(atRerun.repair, null);
  const rerunning = await timedOut(harness(stack([layer({ ciStatus: "pending", checks: rerun })]), [ciBounce]).options);
  assert.notEqual(rerunning.status, "attention");
  assert.equal(rerunning.blocker, null);
  const stillRedBesideRerun = { total: 3, success: 1, pending: 1, failure: 1, failingName: "lint" };
  const atPartRerun = stackBlockers(stack([layer({ ciStatus: "failure", checks: stillRedBesideRerun })]), [ciBounce]);
  assert.equal(atPartRerun.attention?.blocker, "CI failed — lint");
  const atGreen = stackBlockers(stack([layer({ ciStatus: "success", checks: green })]), [ciBounce]);
  assert.equal(atGreen.attention, null);
  assert.equal(atGreen.repair, null);
  const h = harness(stack([layer({ ciStatus: "success", checks: green })]), [ciBounce]);
  const watched = await timedOut(h.options);
  assert.equal(watched.blocker, null);
  assert.equal(watched.repair, null);
  const batchBounce = bounce({ bounceDetail: { kind: "ci_failure", headSha: HEAD, failingCheck: "Workspace tests",
    batch: { id: "batch", withPrNumbers: [43] } }, verifyHeadSha: HEAD });
  const batched = stackBlockers(stack([layer({ ciStatus: "success", checks: green })]), [batchBounce]);
  assert.equal(batched.attention?.bounceKind, "ci_failure");
  const proof = "In merge queue batch 0a1b2c3d, Workspace tests failed twice with #42 (https://github.com/o/r/runs/7) and passed on the same batch without it (https://github.com/o/r/runs/9)";
  const provenBounce = (headSha: string) => bounce({ verifyHeadSha: HEAD, bounceDetail: {
    kind: "ci_failure", headSha, failingCheck: "Workspace tests", message: proof,
    batch: { id: "batch", withPrNumbers: [43, 44], failedUrl: "https://github.com/o/r/runs/7", passedUrl: "https://github.com/o/r/runs/9" } } });
  const proven = stackBlockers(stack([layer({ ciStatus: "success", checks: green })]), [provenBounce(HEAD)]);
  assert.equal(proven.attention?.blocker, "CI failed — Workspace tests in a merge queue batch with #43, #44, passed without this PR");
  const provenSteps = proven.repair?.kind === "ci_failure" ? proven.repair.steps : "";
  assert.ok(provenSteps.startsWith(`${proof}. The PR's own CI may be green`), provenSteps);
  assert.match(provenSteps, /--job 7 --log-failed\), reproduce it on \S+ merged with the latest land target and #43 and #44, fix it/);
  const fixedSince = stackBlockers(stack([layer({ ciStatus: "failure", checks: { ...stillRedBesideRerun, pending: 0 } })]), [provenBounce(NEXT)]);
  assert.match(fixedSince.repair?.kind === "ci_failure" ? fixedSince.repair.steps : "", /^Read the failing check/);
  const otherHead = stackBlockers(stack([layer({ ciStatus: "success", checks: green })]),
    [bounce({ bounceDetail: { kind: "ci_failure", headSha: NEXT, failingCheck: "lint" } })]);
  assert.equal(otherHead.attention, null);
});

test("surfaced bounce is added to the cursor for the next watch cycle", async () => {
  const h = harness(stack(), [bounce()]);
  const first = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(first.status, "attention");
  assert.deepEqual(first.cursor, {
    stackId: "stack", enrolledHeadSha: HEAD, bounceId: "bounce",
    afterFinishedAt: "2026-01-01T00:01:00Z",
  });
  await assert.rejects(
    pollStackWatch(cfg, "stack", { ...h.options, cursor: first.cursor }),
    (err: unknown) => err instanceof StackWatchTimeoutError && err.lastEnvelope.blocker === null,
  );
});

test("a transport failure returns a failed envelope", async () => {
  const h = harness();
  h.options.fetch = async () => { throw new Error("connection refused"); };

  await assert.rejects(
    pollStackWatch(cfg, "stack", h.options),
    (err: unknown) => {
      assert.ok(err instanceof StackWatchError);
      assert.equal(err.lastEnvelope.status, "failed");
      assert.equal(err.lastEnvelope.assessment, "unavailable");
      return true;
    },
  );
});

for (const endpoint of ["snapshot", "queue"]) {
  test(`429 from ${endpoint} backs off using Retry-After then succeeds`, async () => {
    const h = harness();
    let retry = true;
    let enriches = 0;
    h.state.respond = (route) => {
      if (retry && (endpoint === "snapshot" ? route.includes("/enrich") : route.includes("&wait="))) {
        retry = false;
        return { status: 429, body: {}, retryAfterSeconds: 1.25 };
      }
      if (endpoint === "queue" && route.includes("&wait=")) {
        h.state.entries = [bounce()];
      }
      if (endpoint === "snapshot" && route.includes("/enrich") && ++enriches > 1) {
        h.state.entries = [bounce()];
      }
    };
    const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 8_000 });
    assert.equal(result.status, "attention");
    assert.deepEqual(h.sleeps, endpoint === "queue" ? [1250] : [1250, 2000]);
    assert.equal(h.ticks[0].status, "rate_limited");
    assert.equal(
      h.calls.find((call) => call.route.includes("&wait="))?.timeoutMs,
      endpoint === "queue" ? 11_000 : 10_000,
    );
  });
}

for (const kind of ["head_moved", "must_consolidate"] as const) {
  test(`a recoverable bounce never suppresses current-head project CI failure: ${kind}`, async () => {
    for (const failure of [
      { ciStatus: "failure" as const },
      { checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "project tests" } },
    ]) {
      const h = harness(stack([layer(failure)]), [bounce({ bounceDetail: { kind, headSha: HEAD, prNumber: 42 }, verifyHeadSha: HEAD })]);
      const result = await pollStackWatch(cfg, "stack", h.options);
      assert.equal(result.status, "attention");
      assert.equal(result.blocker, failure.checks ? "CI failed — project tests" : "CI failed");
      assert.equal(result.prNumber, 42);
      assert.equal(result.headSha, HEAD);
      assert.equal(result.bounceKind, null);
    }
  });

  test(`${kind} without a live hard blocker remains recoverable`, async () => {
    const h = harness(stack(), [bounce({ bounceDetail: { kind, headSha: HEAD }, verifyHeadSha: HEAD })]);
    assert.equal((await timedOut(h.options)).blocker, null);
  });
}

for (const state of ["queued", "running", "waiting"] as const) {
  test(`live ${state} does not suppress gate hard blockers`, async () => {
    const h = harness(stack([layer({ ciStatus: "failure" })]), [bounce(), bounce({ id: "live", state })]);
    assert.equal((await pollStackWatch(cfg, "stack", h.options)).status, "attention");
  });
}

test("ignores other stacks' live entries and reported bounces", async () => {
  const h = harness(stack(), [bounce(), bounce({ stackId: "other", state: "running" })]);
  assert.equal((await pollStackWatch(cfg, "stack", h.options)).status, "attention");
  await timedOut({ ...h.options, cursor: { stackId: "stack", enrolledHeadSha: HEAD, bounceId: "bounce" } });
  await timedOut({ ...h.options, cursor: { stackId: "stack", enrolledHeadSha: HEAD, afterFinishedAt: h.state.entries[0].finishedAt } });
});

test("a failed Cyclone run on the head is not attention and does not hide the blocker behind it", async () => {
  const failed = { agent: "cyclone" as const, status: "failed" as const, sha: HEAD };
  const alone = harness(stack([layer({ agentRuns: [failed] })]));
  assert.equal((await timedOut(alone.options)).blocker, null);
  const withFailedReview = harness(stack([layer({ vortexStatus: "failed", agentRuns: [failed] })]));
  const result = await pollStackWatch(cfg, "stack", withFailedReview.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Review failed");
  assert.equal(result.prNumber, 42);
  const red = harness(stack([layer({ ciStatus: "failure", agentRuns: [failed] })]));
  assert.equal((await pollStackWatch(cfg, "stack", red.options)).blocker, "CI failed");
});

test("unit land gate blocks the selected land PR", async () => {
  const h = harness(stack([]));
  h.state.stack.unit = {
    id: "unit", uNumber: 1, state: "growing", branch: "unit", landTarget: "main", landPrNumber: 50,
    landingBlockReason: "ci_failure on land PR #50",
    landPr: layer({ prNumber: 50 }), members: [],
  };
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.blocker, "ci_failure on land PR #50");
});

test("stack wait normalizes case-insensitive stack IDs", async () => {
  const h = harness(stack());
  h.state.stack.id = "ABCDEF";
  h.state.entries = [bounce({ stackId: "ABCDEF" })];
  const result = await pollStackWatch(cfg, "abcdef", h.options);
  assert.equal(result.status, "attention");
});

test("bottom unpromoted real layer then unit land PR supplies enrollment", async () => {
  const h = harness(stack([layer({ prNumber: 0, position: -2, headSha: "placeholder" }), layer({ prNumber: 41, position: -1, headSha: "promoted" }), layer({ ciStatus: "failure" })]));
  h.state.stack.unit = {
    id: "unit", uNumber: 1, state: "growing", branch: "unit", landTarget: "main", landPrNumber: 50,
    landingBlockReason: null, landPr: layer({ prNumber: 50, headSha: NEXT, ciStatus: "failure" }),
    members: [{ prNumber: 41, promotedHeadSha: "promoted" } as NonNullable<StackDto["unit"]>["members"][number]],
  };
  assert.equal((await pollStackWatch(cfg, "stack", h.options)).cursor.enrolledHeadSha, HEAD);
  h.state.stack.layers.pop();
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.cursor.enrolledHeadSha, NEXT);
  assert.equal(result.prNumber, 50);
});

test("bounce only on a non-child higher layer is not attention for the current layer", async () => {
  const h = harness(stack([
    layer(),
    layer({ prNumber: 43, position: 1, branch: "child", parentBranch: "feature" }),
    layer({ prNumber: 44, position: 2, parentBranch: "child", headSha: NEXT }),
  ]), [bounce({ bounceDetail: { kind: "ci_failure", headSha: NEXT, prNumber: 44 } })]);
  const result = await timedOut(h.options);
  assert.equal(result.blocker, null);
  assert.deepEqual(result.issues, []);
});

test("held requests include response headroom, leave the closing-read reserve, and the closing snapshot gets the time left", async () => {
  const h = harness();
  let enriches = 0;
  h.state.respond = (route) => {
    if (route.includes("/enrich")) {
      enriches += 1;
      if (enriches === 1) h.state.advance(25_000);
    } else if (route.includes("&wait=")) {
      h.state.advance(1_000);
      h.state.stack = stack([layer({ headSha: NEXT, mergeableHeadSha: NEXT })]);
      h.state.entries = [bounce({
        bounceDetail: { kind: "ci_failure", headSha: NEXT, failingCheck: "lint" },
        verifyHeadSha: NEXT,
      })];
    }
    return undefined;
  };
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 45_000 });
  assert.equal(result.status, "attention");
  assert.deepEqual(h.calls.map((call) => call.timeoutMs), [30_000, 20_000, 15_000, 19_000]);
  assert.equal(result.headSha, NEXT);
});

for (const endpoint of ["snapshot", "queue"]) {
  test(`Retry-After exceeding deadline preserves rate_limited and retry delay: ${endpoint}`, async () => {
    const h = harness();
    h.state.respond = (route) => (endpoint === "snapshot" || route.includes("&wait="))
      ? { status: 429, body: {}, retryAfterSeconds: 60 }
      : undefined;
    await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => {
      assert.ok(err instanceof StackWatchError);
      assert.equal(err.lastEnvelope.status, "rate_limited");
      assert.equal(err.lastEnvelope.assessment, "unavailable");
      assert.equal(err.retryAfterSeconds, 60);
      return true;
    });
    assert.deepEqual(h.sleeps, []);
    assert.equal(h.calls.length, endpoint === "snapshot" ? 1 : 3);
  });
}

test("transient retries are bounded; exhausted 429 carries rate_limited envelope", async () => {
  const h = harness();
  h.state.respond = () => ({ status: 429, body: {} });
  await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.status, "rate_limited");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    return true;
  });
  assert.deepEqual(h.sleeps, [250, 500, 1000]);
  assert.equal(h.calls.length, 4);
});

test("nontransient errors carry failed envelope; cancellation propagates", async () => {
  const h = harness();
  h.state.respond = () => ({ status: 403, body: {} });
  await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => err instanceof StackWatchError && err.lastEnvelope.status === "failed");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, signal: controller.signal }), { name: "AbortError" });
});

test("apiFetch preserves HTTP Retry-After from the queue", async (t) => {
  const h = harness(stack([layer({ ciStatus: "failure" })]));
  let limited = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const queue = url.includes("/queue");
    if (queue && !limited) {
      limited = true;
      return new Response("{}", { status: 429, headers: { "Retry-After": "1" } });
    }
    return Response.json(queue ? { entries: [] } : { stacks: [h.state.stack] });
  });
  const result = await pollStackWatch(cfg, "stack", { ...h.options, fetch: undefined });
  assert.equal(result.status, "attention");
  assert.deepEqual(h.sleeps, [1000]);
});

test("one held queue GET per 45-second wait, ending the closing-read reserve early, with no polling sleep", async () => {
  const h = harness();
  h.options.timeoutMs = 45_000;
  h.state.respond = (route) => {
    if (!route.includes("/queue")) return undefined;
    const wait = new URL(route, "https://local").searchParams.get("wait");
    if (wait !== null) {
      assert.equal(wait, String((45_000 - STACK_WATCH_CLOSING_READ_RESERVE_MS) / 1000));
      h.state.advance(45_000 - STACK_WATCH_CLOSING_READ_RESERVE_MS);
    }
    return { status: 200, body: { entries: [] } };
  };
  await timedOut(h.options);
  assert.equal(h.calls.filter((call) => call.route.includes("/queue")).length, 2);
  assert.deepEqual(h.sleeps, []);
});

for (const honorsSeen of [false, true]) {
  test(`an unchanged bounced row ${honorsSeen ? "held by the server" : "answered instantly"} bounds enrich calls in one 45s slice`, async () => {
    const h = harness(stack(), [bounce()]);
    h.state.respond = (route) => {
      if (!route.includes("/queue")) return undefined;
      const params = new URL(route, "https://local").searchParams;
      if (params.get("wait") !== null) {
        assert.equal(params.get("seen"), "fp-bounce");
        if (honorsSeen) {
          h.state.advance(Number(params.get("wait")) * 1000);
          h.state.stack = stack([layer({ ciStatus: "failure" })]);
        }
      }
      return { status: 200, body: { entries: [bounce()], fingerprint: "fp-bounce" } };
    };
    const options = { ...h.options, timeoutMs: 45_000, cursor: { stackId: "stack", enrolledHeadSha: HEAD, bounceId: "bounce" } };
    const result = honorsSeen ? await pollStackWatch(cfg, "stack", options) : await timedOut(options);
    const enriches = h.calls.filter((call) => call.route.includes("/enrich")).length;
    const held = h.calls.filter((call) => call.route.includes("&wait=")).length;
    if (honorsSeen) {
      assert.equal(result.blocker, "CI failed");
      assert.equal(enriches, 2);
      assert.equal(held, 1);
      assert.deepEqual(h.sleeps, []);
    } else {
      assert.equal(result.blocker, null);
      assert.equal(enriches, 1 + Math.ceil((45_000 - STACK_WATCH_CLOSING_READ_RESERVE_MS) / 2_000));
      assert.equal(held, Math.ceil((45_000 - STACK_WATCH_CLOSING_READ_RESERVE_MS) / 2_000));
      assert.ok(h.sleeps.every((ms) => ms > 0 && ms <= 2_000));
    }
  });
}

test("a changed held queue snapshot is evaluated without a polling pause", async () => {
  const h = harness(stack(), [bounce({ state: "running" })]);
  h.state.respond = (route) => {
    if (!route.includes("&wait=")) return undefined;
    h.state.entries = [bounce()];
    return undefined;
  };
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 45_000 });
  assert.equal(result.status, "attention");
  assert.deepEqual(h.sleeps, []);
  assert.ok(h.calls.filter((call) => call.route.includes("&wait=")).every((call) => !call.route.includes("&seen=")));
});

const cyclonePatching = {
  cycloneStatus: "patching" as const,
  agentRuns: [{ agent: "cyclone" as const, status: "patching", sha: NEXT }],
};

function organism() {
  return stack([
    layer({ prNumber: 41, branch: "feat/cowork-authors" }),
    layer({ prNumber: 42, position: 1, branch: "child", parentBranch: "feat/cowork-authors",
      headSha: NEXT, mergeableHeadSha: NEXT, mergeable: false, mergeableState: "dirty" }),
    ...[43, 44, 45].map((prNumber) => layer({ prNumber, position: prNumber - 41,
      parentBranch: "mg-park-freeze", mergeable: false, mergeableState: "dirty", lastRestackedSha: HEAD,
      ciStatus: prNumber === 45 ? "failure" : "success", vortexStatus: prNumber === 44 ? "throttled" : null })),
  ]);
}

test("Organism pair gate names #42 and preserves parked #45 CI", async () => {
  const h = harness(organism());
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
  assert.equal(result.status, "attention");
  assert.equal(result.prNumber, 42);
  assert.equal(result.headSha, NEXT);
  assert.equal(result.blocker, "Merge conflicts vs feat/cowork-authors");
  assert.deepEqual(result.currentCandidate, { prNumber: 41, headSha: HEAD });
  assert.deepEqual(result.issues, [{ prNumber: 45, headSha: HEAD, blocker: "CI failed", bounceKind: null }]);
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls.every(call => !call.route.includes("&wait=")));
});

test("Organism pair gate preserves a headless child head", async () => {
  const fixture = organism();
  fixture.layers[1].headSha = null;
  const h = harness(fixture);
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
  assert.equal(result.status, "attention");
  assert.equal(result.prNumber, 42);
  assert.equal(result.headSha, null);
  assert.equal(result.blocker, "Merge conflicts vs feat/cowork-authors");
});

for (const scenario of ["stale", "pending", "different-parent", "parked-bottom"] as const) {
  test(`${scenario} does not produce pair-gate attention${scenario === "different-parent" ? ", but its live conflict is attention" : ""}`, async () => {
    const fixture = organism();
    fixture.layers = fixture.layers.slice(0, 2);
    if (scenario === "stale") fixture.layers[1].mergeableHeadSha = HEAD;
    if (scenario === "pending") Object.assign(fixture.layers[1], { mergeable: true, mergeableState: "clean", ciStatus: "pending" });
    if (scenario === "different-parent") fixture.layers[1].parentBranch = "other";
    if (scenario === "parked-bottom") fixture.layers = [layer({ parentBranch: "mg-park-freeze", lastRestackedSha: "old", mergeable: false, mergeableState: "dirty" })];
    const h = harness(fixture);
    const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
    assert.equal(result.assessment, "available");
    assert.equal(h.calls.length, 2);
    if (scenario === "different-parent") {
      assert.equal(result.status, "attention");
      assert.equal(result.prNumber, 42);
      assert.equal(result.blocker, "Merge conflicts vs other");
      assert.equal(result.repair?.kind, "merge_conflict");
      assert.deepEqual(result.issues, []);
      return;
    }
    assert.equal(result.status, "waiting");
    assert.equal(result.blocker, null);
    assert.equal(result.issues.length, 0);
  });
}

for (const live of [false, true]) {
  test(`a parked layer's red CI is attention once the pair gate is clear${live ? ", with the queue live" : ""}`, async () => {
    const fixture = organism();
    Object.assign(fixture.layers[1], { mergeable: true, mergeableState: "clean" });
    const h = harness(fixture, live ? [bounce({ state: "running" })] : []);
    const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
    assert.equal(result.status, "attention");
    assert.equal(result.prNumber, 45);
    assert.equal(result.blocker, "CI failed");
    assert.equal(result.repair?.kind, "ci_failure");
    assert.deepEqual(result.issues, []);
  });

  test(`issues on a layer an agent is working survive ${live ? "live queue" : "waiting"}`, async () => {
    const fixture = organism();
    Object.assign(fixture.layers[1], { mergeable: true, mergeableState: "clean" });
    Object.assign(fixture.layers[4], cyclonePatching);
    const h = harness(fixture, live ? [bounce({ state: "running" })] : []);
    const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
    assert.equal(result.status, live ? "in_progress" : "waiting");
    assert.deepEqual(result.issues.map(issue => issue.prNumber), [45]);
    assert.equal(result.blocker, null);
  });
}

test("zero timeout gives each one-shot read the full API deadline, not the post-deadline snapshot's", async () => {
  const h = harness();
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
  assert.equal(result.assessment, "available");
  assert.equal(STACK_WATCH_ONE_SHOT_READ_TIMEOUT_MS, 30_000);
  assert.ok(STACK_WATCH_DEADLINE_SNAPSHOT_TIMEOUT_MS < STACK_WATCH_ONE_SHOT_READ_TIMEOUT_MS);
  assert.deepEqual(h.calls.map((call) => [call.route.includes("/enrich") ? "enrich" : "queue", call.timeoutMs]),
    [["enrich", STACK_WATCH_ONE_SHOT_READ_TIMEOUT_MS], ["queue", STACK_WATCH_ONE_SHOT_READ_TIMEOUT_MS]]);
});

test("zero timeout assesses a stack whose read takes longer than the post-deadline snapshot allows", async () => {
  const h = harness();
  const slowReadMs = STACK_WATCH_DEADLINE_SNAPSHOT_TIMEOUT_MS + 3_000;
  h.options.fetch = async (_cfg, route, init = {}) => {
    h.state.advance(slowReadMs);
    if ((init.timeoutMs ?? Infinity) < slowReadMs) {
      throw new Error(`Request timed out after ${Math.round((init.timeoutMs ?? 0) / 1000)}s. Check network connectivity and API status.`);
    }
    return { status: 200, body: route.includes("/queue") ? { entries: [] } : { stacks: [stack()] } };
  };
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
  assert.equal(result.status, "waiting");
  assert.equal(result.assessment, "available");
  assert.equal(result.watch.done, false);
});

test("zero timeout reports a deleted stack as not_found and done after a slow read", async () => {
  const h = harness();
  h.options.fetch = async (_cfg, _route, init = {}) => {
    assert.equal(init.timeoutMs, STACK_WATCH_ONE_SHOT_READ_TIMEOUT_MS);
    return { status: 200, body: { stacks: [] } };
  };
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 }), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.watch.done, true);
    assert.equal(err.lastEnvelope.watch.reason, "not_found");
    return true;
  });
});

test("zero timeout that outlasts the full API deadline stays failed, unavailable and not done", async () => {
  const h = harness();
  h.options.fetch = async () => { throw new Error("Request timed out after 30s. Check network connectivity and API status."); };
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 }), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.status, "failed");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    assert.equal(err.lastEnvelope.watch.done, false);
    return true;
  });
});

test("a timed wait assesses a stack whose closing read takes longer than the post-deadline snapshot allows", async () => {
  const h = harness();
  const slowReadMs = STACK_WATCH_DEADLINE_SNAPSHOT_TIMEOUT_MS + 3_000;
  let enriches = 0;
  h.options.fetch = async (_cfg, route, init = {}) => {
    h.calls.push({ route, timeoutMs: init.timeoutMs });
    const held = new URL(route, "https://local").searchParams.get("wait");
    if (held !== null) h.state.advance(Number(held) * 1000);
    if (route.includes("/enrich") && ++enriches > 1) {
      h.state.advance(slowReadMs);
      if ((init.timeoutMs ?? Infinity) < slowReadMs) {
        throw new Error(`Request timed out after ${Math.round((init.timeoutMs ?? 0) / 1000)}s. Check network connectivity and API status.`);
      }
    }
    return { status: 200, body: route.includes("/queue") ? { entries: [] } : { stacks: [stack()] } };
  };
  const envelope = await timedOut({ ...h.options, timeoutMs: 45_000 });
  assert.equal(envelope.assessment, "available");
  assert.equal(envelope.watch.done, false);
  assert.equal(enriches, 2);
  assert.equal(h.calls.at(-1)?.timeoutMs, STACK_WATCH_CLOSING_READ_RESERVE_MS);
});

test("a timed wait never holds past its timeout less the closing-read reserve", async () => {
  for (const timeoutMs of [45_000, 300_000]) {
    const h = harness();
    let clock = 0;
    h.options.now = () => clock;
    h.options.fetch = async (_cfg, route, init = {}) => {
      h.calls.push({ route, timeoutMs: init.timeoutMs });
      const held = new URL(route, "https://local").searchParams.get("wait");
      if (held !== null) clock += Number(held) * 1000;
      return { status: 200, body: route.includes("/queue") ? { entries: [] } : { stacks: [stack()] } };
    };
    await timedOut({ ...h.options, timeoutMs });
    assert.equal(clock, timeoutMs - STACK_WATCH_CLOSING_READ_RESERVE_MS);
    assert.ok(h.calls.filter((call) => call.route.includes("/enrich")).slice(1)
      .every((call) => (call.timeoutMs ?? 0) >= STACK_WATCH_CLOSING_READ_RESERVE_MS));
  }
});

test("a closing read that outlasts its deadline in a timed wait times out as unavailable and not done", async () => {
  const h = harness();
  let enriches = 0;
  h.options.fetch = async (_cfg, route) => {
    const held = new URL(route, "https://local").searchParams.get("wait");
    if (held !== null) h.state.advance(Number(held) * 1000);
    if (route.includes("/enrich") && ++enriches > 1) {
      h.state.advance(STACK_WATCH_CLOSING_READ_RESERVE_MS);
      throw new Error("Request timed out after 10s. Check network connectivity and API status.");
    }
    return { status: 200, body: route.includes("/queue") ? { entries: [] } : { stacks: [stack()] } };
  };
  const envelope = await timedOut({ ...h.options, timeoutMs: 45_000 });
  assert.equal(envelope.assessment, "unavailable");
  assert.equal(envelope.watch.done, false);
});

test("zero timeout with an unread snapshot stays unavailable and never waiting", async () => {
  const h = harness();
  h.state.respond = () => ({ status: 403, body: {} });
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 }), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.status, "failed");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    assert.deepEqual(err.lastEnvelope.issues, []);
    return true;
  });
});

test("zero timeout transport error on an unread snapshot stays unavailable and never waiting", async () => {
  const h = harness();
  h.options.fetch = async () => { throw new Error("network unavailable"); };
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 }), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.status, "failed");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    return true;
  });
});

for (const state of ["queued", "running", "waiting", null] as const) {
  test(`zero timeout assesses ${state ?? "quiet"} queue as ${state ? "in_progress" : "waiting"}`, async () => {
    const h = harness(stack(), state ? [bounce({ state })] : []);
    const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 0 });
    assert.equal(result.status, state ? "in_progress" : "waiting");
    assert.equal(result.assessment, "available");
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls.every(call => !call.route.includes("&wait=")));
    assert.deepEqual(h.sleeps, []);
  });
}

test("deadline before the first snapshot stays unavailable and never waiting", async () => {
  const h = harness();
  let time = 0;
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, now: () => time++ * 4000 }), (err: unknown) => {
    assert.ok(err instanceof StackWatchTimeoutError);
    assert.equal(err.lastEnvelope.status, "failed");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    return true;
  });
  assert.equal(h.calls.length, 0);
});

test("degraded mid-wait snapshot invalidates the previous assessment", async () => {
  const h = harness(stack([
    layer(),
    layer({ prNumber: 43, position: 1, ciStatus: "failure", ...cyclonePatching }),
  ]));
  h.state.respond = (route) => route.includes("&wait=")
    ? { status: 200, body: {} }
    : undefined;
  await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.status, "failed");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    assert.deepEqual(err.lastEnvelope.issues.map((issue) => issue.prNumber), [43]);
    return true;
  });
});

test("a missing stack clears live work from the last poll", async () => {
  const h = harness(unitStack([
    layer(),
    layer({ prNumber: 43, position: 1, ciStatus: "failure", ...cyclonePatching }),
  ], { state: "landing", landPrNumber: 43, landingBlockReason: "ci_pending: settling idle project checks on abc1234" }),
    [bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: null })]);
  const live = stackBlockers(h.state.stack, h.state.entries);
  assert.deepEqual(live.issues.map((issue) => issue.prNumber), [43]);
  assert.ok(live.currentCandidate);
  assert.ok(live.landGatePending);
  assert.ok(live.queueWait);
  let missing = false;
  h.state.respond = (route) => {
    if (route.includes("&wait=")) missing = true;
    if (missing && route.includes("/enrich")) return { status: 200, body: { stacks: [] } };
    return undefined;
  };
  await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.watch.done, true);
    assert.equal(err.lastEnvelope.watch.reason, "not_found");
    assert.equal(err.lastEnvelope.status, "failed");
    assert.equal(err.lastEnvelope.assessment, "unavailable");
    assert.equal(err.lastEnvelope.blocker, null);
    assert.deepEqual(err.lastEnvelope.issues, []);
    assert.deepEqual(err.lastEnvelope.busy, []);
    assert.equal(err.lastEnvelope.prNumber, null);
    assert.equal(err.lastEnvelope.headSha, null);
    assert.equal(err.lastEnvelope.agents, null);
    assert.equal(err.lastEnvelope.currentCandidate, null);
    assert.equal(err.lastEnvelope.landGatePending, null);
    assert.equal(err.lastEnvelope.queueWait, null);
    return true;
  });
});

const QUEUE_HEAD = "c".repeat(40);

function ignoredAuthorSkipAtQueueHead(hold: "verifying" | "building" | "landing", overrides: Partial<StackLayerDto> = {}): StackLayerDto {
  return layer({
    headSha: QUEUE_HEAD, mergeableHeadSha: QUEUE_HEAD, queueHead: { headSha: QUEUE_HEAD, hold }, vortexStatus: "skipped",
    vortexReview: { status: "skipped", skip_reason: "ignored_author", pass: 1, head_sha: QUEUE_HEAD, phase: null, started_at: null,
      stoppable: false, source: "pr_reviews" },
    ...overrides,
  });
}

test("#9579: the watch waits through the land commit the merge queue pushes, until the landed stack is gone", async () => {
  const h = harness(stack(), [bounce({ state: "running", bounceDetail: null, finishedAt: null, verifyHeadSha: HEAD, claimedAt: null })]);
  let stackReads = 0;
  h.state.respond = (route) => {
    if (!route.includes("/enrich")) return undefined;
    stackReads += 1;
    if (stackReads === 2) h.state.stack = stack([ignoredAuthorSkipAtQueueHead("landing")]);
    return stackReads === 3 ? { status: 200, body: { stacks: [] } } : undefined;
  };
  await assert.rejects(pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 45_000 }), (err: unknown) => {
    assert.ok(err instanceof StackWatchError);
    assert.equal(err.lastEnvelope.watch.done, true);
    assert.equal(err.lastEnvelope.watch.reason, "not_found");
    return true;
  });
  assert.deepEqual(h.ticks.map((tick) => [tick.status, tick.headSha, tick.blocker, tick.repair, tick.queueWait?.headSha]),
    [["in_progress", QUEUE_HEAD, null, null, QUEUE_HEAD]]);
});

for (const [hold, entry] of [
  ["verifying", { verifyHeadSha: QUEUE_HEAD, waitReason: 'ci_pending: check "CI scope" and 2 more still queued' }],
  ["building", { verifyHeadSha: null, waitReason: "updating #42 from main" }],
] as const) {
  test(`#9579: the watch keeps waiting at the head the queue's update from main pushed, ${hold} under a waiting entry (#9573)`, async () => {
    const h = harness(
      stack([ignoredAuthorSkipAtQueueHead(hold, { ciStatus: "pending", checks: { total: 3, success: 0, pending: 3, failure: 0, failingName: null } })]),
      [bounce({ state: "waiting", bounceDetail: null, finishedAt: null, claimedAt: new Date().toISOString(), ...entry })],
    );
    await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => {
      assert.ok(err instanceof StackWatchTimeoutError);
      assert.equal(err.lastEnvelope.status, "in_progress");
      assert.equal(err.lastEnvelope.blocker, null);
      assert.equal(err.lastEnvelope.repair, null);
      assert.equal(err.lastEnvelope.headSha, QUEUE_HEAD);
      assert.equal(err.lastEnvelope.queueWait?.headSha, QUEUE_HEAD);
      assert.equal(err.lastEnvelope.queueWait?.waitReason, entry.waitReason);
      return true;
    });
  });
}

test("#9579: the same skipped head is attention once the stack has no live merge queue entry", async () => {
  for (const hold of ["verifying", "building", "landing"] as const) {
    const h = harness(stack([ignoredAuthorSkipAtQueueHead(hold)]), [bounce({ bounceDetail: { kind: "head_moved", headSha: QUEUE_HEAD } })]);
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention", hold);
    assert.equal(result.headSha, QUEUE_HEAD, hold);
    assert.equal(result.repair?.kind, "vortex_skipped", hold);
  }
});

test("live queue timeout retains in_progress and upstack issues", async () => {
  const h = harness(stack([layer(), layer({ prNumber: 43, position: 1, ciStatus: "failure", ...cyclonePatching })]), [bounce({ state: "running" })]);
  await assert.rejects(pollStackWatch(cfg, "stack", h.options), (err: unknown) => {
    assert.ok(err instanceof StackWatchTimeoutError);
    assert.equal(err.lastEnvelope.status, "in_progress");
    assert.deepEqual(err.lastEnvelope.issues.map(issue => issue.prNumber), [43]);
    return true;
  });
});

test("recoverable bounce cannot suppress another PR sharing its SHA", async () => {
  const h = harness(stack([layer({ ciStatus: "failure" }), layer({ prNumber: 43, position: 1 })]),
    [bounce({ bounceDetail: { kind: "head_moved", headSha: HEAD, prNumber: 43 } })]);
  assert.equal((await pollStackWatch(cfg, "stack", h.options)).blocker, "CI failed");
});

async function heldInProgress(options: PollStackWatchOptions): Promise<StackWatchEnvelope> {
  try { await pollStackWatch(cfg, "stack", options); }
  catch (err) {
    assert.ok(err instanceof StackWatchTimeoutError);
    assert.equal(err.lastEnvelope.status, "in_progress");
    return err.lastEnvelope;
  }
  assert.fail("Expected in_progress timeout");
}

const redCi = { ciStatus: "failure" as const, checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } };
const reviewing = (head: string) => ({
  status: "reviewing" as const, skip_reason: null, pass: 2, head_sha: head, phase: null,
  started_at: null, stoppable: true, source: "pr_reviews" as const,
});
const done = (head: string) => ({ ...reviewing(head), status: "done" as const, stoppable: false });

test("CI red while Cyclone patches is in_progress naming the busy agent, never attention", async () => {
  const h = harness(stack([layer({ ...redCi, cycloneStatus: "patching",
    agentRuns: [{ agent: "cyclone", status: "patching", sha: NEXT }] })]));
  const result = await heldInProgress(h.options);
  assert.equal(result.blocker, null);
  assert.equal(result.prNumber, 42);
  assert.equal(result.headSha, HEAD);
  assert.deepEqual(result.busy, [{ prNumber: 42, headSha: HEAD, agent: "cyclone", blocker: "CI failed — lint" }]);
  assert.equal(result.agents?.cycloneStatus, "patching");
  assert.deepEqual(result.agents?.busy, { vortex: false, cyclone: true });
});

test("CI red while Vortex reviews the current head is in_progress", async () => {
  const h = harness(stack([layer({ ...redCi, vortexStatus: "reviewing", vortexReview: reviewing(HEAD),
    agentRuns: [{ agent: "vortex", status: "reviewing", sha: HEAD }] })]));
  const result = await heldInProgress(h.options);
  assert.deepEqual(result.busy.map((entry) => entry.agent), ["vortex"]);
  assert.deepEqual(result.agents?.vortexReview, { status: "reviewing", headSha: HEAD, pass: 2 });
});

test("a Vortex run with an unknown SHA does not hold a CI blocker", async () => {
  const h = harness(stack([layer({ ...redCi, vortexStatus: "reviewing",
    agentRuns: [{ agent: "vortex", status: "reviewing", sha: null }] })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "CI failed — lint");
  assert.deepEqual(result.busy, []);
});

test("Vortex still reviewing an older head does not hold attention on the current head", async () => {
  const h = harness(stack([layer({ ...redCi, vortexStatus: "reviewing", vortexReview: done(HEAD),
    agentRuns: [{ agent: "vortex", status: "reviewing", sha: NEXT }] })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "CI failed — lint");
  assert.deepEqual(result.busy, []);
  assert.deepEqual(result.agents?.busy, { vortex: false, cyclone: false });
});

test("finished agent runs and resting statuses leave attention", async () => {
  const h = harness(stack([layer({ ...redCi, vortexStatus: "findings", cycloneStatus: "awaiting_fix", vortexReview: done(HEAD),
    agentRuns: [
      { agent: "vortex", status: "reviewing", sha: HEAD, finishedAt: "2026-01-01T00:00:00Z" },
      { agent: "cyclone", status: "patching", sha: HEAD, finishedAt: "2026-01-01T00:00:00Z" },
    ] })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
});

test("seam_pending, a legacy queued rollup, and a stale or untimed queued dispatch never hold attention", async () => {
  const queuedView = { ...reviewing(HEAD), status: "queued" as const, stoppable: false };
  for (const extra of [
    { vortexStatus: "seam_pending" as const, agentRuns: [] },
    { vortexStatus: "seam_pending" as const },
    { vortexStatus: "queued" as const },
    { vortexStatus: "queued" as const, vortexReview: queuedView,
      agentRuns: [{ agent: "vortex" as const, status: "queued", sha: HEAD, startedAt: new Date(Date.now() - 16 * 60_000).toISOString() }] },
    { vortexStatus: "queued" as const, vortexReview: queuedView,
      agentRuns: [{ agent: "vortex" as const, status: "queued", sha: null }] },
  ]) {
    const h = harness(stack([layer({ ...redCi, ...extra })]));
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention", JSON.stringify(extra));
  }
});

test("a fresh queued Vortex dispatch on the current head holds attention", async () => {
  const h = harness(stack([layer({ ...redCi, vortexStatus: "queued",
    agentRuns: [{ agent: "vortex", status: "queued", sha: HEAD, startedAt: new Date(Date.now() - 60_000).toISOString() }] })]));
  const result = await heldInProgress(h.options);
  assert.deepEqual(result.busy.map((entry) => entry.agent), ["vortex"]);
});

test("the server agentsBusy field is authoritative over the client fallback", async () => {
  const claimed = harness(stack([layer({ ...redCi, agentsBusy: { vortex: false, cyclone: true, headSha: HEAD } })]));
  const held = await heldInProgress(claimed.options);
  assert.deepEqual(held.busy.map((entry) => entry.agent), ["cyclone"]);
  const idle = harness(stack([layer({ ...redCi, cycloneStatus: "patching", agentsBusy: { vortex: false, cyclone: false, headSha: HEAD } })]));
  assert.equal((await pollStackWatch(cfg, "stack", idle.options)).status, "attention");
});

test("a held bounce wakes within one busy recheck once the agent finishes, then stamps the cursor", async () => {
  const h = harness(stack([layer({ cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: HEAD }] })]), [bounce()]);
  const waits: string[] = [];
  h.state.respond = (route) => {
    if (!route.includes("/queue")) return undefined;
    const wait = new URL(route, "https://local").searchParams.get("wait");
    if (wait !== null) {
      waits.push(wait);
      h.state.advance(Number(wait) * 1000);
      h.state.stack = stack([layer({ cycloneStatus: null, agentRuns: [] })]);
    }
    return { status: 200, body: { entries: [bounce()], fingerprint: "fp-bounce" } };
  };
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 45_000 });
  assert.deepEqual(waits, ["15"]);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "CI failed — lint");
  assert.deepEqual(result.busy, []);
  assert.deepEqual(result.cursor, {
    stackId: "stack", enrolledHeadSha: HEAD, bounceId: "bounce", afterFinishedAt: "2026-01-01T00:01:00Z",
  });
});

test("a busy hold never stamps the bounce into the cursor", async () => {
  const h = harness(stack([layer({ cycloneStatus: "patching" })]), [bounce()]);
  const result = await heldInProgress(h.options);
  assert.deepEqual(result.cursor, { stackId: "stack", enrolledHeadSha: HEAD });
  assert.deepEqual(result.busy.map((entry) => entry.blocker), ["CI failed — lint"]);
});

const dirtyMain = { mergeable: false, mergeableState: "dirty" };
const vortexBusy = { vortexStatus: "reviewing" as const, vortexReview: reviewing(HEAD),
  agentRuns: [{ agent: "vortex" as const, status: "reviewing", sha: HEAD }] };
const cycloneBusy = { cycloneStatus: "patching" as const, agentRuns: [{ agent: "cyclone" as const, status: "patching", sha: HEAD }] };

test("a merge conflict while Cyclone pushes and Vortex reviews waits only on Cyclone", async () => {
  const h = harness(stack([layer({ ...dirtyMain, ...vortexBusy, cycloneStatus: "patching",
    agentRuns: [...vortexBusy.agentRuns, { agent: "cyclone", status: "patching", sha: HEAD }] })]));
  const result = await heldInProgress(h.options);
  assert.equal(result.blocker, "Merge conflicts vs main");
  assert.equal(result.actAfter, "agents_idle");
  assert.deepEqual(result.waitingOn, ["cyclone"]);
  assert.deepEqual(result.busy, [{ prNumber: 42, headSha: HEAD, agent: "cyclone", blocker: "Merge conflicts vs main" }]);
  assert.equal(result.repair?.kind, "merge_conflict");
  assert.equal(result.watch.done, false);
});

test("restack conflicts, a failed restack and Draft are named while Cyclone patches", async () => {
  const cases: [Partial<StackLayerDto>, string][] = [
    [{ state: "conflict" }, "Conflict"],
    [{ restackError: { kind: "rebase_conflict", detail: "conflict in a.ts", headSha: HEAD, attemptedAt: "2026-01-01T00:00:00Z", attempts: 1, backupRef: null } }, "Conflict"],
    [{ restackError: { kind: "push_failed", detail: "stale info", headSha: HEAD, attemptedAt: "2026-01-01T00:00:00Z", attempts: 3, backupRef: null } }, "Restack failed"],
    [{ draft: true }, "Draft PR"],
  ];
  for (const [extra, blocker] of cases) {
    const h = harness(stack([layer({ ...extra, cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: HEAD }] })]));
    const result = await heldInProgress(h.options);
    assert.equal(result.blocker, blocker, JSON.stringify(extra));
    assert.equal(result.actAfter, "agents_idle");
    assert.deepEqual(result.waitingOn, ["cyclone"]);
  }
});

test("Restack failed carries a merge-the-parent repair for each hard restack kind", async () => {
  for (const kind of ["checkout_failed", "head_unresolved", "retarget_failed"] as const) {
    const h = harness(stack([
      layer({ state: "needs_restack",
        restackError: { kind, detail: "boom", headSha: HEAD, attemptedAt: "", attempts: 1, backupRef: null } }),
    ]));
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.blocker, "Restack failed", kind);
    assert.equal(result.repair?.kind, "restack_failed", kind);
    assert.equal(result.repair?.kind === "restack_failed" ? result.repair.restackKind : null, kind);
    assert.match(result.repair?.steps ?? "", /git merge origin\/main/);
  }
});

test("a retryable push failure at attempt 1 or 2 is not a hard block", async () => {
  for (const attempts of [1, 2]) {
    const h = harness(stack([layer({ state: "needs_restack", restackError: {
      kind: "push_failed", detail: "force-push failed: ! [remote rejected] b -> b (failure)",
      headSha: HEAD, attemptedAt: "", attempts, backupRef: null,
    } })]));
    await assert.rejects(
      pollStackWatch(cfg, "stack", h.options),
      (err: unknown) => err instanceof StackWatchTimeoutError && err.lastEnvelope.blocker === null,
      String(attempts),
    );
  }
});

test("blockers the agents can clear keep the silent hold", async () => {
  const h = harness(stack([layer({ ...redCi, ...vortexBusy })]));
  const result = await heldInProgress(h.options);
  assert.equal(result.blocker, null);
  assert.equal(result.actAfter, null);
  assert.deepEqual(result.waitingOn, []);
  assert.deepEqual(result.issues, []);
  assert.equal(result.repair, null);
});

test("a named merge conflict flips to attention on the first idle snapshot", async () => {
  const h = harness(stack([layer({ ...dirtyMain, ...vortexBusy })]));
  const ticks: StackWatchEnvelope[] = [];
  h.state.respond = (route) => {
    if (!route.includes("/queue")) return undefined;
    const wait = new URL(route, "https://local").searchParams.get("wait");
    if (wait !== null) {
      h.state.advance(Number(wait) * 1000);
      h.state.stack = stack([layer({ ...dirtyMain, vortexStatus: "findings", vortexReview: done(HEAD), agentRuns: [] })]);
    }
    return { status: 200, body: { entries: [], fingerprint: "fp" } };
  };
  const result = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 45_000, onTick: (tick) => ticks.push(tick) });
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Merge conflicts vs main");
  assert.equal(result.actAfter, null);
  assert.deepEqual(result.waitingOn, []);
  assert.deepEqual(result.issues, []);
  assert.equal(result.repair?.kind, "merge_conflict");
});

type UnitMember = NonNullable<StackDto["unit"]>["members"][number];
function seamUnit(target: StackDto, seamState: string, seamReviewedSha: string | null,
  promoted: UnitMember[] = [{ prNumber: 41, promotedHeadSha: "promoted", promotedAt: "2026-09-27T00:28:09Z", seamState: "none", seamReviewedSha: null } as UnitMember]): StackDto {
  target.unit = {
    id: "unit", uNumber: 77, state: "growing", branch: "unit", landTarget: "main", landPrNumber: 50,
    landingBlockReason: null, landPr: null,
    members: [...promoted, { prNumber: 42, promotedHeadSha: null, promotedAt: "2026-09-27T00:28:21Z", seamState, seamReviewedSha } as UnitMember],
  };
  return target;
}

const quotaSkipped = { status: "skipped", skip_reason: "quota_exceeded", pass: 1, head_sha: HEAD, phase: null,
  started_at: null, stoppable: false, source: "pr_reviews" } as const;

test("seam and quota states no agent is working are attention on the member", async () => {
  const rows: [StackDto, string, string | null][] = [
    [seamUnit(stack(), "failed", NEXT), "Seam review failed", null],
    [seamUnit(stack(), "findings", NEXT), "Seam verdict is for an older head, no review running", "seam_review_stuck"],
    [seamUnit(stack(), "reviewing", NEXT), "Seam review stuck in reviewing, no review running", "seam_review_stuck"],
    [seamUnit(stack(), "pending_rereview", NEXT), "Seam re-review pending, no review running", "seam_review_stuck"],
    [seamUnit(stack(), "pending", null), "Seam review pending, no review running", null],
    [stack([layer({ vortexStatus: "skipped", vortexReview: quotaSkipped })]), "Review skipped, out of review quota", null],
  ];
  for (const [target, blocker, repair] of rows) {
    const result = await pollStackWatch(cfg, "stack", harness(target).options);
    assert.equal(result.status, "attention", blocker);
    assert.equal(result.blocker, blocker);
    assert.equal(result.prNumber, 42, blocker);
    assert.equal(result.headSha, HEAD, blocker);
    if (repair) assert.equal(result.repair?.kind, repair, blocker);
  }
});

test("seam findings while Vortex re-reviews the seam hold as in_progress", async () => {
  const h = harness(seamUnit(stack([layer({ vortexStatus: "reviewing",
    agentRuns: [{ agent: "vortex", status: "reviewing", sha: HEAD }] })]), "findings", HEAD));
  const result = await heldInProgress(h.options);
  assert.equal(result.blocker, null);
  assert.deepEqual(result.busy, [{ prNumber: 42, headSha: HEAD, agent: "vortex", blocker: "Seam findings" }]);
});

test("a live seam finding outranks a seam_findings bounce without stamping the cursor", async () => {
  const entry = bounce({ bounceDetail: { kind: "seam_findings", headSha: HEAD, prNumber: 42 } });
  const h = harness(seamUnit(stack(), "findings", HEAD), [entry]);
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.blocker, "Seam findings");
  assert.deepEqual(result.cursor, { stackId: "stack", enrolledHeadSha: HEAD });
});

function unitStack(layers: StackLayerDto[], unit: Partial<NonNullable<StackDto["unit"]>> = {}): StackDto {
  return {
    ...stack(layers), trunkBranch: "mg-stack-79",
    unit: {
      id: "unit", uNumber: 79, state: "growing", branch: "mg-stack-79", landTarget: "main", members: [],
      landPrNumber: null, landingBlockReason: null, landPr: null, ...unit,
    },
  };
}

test("restack conflict on layer 3 after layer 2 merged into mg-stack-79 repairs against the unit, never mg-park-*", async () => {
  const conflicted = layer({
    branch: "feat/c", parentBranch: "mg-park-79-g1", prNumber: 2858, position: 3, state: "conflict",
    conflictDetail: "conflict in api/src/a.ts, api/src/b.ts",
    restackError: { kind: "rebase_conflict", detail: "conflict in api/src/a.ts, api/src/b.ts", headSha: HEAD,
      attemptedAt: "2026-09-27T00:00:00Z", attempts: 1, backupRef: null, from: { branch: "mg-stack-79", oldSha: NEXT } },
  });
  const h = harness(unitStack([
    layer({ branch: "feat/a", parentBranch: "mg-stack-79", prNumber: 2856, position: 1, state: "merged" }),
    layer({ branch: "feat/b", parentBranch: "feat/a", prNumber: 2857, position: 2, state: "merged" }),
    conflicted,
  ]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.deepEqual(result.repair, {
    kind: "restack_conflict", prNumber: 2858, headSha: HEAD, branch: "feat/c", liveParent: "mg-stack-79",
    files: ["api/src/a.ts", "api/src/b.ts"], steps: conflictRepairSteps("feat/c", "mg-stack-79"),
    note: "Cyclone will not resolve this conflict by itself: auto-resolve conflicts is off for the account and this stack does not turn it on.",
  });
  assert.match(result.repair!.kind === "restack_conflict" ? result.repair!.steps : "", /git merge origin\/mg-stack-79/);
  assert.equal(result.watch.done, false);
});

test("a verdict at the current head that is not bound to the base is a pending issue, not silence", async () => {
  const pending = layer({ mergeable: null, mergeableState: "pending", mergeableHeadSha: HEAD });
  const live = stackBlockers(stack([pending]));
  assert.equal(live.attention, null);
  assert.deepEqual(live.issues, [{ prNumber: 42, headSha: HEAD, blocker: "Merge state unknown vs main", bounceKind: null }]);
  assert.match(stackBlockersSummary(live.attention, live.issues), /issues: #42 Merge state unknown vs main/);

  const envelope = await pollStackWatch(cfg, "stack", { ...harness(stack([pending])).options, timeoutMs: 0 });
  assert.equal(envelope.status, "waiting");
  assert.equal(envelope.issues.length, 1);
  assert.equal(envelope.issues[0]!.blocker, "Merge state unknown vs main");

  for (const quiet of [
    layer({ mergeable: null, mergeableState: null, mergeableHeadSha: HEAD }),
    layer({ mergeable: null, mergeableState: "pending", mergeableHeadSha: NEXT }),
    layer({ mergeable: null, mergeableState: "pending", mergeableHeadSha: HEAD, parentBranch: "mg-park-3" }),
  ]) {
    assert.deepEqual(stackBlockers(stack([quiet])).issues, [], JSON.stringify(quiet));
  }

  const promoted = layer({ branch: "feat/a", prNumber: 1, position: 1, mergeable: null, mergeableState: "pending", mergeableHeadSha: HEAD });
  const next = layer({ branch: "feat/b", parentBranch: "feat/a", prNumber: 2, position: 2 });
  const above = unitStack([promoted, next], { members: [{ prNumber: 1, branch: "feat/a", position: 1, seamState: "approved",
    seamReviewedSha: HEAD, promotedHeadSha: HEAD, promotedAt: "2026-01-01T00:00:00Z" }] as never });
  assert.equal(stackBlockers(above).currentCandidate?.prNumber, 2);
  assert.deepEqual(stackBlockers(above).issues, []);
});

for (const reason of ["ci_pending", "ci_cancelled", "some_new_gate_running"]) {
  test(`land gate ${reason} is a wait, not attention`, async () => {
    const land = layer({ branch: "mg-land-79", parentBranch: "main", prNumber: 2874, position: 1 });
    const h = harness(unitStack([land], { state: "landing", landPrNumber: 2874,
      landingBlockReason: `landing blocked: ${reason} on land PR #2874` }));
    h.options.timeoutMs = 0;
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "in_progress");
    assert.equal(result.blocker, null);
    assert.deepEqual(result.landGatePending, { prNumber: 2874, headSha: HEAD, reason: `landing blocked: ${reason} on land PR #2874` });
    assert.equal(result.repair, null);
    assert.equal(result.watch.done, false);
  });
}

test("a land PR with a Vortex Blocker that Cyclone left for a person is attention at once", async () => {
  for (const reason of ["hold", "left_for_human", "failed"]) {
    const land = layer({
      branch: "mg-land-79", parentBranch: "main", prNumber: 2874, position: 1,
      vortexStatus: "findings", reviewStatus: "changes_requested", vortexReview: done(HEAD),
      cycloneHandoff: { headSha: HEAD, reason, at: null },
    });
    const h = harness(unitStack([land], { state: "growing", landPrNumber: 2874 }));
    h.options.timeoutMs = 0;
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention", reason);
    assert.equal(result.blocker, "Vortex findings need a person", reason);
    assert.equal(result.prNumber, 2874, reason);
    assert.equal(result.repair?.kind, "vortex_findings", reason);
  }
});

test("a land PR whose Important findings Cyclone held is attention at once", async () => {
  const land = layer({
    branch: "mg-land-79", parentBranch: "main", prNumber: 2874, position: 1,
    vortexStatus: "findings", reviewStatus: "reviewed", vortexReview: done(HEAD),
    cycloneHandoff: { headSha: HEAD, reason: "failed", at: null },
  });
  const h = harness(unitStack([land], { state: "growing", landPrNumber: 2874 }));
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Vortex findings need a person");
});

test("a failed land gate is still attention", async () => {
  const land = layer({ branch: "mg-land-79", parentBranch: "main", prNumber: 2874, position: 1 });
  const h = harness(unitStack([land], { state: "landing", landPrNumber: 2874,
    landingBlockReason: "landing blocked: ci_failure on land PR #2874" }));
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.landGatePending, null);
  assert.equal(landGateIsPending("landing blocked: ci_failure on land PR #1"), false);
  assert.equal(landGateIsPending("ci_pending: settling idle project checks on abc1234"), true);
  assert.equal(landGateIsPending("landing blocked: ci_cancelled on land PR #1: unit"), true);
});

test("a stack whose land PR is gone is attention with a land_pr_unavailable repair, not a wait forever", async () => {
  const merged = layer({ state: "merged", prNumber: 42, position: 1 });
  const closedLand = layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 2, state: "closed" });
  const reason = "landing blocked: land_pr_unavailable: Validation Failed: head invalid";
  const gone = unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: closedLand, landingBlockReason: reason });
  assert.equal(stackTerminalReason(gone), null);
  const h = harness(gone);
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker,
    "No open land PR for mg-stack-79 — every layer is merged into it, but it cannot land in main without one");
  assert.equal(result.prNumber, 2874);
  assert.equal(result.headSha, HEAD);
  assert.equal(result.watch.done, false);
  assert.equal(result.repair?.kind, "land_pr_unavailable");
  assert.equal(result.repair?.kind === "land_pr_unavailable" ? result.repair.detail : null, "Validation Failed: head invalid");
  assert.equal(result.repair?.branch, "mg-stack-79");
  assert.match(result.repair?.steps ?? "", /git ls-remote origin refs\/heads\/mg-stack-79/);
  assert.match(result.repair?.steps ?? "", /gh pr view 2874 --repo owner\/repo --json headRefOid,state/);
  assert.match(result.repair?.steps ?? "", /or close the stack if the work is no longer wanted/);

  const alsoStored = stackBlockers({
    ...gone,
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "land_pr_unavailable", prNumber: null, headSha: null, since: new Date(0).toISOString(), attempts: null, detail: null },
  }, [], {}, 50 * 60_000);
  assert.equal(alsoStored.attention?.blocker, result.blocker);
  assert.equal(alsoStored.repair?.kind, "land_pr_unavailable");
  assert.deepEqual(alsoStored.issues, []);

  const neverOpened = stackBlockers(unitStack([merged], { state: "growing", landingBlockReason: reason }));
  assert.equal(neverOpened.attention?.prNumber, 42);
  assert.equal(neverOpened.attention?.headSha, null);
  assert.equal(neverOpened.repair?.kind, "land_pr_unavailable");
  assert.match(neverOpened.repair?.steps ?? "", /git push origin <sha>:refs\/heads\/mg-stack-79/);
});

const OLD_SERVER_LAND = () => layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 1 });

test("an unrecognised land gate is attention with the server's text and no repair", async () => {
  const reason = "landing blocked: some_new_gate on land PR #2874";
  const h = harness(unitStack([OLD_SERVER_LAND()], { state: "landing", landPrNumber: 2874, landingBlockReason: reason }));
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, reason);
  assert.equal(result.prNumber, 2874);
  assert.equal(result.repair, null);
  assert.equal(result.landGatePending, null);
  assert.equal(result.watch.done, false);
});

test("an unknown queue bounce kind is attention with the stored bounce reason and no repair", async () => {
  const kind = "some_new_bounce";
  const entry = bounce({ bounceReason: kind, bounceDetail: { kind: kind as string as MergeQueueBounceKind, headSha: HEAD, prNumber: 2874, message: "landing blocked: some_new_gate on land PR #2874" } });
  const h = harness(unitStack([OLD_SERVER_LAND()], { state: "landing", landPrNumber: 2874 }), [entry]);
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.bounceKind, kind);
  assert.equal(result.blocker, kind);
  assert.equal(result.repair, null);
  assert.equal(result.watch.done, false);
});

test("a land unit payload with a pending, clear and failed land gate is read without a crash", async () => {
  const base = unitStack([OLD_SERVER_LAND()], { state: "landing", landPrNumber: 2874,
    landingBlockReason: "landing blocked: ci_pending on land PR #2874" });
  const bareUnit = base.unit!;
  const h = harness({ ...base, unit: bareUnit as NonNullable<StackDto["unit"]> });
  h.options.timeoutMs = 0;
  const waitingResult = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(waitingResult.status, "in_progress");
  assert.equal(waitingResult.blocker, null);
  const clear = stackBlockers({ ...base, unit: { ...bareUnit, landingBlockReason: null } as NonNullable<StackDto["unit"]> });
  assert.equal(clear.attention, null);
  assert.deepEqual(clear.issues, []);
  const blocked = stackBlockers({ ...base,
    unit: { ...bareUnit, landingBlockReason: "landing blocked: ci_failure on land PR #2874" } as NonNullable<StackDto["unit"]> });
  assert.equal(blocked.attention?.blocker, "landing blocked: ci_failure on land PR #2874");
});

test("a stack that lands mid-wait ends the wait with watch done instead of timing out", async () => {
  const h = harness();
  let reads = 0;
  h.state.respond = (route) => route.includes("/enrich") && ++reads > 1
    ? { status: 200, body: { stacks: [stack([layer({ state: "merged" })])] } }
    : undefined;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "landed");
  assert.deepEqual({ done: result.watch.done, reason: result.watch.reason }, { done: true, reason: "landed" });
});

test("an archived stack and a vanished stack both end the watch", async () => {
  const archived = await pollStackWatch(cfg, "stack", harness({ ...stack(), archivedAt: "2026-09-28T00:00:00Z" }).options);
  assert.equal(archived.watch.reason, "archived");
  assert.equal(archived.watch.done, true);
  const h = harness();
  h.state.respond = (route) => route.includes("/enrich") ? { status: 200, body: { stacks: [] } } : undefined;
  await assert.rejects(() => pollStackWatch(cfg, "stack", h.options), (err: unknown) =>
    err instanceof StackWatchError && err.message === "Stack not found or not owned by the current user" &&
    err.lastEnvelope.status === "failed" && err.lastEnvelope.watch.done && err.lastEnvelope.watch.reason === "not_found");
  const invalid = harness();
  invalid.state.respond = (route) => route.includes("/enrich") ? { status: 200, body: { nope: true } } : undefined;
  await assert.rejects(() => pollStackWatch(cfg, "stack", invalid.options), (err: unknown) =>
    err instanceof StackWatchError && !err.lastEnvelope.watch.done && err.lastEnvelope.watch.reason === "failed");
});

test("timeouts and ticks carry a not-done watch with the fixed cursor", async () => {
  const h = harness();
  const last = await timedOut(h.options);
  assert.equal(last.watch.done, false);
  assert.deepEqual(last.watch.next?.args, { stack_id: "stack", enrolled_head_sha: HEAD, timeout_s: 45 });
  assert.ok(h.ticks.length > 0 && h.ticks.every((tick) => tick.watch && !tick.watch.done));
});

test("attention tells the agent to fix the PR before calling stack_wait again", async () => {
  const h = harness(stack([layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.watch.reason, "attention");
  assert.ok(result.watch.message.startsWith(STACK_WATCH_NOT_DONE_SENTENCE));
  assert.match(result.watch.message, /First fix #42 \(CI failed — lint\); repair, when present, names the fix/);
  assert.match(result.watch.message, /enrolled_head_sha set to the SHA you pushed/);
});

function disarmedStack(autoEnqueueWhenReady: boolean | undefined) {
  return { ...stack(), ...(autoEnqueueWhenReady === undefined ? {} : { autoEnqueueWhenReady }) };
}
function disarmingBounce(overrides: Partial<MergeQueueEntryDto> = {}) {
  return bounce({
    bounceReason: "merge_failed",
    bounceDetail: { kind: "merge_failed", prNumber: 42, headSha: NEXT, message: "merge-tree conflict at update-branch" },
    ...overrides,
  });
}

test("Auto land off after a merge_failed bounce returns attention with the bounce and a re-arm repair", async () => {
  const entry = disarmingBounce();
  const h = harness(disarmedStack(false), [entry]);
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Auto land off after merge_failed bounce");
  assert.equal(result.bounceKind, "merge_failed");
  assert.equal(result.prNumber, 42);
  assert.deepEqual(result.issues.map((issue) => [issue.prNumber, issue.blocker]),
    [[42, "merge failed — merge-tree conflict at update-branch"]]);
  assert.equal(result.repair?.kind, "auto_land_off");
  assert.match(result.repair?.steps ?? "", new RegExp(`mg stack set ${stack().id} --auto-land on`));
  assert.equal(result.cursor.bounceId, entry.id);
});

test("Auto land off with no disarming bounce keeps waiting", async () => {
  for (const entries of [[], [disarmingBounce({ bounceDetail: { kind: "ci_failure", headSha: NEXT } })],
    ]) {
    const result = await timedOut(harness(disarmedStack(false), entries).options);
    assert.equal(result.blocker, null);
    assert.deepEqual(result.issues, []);
  }
});

test("a disarming bounce with Auto land re-armed keeps waiting", async () => {
  for (const armed of [true, undefined]) {
    const result = await timedOut(harness(disarmedStack(armed), [disarmingBounce()]).options);
    assert.equal(result.blocker, null);
    assert.deepEqual(result.issues, []);
  }
});

test("an abandoned unit remains named while Vortex reviews its bottom PR", async () => {
  const h = harness(unitStack([layer({ ...vortexBusy })], { state: "abandoned" }));
  const result = await heldInProgress(h.options);
  assert.equal(result.blocker, "Review unit abandoned: based on main");
  assert.equal(result.prNumber, 42);
  assert.equal(result.actAfter, "agents_idle");
  assert.deepEqual(result.waitingOn, ["vortex"]);
  assert.equal(result.repair?.kind, "unit_abandoned");
});

const MINUTE = 60_000;

function waiting(
  reason: string,
  overrides: Partial<NonNullable<StackDto["autoLandWait"]>> = {},
  layers = [layer()],
): StackDto {
  return {
    ...stack(layers),
    autoEnqueueWhenReady: true,
    autoLandWait: { reason, prNumber: 42, headSha: HEAD, since: new Date(0).toISOString(), attempts: null, detail: null, ...overrides },
  };
}

test("Auto land waiting 45 minutes is attention in plain words with a repair", async () => {
  const h = harness(waiting("stack_dirty"));
  h.options.now = () => 50 * MINUTE;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Auto land has waited 50m: this layer is not clean (it has a conflict or needs a restack)");
  assert.equal(result.prNumber, 42);
  assert.equal(result.repair?.kind, "auto_land_waiting");
  assert.match(result.repair?.steps ?? "", /Run mg stack status stack and read what it shows for #42/);
});

test("an unreadable CI wait with a refused read is attention at once and names the missing GitHub App permission", async () => {
  for (const [reason, what, permission] of [
    ["check_runs_unreadable", "the check runs", /Checks: read on owner\/repo/],
    ["commit_statuses_unreadable", "the commit statuses", /Commit statuses: read on owner\/repo/],
    ["ci_unreadable", "the check runs and commit statuses", /Checks: read and Commit statuses: read on owner\/repo/],
  ] as const) {
    const h = harness(waiting(reason, { detail: "HTTP 403" }));
    h.options.now = () => MINUTE;
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention", reason);
    assert.equal(result.blocker, `Mergestorm cannot read ${what} on this head (HTTP 403) — Auto land cannot tell whether CI passed`);
    assert.equal(result.repair?.kind, "ci_unreadable", reason);
    assert.match(result.repair?.steps ?? "", permission);
  }
});

test("Auto land's live ci_failure is attention while the ledger shows CI green (#3453)", async () => {
  const h = harness(waiting("ci_failure"));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "CI failed — Auto land reads a failing check on GitHub at this head");
  assert.equal(result.prNumber, 42);
  assert.equal(result.headSha, HEAD);
  assert.equal(result.repair?.kind, "ci_failure");
  assert.match(result.repair?.steps ?? "", /gh run list --branch feature/);
});

const OLDER = "0".repeat(40);
const stalledPatch = (startedMinutesAgo: number, nowMs: number) => changesRequested({
  cycloneStatus: "patching",
  cycloneFindingsTakenAtHead: true,
  agentRuns: [{ agent: "cyclone", status: "patching", sha: OLDER, startedAt: new Date(nowMs - startedMinutesAgo * MINUTE).toISOString() }],
  agentsBusy: undefined,
});

test("the watch returns attention for a stalled Cyclone run instead of staying in_progress", async () => {
  const h = harness(waiting("vortex_not_green", {}, [stalledPatch(90, 0)]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.match(result.blocker ?? "", /^Cyclone stalled: /);
  assert.equal(result.repair?.kind, "cyclone_stalled");
});

const changesRequested = (extra: Partial<StackLayerDto> = {}) => layer({
  vortexStatus: "findings", reviewStatus: "changes_requested", vortexReview: done(HEAD), ...extra,
});

const QUEUE_NOW = Date.parse("2026-01-01T02:00:00Z");
function minutesBefore(minutes: number): string {
  return new Date(QUEUE_NOW - minutes * 60_000).toISOString();
}

test("a live queue entry names its wait reason and how long it has been held", async () => {
  const live = bounce({ state: "waiting", bounceDetail: null, finishedAt: null, waitReason: "CI pending on abc1234 (Tests)",
    claimedAt: minutesBefore(12) });
  const h = harness(stack(), [live]);
  h.options.now = () => QUEUE_NOW;
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "in_progress");
  assert.deepEqual(result.queueWait, {
    prNumber: 42, headSha: HEAD, text: "Merge queue waiting for 12m: CI pending on abc1234 (Tests)",
    since: minutesBefore(12), waitReason: "CI pending on abc1234 (Tests)",
  });
  assert.equal(stackBlockersSummary(null, [], [], null, null, result.queueWait),
    " · queue: #42 Merge queue waiting for 12m: CI pending on abc1234 (Tests)");
});

test("a queued entry with nothing live ahead is a wait for 44 minutes after it was enqueued and attention after 45", async () => {
  const queued = (minutes: number, extra: Partial<MergeQueueEntryDto> = {}) =>
    bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(minutes), ...extra });
  const early = harness(stack(), [queued(44)]);
  early.options.now = () => QUEUE_NOW;
  early.options.timeoutMs = 0;
  const waitingResult = await pollStackWatch(cfg, "stack", early.options);
  assert.equal(waitingResult.status, "in_progress");
  assert.equal(waitingResult.blocker, null);
  assert.equal(waitingResult.queueWait?.text, "Queued 44m in the merge queue, not picked up yet");

  const h = harness(stack(), [queued(50, { claimedAt: minutesBefore(1), waitReason: "main keeps moving" })]);
  h.options.now = () => QUEUE_NOW;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker,
    "Merge queue stuck: Queued 50m in the merge queue, not picked up yet (last note: main keeps moving)");
  assert.equal(result.repair?.kind, "queue_stalled");
  assert.equal(result.repair?.kind === "queue_stalled" ? result.repair.since : null, minutesBefore(50));
  assert.match(result.repair?.steps ?? "", /nothing is working on it or on an entry ahead of it; its last note is: main keeps moving/);
  assert.match(result.repair?.steps ?? "", /do not patch or push for this/);
  assert.match(result.repair?.steps ?? "", /mg queue rm stack, then mg queue add stack/);
});

test("a queued entry waiting its turn in a queue that keeps moving is a wait, not a stall", async () => {
  const note = "held out of batches: touches workflow files; runs alone once the 2 older entries ahead of it have landed or bounced";
  const held = (progressMinutes: number) => bounce({ state: "queued", bounceDetail: null, finishedAt: null,
    enqueuedAt: minutesBefore(67), waitReason: note, repoQueue: { queuedAhead: 2, progressAt: minutesBefore(progressMinutes) } });
  const h = harness(stack(), [held(1)]);
  h.options.now = () => QUEUE_NOW;
  h.options.timeoutMs = 0;
  const moving = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(moving.status, "in_progress");
  assert.equal(moving.blocker, null);
  assert.equal(moving.queueWait?.text,
    `Queued 67m in the merge queue, behind 2 queued entries; the queue last moved 1m ago (last note: ${note})`);

  const idle = stackBlockers(stack(), [held(46)], {}, QUEUE_NOW);
  assert.equal(idle.repair?.kind, "queue_stalled");
  assert.match(idle.attention?.blocker ?? "", /^Merge queue stuck: Queued 67m in the merge queue, behind 2 queued entries; the queue last moved 46m ago/);
  assert.match(idle.repair?.steps ?? "", new RegExp(`the queue last claimed or finished an entry at ${minutesBefore(46)}`));
});

test("a queued entry names the stack ahead of it and keeps waiting while that entry is live", async () => {
  const queued = (claimedMinutes: number) => bounce({ state: "queued", bounceDetail: null, finishedAt: null, position: 1,
    enqueuedAt: minutesBefore(55), aheadInRepo: { stackId: "other-stack", state: "waiting", claimedAt: minutesBefore(claimedMinutes),
      waitReason: "CI pending on def5678" } });
  const fresh = stackBlockers(stack(), [queued(20)], {}, QUEUE_NOW);
  assert.equal(fresh.attention, null);
  assert.equal(fresh.queueWait?.text,
    "Queued 55m behind stack other-stack, which has been waiting in the merge queue for 20m: CI pending on def5678");

  const h = harness(stack(), [queued(46)]);
  h.options.now = () => QUEUE_NOW;
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "in_progress");
  assert.equal(result.blocker, null);
  assert.equal(result.repair, null);
  assert.equal(result.queueWait?.text,
    "Queued 55m behind stack other-stack, which has been waiting in the merge queue for 46m: CI pending on def5678");
});

for (const [skipReason, blocker, step] of [
  ["auto_review_off", "Vortex auto-review is off, so this head was not reviewed", /turning auto-review on \(mg stack set stack --auto-review on, or the account setting in the dashboard\) queues a review of this head by itself\. To review only this head and leave auto-review off, start a review with mergestorm pr [^ ]+\/[^ ]+#42 --start --head [0-9a-f]+ or the MCP tool review_start_pr/],
  ["billing_blocked", "Vortex skipped this head: it could not confirm billing", /check the plan and billing/],
  ["billing_unavailable", "Vortex skipped this head: it could not confirm billing", /Re-run the review: start a review with mergestorm pr [^ ]+\/[^ ]+#42 --start --head [0-9a-f]+ or the MCP tool review_start_pr/],
  ["ignored_author", "Vortex skipped this head: the PR author is on the ignored authors list", /To review this head once, start a review with mergestorm pr [^ ]+\/[^ ]+#42 --start --head [0-9a-f]+ or the MCP tool review_start_pr\. To have this author's PRs reviewed by themselves, tell the human to remove the author from the ignored authors list/],
  ["repo_disabled", "Vortex skipped this head: reviews are turned off for this repository", /starting a review will not run one while the repository is off\. Tell the human to turn the repository on in the Mergestorm dashboard; after that a push or mergestorm pr [^ ]+\/[^ ]+#42 --start --head [0-9a-f]+ runs the review\./],
] as const) {
  test(`a Vortex review skipped for ${skipReason} at the head is attention at once, without Auto land`, async () => {
    const h = harness(stack([layer({ vortexStatus: "skipped", vortexReview: { ...quotaSkipped, skip_reason: skipReason } })]));
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention");
    assert.equal(result.blocker, blocker);
    assert.equal(result.repair?.kind, "vortex_skipped");
    assert.equal(result.repair?.kind === "vortex_skipped" ? result.repair.skipReason : null, skipReason);
    assert.match(result.repair?.steps ?? "", step);
  });
}

for (const [vortexReviewOff, words] of [
  ["stack_auto_review_off", /Vortex auto-review is off for this stack, so it skipped #42/],
  ["repo_auto_review_off", /Vortex auto-review is off for the repository [^ ]+\/[^ ]+, so it skipped #42 .*Turning it on for the repository \(mg settings --repo [^ ]+\/[^ ]+ --auto-review on\) applies from the next push and queues nothing/],
  ["account_auto_review_off", /Vortex auto-review is off for the account, so it skipped #42/],
] as const) {
  test(`a review skipped because auto-review is off says which level turned it off (${vortexReviewOff})`, async () => {
    const h = harness({
      ...stack([layer({ vortexStatus: "skipped", vortexReview: { ...quotaSkipped, skip_reason: "auto_review_off" } })]),
      vortexReviewOff,
      autoLandIgnoredBots: false,
    });
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention");
    assert.equal(result.blocker, "Vortex auto-review is off, so this head was not reviewed");
    assert.match(result.repair?.steps ?? "", words);
    assert.equal("autoLandIgnoredBots" in result.repair!, false);
  });
}

for (const [setting, autoLandIgnoredBots, words] of [
  ["off", false, / The human can also let PRs by the bots on that list land without a review: "Auto land ignored bots without a review" in the dashboard under Settings → Merging, or mergestorm settings --repo owner\/repo --auto-land-bots on \(without --repo for the whole account\)\. That is their decision, so tell them and do not turn it on yourself\.$/],
  ["on", true, / "Auto land ignored bots without a review" is on for owner\/repo, but Auto land still asks for a review of this PR: it may be stacked with others, its author may not be a bot account, or an earlier review may hold it back\.$/],
  ["unknown", undefined, / tell the human to remove the author from the ignored authors list in the Mergestorm dashboard settings\.$/],
  ["off, below another open PR", false, / tell the human to remove the author from the ignored authors list in the Mergestorm dashboard settings\.$/],
] as const) {
  test(`the repair for an ignored author says what the setting for ignored bots means here (${setting})`, async () => {
    const skipped = layer({ vortexStatus: "skipped", vortexReview: { ...quotaSkipped, skip_reason: "ignored_author" } });
    const above = layer({ prNumber: 43, position: 1, branch: "upper", parentBranch: "feature" });
    const h = harness({
      ...stack(setting === "off, below another open PR" ? [skipped, above] : [skipped]),
      ...(autoLandIgnoredBots === undefined ? {} : { autoLandIgnoredBots }),
    });
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention");
    assert.ok(result.repair?.kind === "vortex_skipped");
    assert.match(result.repair.steps, words);
    assert.equal(result.repair.autoLandIgnoredBots, autoLandIgnoredBots);
    assert.equal("autoLandIgnoredBots" in result.repair, autoLandIgnoredBots !== undefined);
  });
}

test("a skip left from before auto-review was turned back on says nothing re-queues it and gives the start command", async () => {
  const h = harness(stack([layer({ vortexStatus: "skipped", vortexReview: { ...quotaSkipped, skip_reason: "auto_review_off" } })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.match(
    result.repair?.steps ?? "",
    /If auto-review has been turned back on since this head was pushed, the skip is from before that and nothing re-queues it: start a review with mergestorm pr [^ ]+\/[^ ]+#42 --start --head [0-9a-f]+ or the MCP tool review_start_pr\./,
  );
});

test("a Vortex review that covered only part of the PR is attention with the start command that continues it", async () => {
  const h = harness(stack([layer({ vortexStatus: "incomplete",
    vortexReview: { ...quotaSkipped, status: "done", skip_reason: null } })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Vortex reviewed only part of this PR");
  assert.equal(result.repair?.kind, "vortex_skipped");
  assert.equal(result.repair?.kind === "vortex_skipped" ? result.repair.skipReason : null, "incomplete");
  assert.match(result.repair?.steps ?? "", /left the rest unreviewed/);
  assert.match(result.repair?.steps ?? "", /To review the remaining files, start a review with mergestorm pr [^ ]+\/[^ ]+#42 --start --head [0-9a-f]+ or the MCP tool review_start_pr/);
  assert.doesNotMatch(result.repair?.steps ?? "", /@mergestorm-vortex review/);
});

for (const [vortexStatus, review, blocker] of [
  ["skipped", { ...quotaSkipped, skip_reason: "auto_review_off" }, "Vortex auto-review is off, so this head was not reviewed"],
  ["skipped", { ...quotaSkipped, skip_reason: "billing_blocked" }, "Vortex skipped this head: it could not confirm billing"],
  ["incomplete", { ...quotaSkipped, status: "done", skip_reason: null }, "Vortex reviewed only part of this PR"],
] as const) {
  test(`${blocker} stays named while Cyclone patches the PR`, async () => {
    const h = harness(stack([layer({ vortexStatus, vortexReview: review, cycloneStatus: "patching",
      agentRuns: [{ agent: "cyclone", status: "patching", sha: HEAD }] })]));
    const result = await heldInProgress(h.options);
    assert.equal(result.blocker, blocker);
    assert.equal(result.actAfter, "agents_idle");
    assert.deepEqual(result.waitingOn, ["cyclone"]);
  });
}

test("a Vortex retry that is scheduled is a named wait, never attention, also past the 30 minute Vortex rule", async () => {
  const retrying = { ...quotaSkipped, skip_reason: "retry_scheduled" };
  for (const vortexStatus of ["skipped", "failed"] as const) {
    const h = harness({ ...waiting("vortex_not_green", {}, [layer({ vortexStatus, vortexReview: retrying })]) });
    h.options.now = () => 50 * MINUTE;
    h.options.timeoutMs = 0;
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "waiting", vortexStatus);
    assert.equal(result.blocker, null);
    assert.equal(result.repair, null);
    assert.deepEqual(result.issues, [{ prNumber: 42, headSha: HEAD, bounceKind: null,
      blocker: "Vortex hit a temporary error on this head and will retry by itself" }]);
  }
  const olderHead = layer({ vortexStatus: "failed", vortexReview: { ...retrying, head_sha: NEXT } });
  const h = harness(stack([olderHead]));
  h.options.timeoutMs = 0;
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "waiting");
  assert.equal(result.blocker, null);
  assert.equal(result.repair, null);
});

const autoResolveOn = (layers: StackLayerDto[]): StackDto => ({ ...stack(layers), cycloneConflictOff: undefined });
const restackConflict = {
  state: "conflict" as const, conflictDetail: "conflict in api/src/a.ts",
  restackError: { kind: "rebase_conflict" as const, detail: "conflict in api/src/a.ts", headSha: HEAD,
    attemptedAt: new Date(Date.now() - 30_000).toISOString(), attempts: 1, backupRef: null },
};
const queuedConflictJob = (minutesAgo = 1): Partial<StackLayerDto> => ({
  agentRuns: [{ agent: "cyclone", status: "queued", sha: HEAD, startedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() }],
});
const conflictHandoff = (reason = "conflict_needs_person") => ({ cycloneConflictHandoff: { headSha: HEAD, reason, at: null } });

test("with auto-resolve on, a layer conflict while Cyclone's conflict job is queued is plain in_progress, not a held blocker", async () => {
  for (const conflict of [restackConflict, dirtyMain]) {
    const h = harness(autoResolveOn([layer({ ...conflict, ...queuedConflictJob() })]));
    const result = await heldInProgress(h.options);
    assert.equal(result.blocker, null);
    assert.equal(result.actAfter, null);
    assert.deepEqual(result.busy.map((entry) => entry.agent), ["cyclone"]);
    assert.equal(result.repair, null);
  }
});

test("with auto-resolve on, a conflict waiting for the sweep inside the enqueue grace is in_progress", async () => {
  const h = harness(autoResolveOn([layer({ ...dirtyMain, cycloneConflictPendingSince: new Date(Date.now() - 30_000).toISOString() })]));
  const result = await heldInProgress(h.options);
  assert.equal(result.blocker, null);
  assert.deepEqual(result.busy.map((entry) => entry.agent), ["cyclone"]);
});

test("a conflict whose enqueue grace or queued job went stale is attention again", async () => {
  for (const extra of [
    { cycloneConflictPendingSince: new Date(Date.now() - 3 * 60_000).toISOString() },
    queuedConflictJob(16),
  ]) {
    const h = harness(autoResolveOn([layer({ ...dirtyMain, ...extra })]));
    const result = await pollStackWatch(cfg, "stack", h.options);
    assert.equal(result.status, "attention", JSON.stringify(extra));
    assert.equal(result.blocker, "Merge conflicts vs main");
    assert.equal(result.repair?.kind, "merge_conflict");
  }
});

test("after Cyclone hands the conflict off at the head, the watch returns attention with the reason in the repair", async () => {
  const h = harness(autoResolveOn([layer({ ...restackConflict, ...conflictHandoff("auto_resolve_daily_cap") })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Conflict");
  assert.equal(result.repair?.kind, "restack_conflict");
  assert.match(result.repair?.kind === "restack_conflict" ? result.repair.note ?? "" : "", /did not start on this conflict at \w+ \(Cyclone already resolved conflicts on this PR twice today, its daily cap\)\. It tries this head again later/);
});

test("a conflict handed off at the head is attention while Vortex is busy", async () => {
  const h = harness(autoResolveOn([layer({ ...dirtyMain, ...vortexBusy, ...conflictHandoff() })]));
  const result = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, "Merge conflicts vs main");
  assert.match(result.repair?.kind === "merge_conflict" ? result.repair.note ?? "" : "", /Cyclone could not resolve the conflict and left it for a person/);
});

test("with auto-resolve off, a conflict is attention, and held only while Cyclone is pushing", async () => {
  const off = (extra: Partial<StackLayerDto>) => ({ ...stack([layer({ ...dirtyMain, ...extra })]), cycloneConflictOff: "stack_auto_resolve_off" as const });
  const attention = await pollStackWatch(cfg, "stack", harness(off({})).options);
  assert.equal(attention.status, "attention");
  assert.equal(attention.repair?.kind === "merge_conflict" ? attention.repair.steps : "", conflictRepairSteps("feature", "main"));
  assert.equal(attention.repair?.kind === "merge_conflict" ? attention.repair.note : "", "Cyclone will not resolve this conflict by itself: auto-resolve conflicts is off for this stack.");
  assert.equal((await pollStackWatch(cfg, "stack", harness(off(vortexBusy)).options)).status, "attention");
  const held = await heldInProgress(harness(off(cycloneBusy)).options);
  assert.equal(held.actAfter, "agents_idle");
  assert.equal(held.blocker, "Merge conflicts vs main");
});

const autoFixCiOff = (layers: StackLayerDto[]): StackDto => ({ ...stack(layers), cycloneCiOff: "stack_auto_fix_ci_off" });
const queuedCiJob = (minutesAgo = 1): Partial<StackLayerDto> => ({
  agentRuns: [{ agent: "cyclone", status: "queued", sha: HEAD, startedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() }],
});
const ciHandoff = (reason = "ci_unverified") => ({ cycloneCiHandoff: { headSha: HEAD, reason, at: null } });

test("with auto-fix CI on, red CI while Cyclone's CI job is queued or the sweep is inside the enqueue grace is in_progress", async () => {
  for (const extra of [queuedCiJob(), { cycloneCiPendingSince: new Date(Date.now() - 30_000).toISOString() }]) {
    const result = await heldInProgress(harness(stack([layer({ ...redCi, ...extra })])).options);
    assert.equal(result.blocker, null, JSON.stringify(extra));
    assert.equal(result.actAfter, null);
    assert.deepEqual(result.busy.map((entry) => entry.agent), ["cyclone"]);
    assert.equal(result.repair, null);
  }
});

test("red CI whose CI enqueue grace or queued job went stale is attention again", async () => {
  for (const extra of [{ cycloneCiPendingSince: new Date(Date.now() - 3 * 60_000).toISOString() }, queuedCiJob(16)]) {
    const result = await pollStackWatch(cfg, "stack", harness(stack([layer({ ...redCi, ...extra })])).options);
    assert.equal(result.status, "attention", JSON.stringify(extra));
    assert.equal(result.repair?.kind, "ci_failure");
  }
});

test("after Cyclone hands the CI failure off at the head, the watch returns attention with the reason in the note", async () => {
  const result = await pollStackWatch(cfg, "stack", harness(stack([layer({ ...redCi, ...ciHandoff("ci_rerun_exhausted") })])).options);
  assert.equal(result.status, "attention");
  assert.equal(result.repair?.kind, "ci_failure");
  const repair = result.repair?.kind === "ci_failure" ? result.repair : null;
  assert.equal(repair?.note, `Cyclone tried to fix this failing CI at ${HEAD} and left it for a person (Cyclone already had Surge re-run this check once at this head), so it will not try this head again.`);
  const plain = stackBlockers(stack([layer(redCi)])).repair;
  assert.equal(repair?.steps, plain?.kind === "ci_failure" ? plain.steps : "");
});

test("with auto-fix CI off, red CI is attention with a note naming why, and the steps are unchanged", async () => {
  const result = await pollStackWatch(cfg, "stack", harness(autoFixCiOff([layer(redCi)])).options);
  assert.equal(result.status, "attention");
  const repair = result.repair?.kind === "ci_failure" ? result.repair : null;
  assert.equal(repair?.note, "Cyclone will not fix this failing CI by itself: auto-fix CI is off for this stack.");
  const plain = stackBlockers(stack([layer(redCi)])).repair;
  assert.equal(repair?.steps, plain?.kind === "ci_failure" ? plain.steps : "");
  assert.equal(plain?.kind === "ci_failure" ? plain.note : "", undefined);
  const account = stackBlockers({ ...stack([layer(redCi)]), cycloneCiOff: "account_auto_fix_ci_off" }).repair;
  assert.match(account?.kind === "ci_failure" ? account.note ?? "" : "", /auto-fix CI is off for the account and this stack does not turn it on/);
});

test("pending rerun with a same-head CI handoff stays waiting until the existing pending timeout", async () => {
  const current = layer({ ciStatus: "pending", ...ciHandoff("ci_unverified") });
  const h = harness(stack([current]));
  const result = await timedOut(h.options);
  assert.equal(result.repair, null);
  assert.equal(result.blocker, null);
});

test("#5613: a red live head after a handled red-batch bounce is ci_failure attention with the bounce cursor", async () => {
  const live = "a248217b24ffb007eb77cc305327736c3de782a9";
  const bounced = "254466c2205e9171483d741311348c6baa0d2ca9";
  const failing = "Workspace tests (packages, Vortex, API, Analytics)";
  const entry = bounce({
    id: "feddf111-0de4-4451-b965-67ebe3fd504b", finishedAt: "2026-10-23T14:32:51.95+00:00", verifyHeadSha: bounced,
    bounceDetail: { kind: "ci_failure", headSha: bounced, prNumber: 42, failingCheck: failing,
      batch: { id: "efdeb08a-576f-400d-acd1-0c2220e6d81e", withPrNumbers: [5635] } },
  });
  const red = layer({
    headSha: live, mergeableHeadSha: live, ciStatus: "failure",
    checks: { total: 11, success: 7, pending: 0, failure: 1, failingName: failing },
  });
  const h = harness({ ...stack([red]), cycloneCiOff: "account_auto_fix_ci_off" }, [entry]);
  const cursor = { stackId: "stack", enrolledHeadSha: live, bounceId: entry.id, afterFinishedAt: "2026-10-23T14:32:51.950Z" };
  const result = await pollStackWatch(cfg, "stack", { ...h.options, cursor });
  assert.equal(result.status, "attention");
  assert.equal(result.blocker, `CI failed — ${failing}`);
  assert.equal(result.headSha, live);
  assert.equal(result.repair?.kind, "ci_failure");
  assert.deepEqual(result.busy, []);
  assert.equal(result.assessment, "available");
});

test("#8144: after a re-run, the restart cursor keeps the watch quiet until the new attempt shows, then names its failure", async () => {
  const failing = "Workspace tests (packages, Vortex, API, Analytics)";
  const red = layer({ ciStatus: "failure", checks: { total: 10, success: 9, pending: 0, failure: 1, failingName: failing } });
  const rerunning = layer({ ciStatus: "pending", checks: { total: 10, success: 3, pending: 7, failure: 0, failingName: null } });
  const h = harness(stack([red]));
  const first = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(first.blocker, `CI failed — ${failing}`);
  const token = first.cursor.ciFailureSeen;
  assert.ok(token);
  assert.equal(first.watch.next?.args.ci_failure_seen, token);
  assert.match(first.watch.next?.background ?? "", new RegExp(`--ci-failure-seen ${token}$`));

  const gap = harness(stack([red]));
  gap.state.advance(30_000);
  const quiet = await timedOut({ ...gap.options, cursor: first.cursor });
  assert.equal(quiet.blocker, null);
  assert.equal(quiet.cursor.ciFailureSeen, token);

  const staleAutoLand = harness({ ...stack([rerunning]), autoEnqueueWhenReady: true,
    autoLandWait: { reason: "ci_failure", prNumber: 42, headSha: HEAD, since: "1970-01-01T00:00:00.000Z", attempts: null, detail: null } });
  staleAutoLand.state.advance(60_000);
  assert.equal((await timedOut({ ...staleAutoLand.options, cursor: first.cursor })).blocker, null);

  const attempt = harness(stack([rerunning]));
  attempt.state.advance(90_000);
  const running = await timedOut({ ...attempt.options, cursor: first.cursor });
  assert.equal(running.cursor.ciFailureSeen, null);
  attempt.state.stack = stack([red]);
  const again = await pollStackWatch(cfg, "stack", { ...attempt.options, cursor: running.cursor });
  assert.equal(again.blocker, `CI failed — ${failing}`);
});

test("#8171: a restart with the printed --ci-pending-seen stays quiet while the same check keeps pending", async () => {
  const since = "1970-01-01T00:00:00.000Z";
  const pendingFor = (target: StackDto): StackDto => ({ ...target, autoEnqueueWhenReady: true,
    autoLandWait: { reason: "ci_pending", prNumber: 42, headSha: HEAD, since, attempts: null, detail: null } });
  const pending = layer({ ciStatus: "pending", checks: { total: 10, success: 9, pending: 1, failure: 0, failingName: null } });
  const h = harness(pendingFor(stack([pending])));
  h.state.advance(45 * 60_000 + 2_000);
  const first = await pollStackWatch(cfg, "stack", h.options);
  assert.match(first.blocker ?? "", /^CI pending for 45m/);
  const shown = new Date(45 * 60_000 + 2_000).toISOString();
  assert.equal(first.cursor.ciPendingSeenAt, shown);
  assert.equal(first.watch.next?.args.ci_pending_seen, shown);
  assert.match(first.watch.next?.background ?? "", new RegExp(`--ci-pending-seen ${shown}$`));

  const restart = harness(pendingFor(stack([pending])));
  restart.state.advance(46 * 60_000);
  const quiet = await timedOut({ ...restart.options, cursor: first.cursor });
  assert.equal(quiet.blocker, null);
  assert.equal(quiet.cursor.ciPendingSeenAt, shown);
});

test("#8884: a restart with the printed --queue-stalled-seen keeps watching the same stall instead of exiting at once", async () => {
  const held = [bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: minutesBefore(50) })];
  const h = harness(stack(), held);
  h.options.now = () => QUEUE_NOW;
  const first = await pollStackWatch(cfg, "stack", h.options);
  assert.equal(first.status, "attention");
  assert.equal(first.repair?.kind, "queue_stalled");
  const shown = new Date(QUEUE_NOW).toISOString();
  assert.equal(first.cursor.queueStalledSeenAt, shown);
  assert.equal(first.watch.next?.args.queue_stalled_seen, shown);
  assert.match(first.watch.next?.background ?? "", new RegExp(`--queue-stalled-seen ${shown}$`));

  const restart = harness(stack(), held);
  restart.options.now = () => QUEUE_NOW + 60_000;
  restart.options.timeoutMs = 0;
  const quiet = await pollStackWatch(cfg, "stack", { ...restart.options, cursor: first.cursor });
  assert.equal(quiet.status, "in_progress");
  assert.equal(quiet.blocker, null);
  assert.match(quiet.queueWait?.text ?? "", /^Merge queue running for 51m/);
  assert.equal(quiet.cursor.queueStalledSeenAt, shown);
});

test("a rate limit after the first snapshot says the poll read the stack", async () => {
  const h = harness();
  let queueReads = 0;
  h.state.respond = (route) => {
    if (route.includes("/queue") && ++queueReads > 1) return { status: 429, body: {}, retryAfterSeconds: 60 };
  };
  const err = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 60_000 }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof StackWatchError);
  assert.equal(err.lastEnvelope.status, "rate_limited");
  assert.equal(err.readSnapshot, true);
  h.state.respond = () => ({ status: 429, body: {}, retryAfterSeconds: 60 });
  const before = await pollStackWatch(cfg, "stack", { ...h.options, timeoutMs: 60_000 }).then(() => null, (e: unknown) => e);
  assert.ok(before instanceof StackWatchError);
  assert.equal(before.readSnapshot, false);
});

function serverVerdict(overrides: Partial<StackVerdict> = {}): StackVerdict {
  return { ...stackVerdict(stack(), [], {}, 0), ...overrides };
}
const redCiLayer = layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } });

test("a verdict that disagrees with the local rule is what the watch reports", async () => {
  const red = harness({ ...stack([redCiLayer]), verdict: serverVerdict({ state: "waiting", reason: "auto_land_off", blocker: null }) });
  red.options.timeoutMs = 0;
  const quiet = await pollStackWatch(cfg, "stack", red.options);
  assert.equal(stackBlockers(stack([redCiLayer])).attention?.blocker, "CI failed — lint");
  assert.equal(quiet.status, "waiting");
  assert.equal(quiet.blocker, null);
  assert.equal(quiet.repair, null);
  assert.deepEqual(quiet.cursor, { stackId: "stack", enrolledHeadSha: HEAD });

  const clean = harness({ ...stack(), verdict: serverVerdict({
    state: "attention", reason: "bounce", blocker: "Merge queue bounced", bounceKind: "merge_failed", prNumber: 42, headSha: HEAD,
    cursor: { bounceId: "server-bounce", afterFinishedAt: "2026-01-01T00:01:00.000Z" },
  }) });
  clean.options.timeoutMs = 0;
  const loud = await pollStackWatch(cfg, "stack", clean.options);
  assert.equal(stackBlockers(stack()).attention, null);
  assert.equal(loud.status, "attention");
  assert.equal(loud.blocker, "Merge queue bounced");
  assert.equal(loud.bounceKind, "merge_failed");
  assert.deepEqual(loud.cursor, { stackId: "stack", enrolledHeadSha: HEAD, bounceId: "server-bounce", afterFinishedAt: "2026-01-01T00:01:00.000Z" });
  assert.equal(loud.watch.done, false);
  assert.equal(loud.watch.next?.args.bounce_id, "server-bounce");
});

test("a stack with no verdict, or a verdict of another schema, gets today's envelope from the local rule", async () => {
  const today = harness(stack([redCiLayer]));
  today.options.timeoutMs = 0;
  const expected = await pollStackWatch(cfg, "stack", today.options);
  assert.equal(expected.status, "attention");
  const other = harness({ ...stack([redCiLayer]),
    verdict: serverVerdict({ schema: "mergestorm.stack_verdict/v2" as StackVerdict["schema"], state: "waiting", blocker: null }) });
  other.options.timeoutMs = 0;
  assert.deepEqual(await pollStackWatch(cfg, "stack", other.options), expected);
  const none = harness({ ...stack([redCiLayer]), verdict: null });
  none.options.timeoutMs = 0;
  assert.deepEqual(await pollStackWatch(cfg, "stack", none.options), expected);
});

test("the enrich read carries the watch cursor after the first read, and the envelope cursor keeps the client's own fields", async () => {
  const seenAt = "2026-01-01T00:05:00.000Z";
  const h = harness({ ...stack(), verdict: serverVerdict({ state: "waiting", cursor: { bounceId: "b-1", afterFinishedAt: "2026-01-01T00:01:00.000Z" } }) });
  let enrichReads = 0;
  h.state.respond = (route) => {
    if (!route.includes("/enrich")) return undefined;
    enrichReads += 1;
    if (enrichReads === 1) return undefined;
    return { status: 200, body: { stacks: [{ ...stack(), verdict: serverVerdict({
      state: "attention", reason: "auto_land_ci_pending", blocker: "CI pending for 40m", prNumber: 42, headSha: HEAD,
      cursor: { ciPendingSeenAt: seenAt },
    }) }] } };
  };
  const envelope = await pollStackWatch(cfg, "stack", h.options);
  const enrich = h.calls.map((call) => call.route).filter((route) => route.includes("/enrich"));
  assert.equal(enrich[0], "/api/v1/stacks/enrich?stackId=stack");
  assert.equal(enrich[1], "/api/v1/stacks/enrich?stackId=stack&bounce_id=b-1&after_finished_at=2026-01-01T00%3A01%3A00.000Z");
  assert.equal(envelope.status, "attention");
  assert.equal(envelope.blocker, "CI pending for 40m");
  assert.deepEqual(envelope.cursor, { stackId: "stack", enrolledHeadSha: HEAD, ciPendingSeenAt: seenAt });
});

test("a resumed watch sends its cursor on the first enrich read and leaves out values the server would refuse", async () => {
  const h = harness({ ...stack(), verdict: serverVerdict({ state: "waiting", cursor: { queueStalledSeenAt: "2026-01-01T00:02:00.000Z" } }) });
  h.options.timeoutMs = 0;
  const envelope = await pollStackWatch(cfg, "stack", { ...h.options, cursor: {
    stackId: "stack", enrolledHeadSha: NEXT, queueStalledSeenAt: "2026-01-01T00:02:00.000Z", ciPendingSeenAt: "yesterday", bounceId: "bad id",
  } });
  assert.equal(h.calls[0]?.route, "/api/v1/stacks/enrich?stackId=stack&queue_stalled_seen=2026-01-01T00%3A02%3A00.000Z");
  assert.deepEqual(envelope.cursor, { stackId: "stack", enrolledHeadSha: NEXT, queueStalledSeenAt: "2026-01-01T00:02:00.000Z" });
});

test("a missing stack uses the remaining wait budget and propagates cancellation during confirmation", async () => {
  const controller = new AbortController();
  const h = harness();
  h.state.respond = () => ({ status: 200, body: { stacks: [] } });
  const opts = { ...h.options, timeoutMs: 1000, signal: controller.signal };
  let budget = 0;
  await assert.rejects(waitForStack(cfg, "stack", opts, {
    readLanded: async (_, id, options) => {
      budget = options?.timeoutMs ?? 0;
      controller.abort();
      return bounce({ stackId: id, state: "landed", landedPrNumbers: [210] });
    },
  }), { name: "AbortError" });
  assert.ok(budget > 0 && budget <= 1000);
});

test("a vanished stack cannot be confirmed by a different stack or an unlanded entry", async () => {
  const h = harness();
  h.state.respond = () => ({ status: 200, body: { stacks: [] } });
  for (const entry of [bounce({ landedPrNumbers: [210] }), bounce({ stackId: "other", state: "landed", landedPrNumbers: [210] })]) {
    await assert.rejects(waitForStack(cfg, "stack", h.options, { readLanded: async () => entry }),
      (err: unknown) => err instanceof StackWatchError && err.lastEnvelope.watch.reason === "not_found");
  }
});
