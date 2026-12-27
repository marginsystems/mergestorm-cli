import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  AUTO_LAND_WAIT_MOVERS,
  AUTO_LAND_WAIT_WORDS,
  deriveStackAgentsBusy,
  STACK_VERDICT_SCHEMA,
  type MergeQueueEntryDto,
  type StackDto,
  type StackLayerDto,
  type StackVerdictCursor,
} from "./stack-dto.js";
import { decodeCiFailureSeen, stackBlockers } from "./stack-blockers.js";
import { stackReadView, stackVerdict, stackVerdictCursorQuery } from "./stack-verdict.js";
import { pollStackWatch, type StackWatchCursor, type StackWatchEnvelope } from "./stack-watch.js";

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-15T12:00:00Z");
const MINUTE = 60_000;
const cfg = { apiKey: "test" };

function ago(minutes: number): string {
  return new Date(NOW - minutes * MINUTE).toISOString();
}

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

function stack(layers: StackLayerDto[] = [layer()], overrides: Partial<StackDto> = {}): StackDto {
  return { id: "stack", owner: "owner", repo: "repo", trunkBranch: "main", landTarget: "main", archivedAt: null,
    cycloneConflictOff: "account_auto_resolve_off", layers, ...overrides };
}

function entry(overrides: Partial<MergeQueueEntryDto> = {}): MergeQueueEntryDto {
  return {
    id: "entry", stackId: "stack", owner: "owner", repo: "repo", state: "queued", position: 1,
    waitReason: null, bounceReason: null, bounceDetail: null,
    enqueuedBy: "agent", enqueuedVia: "cli", enqueuedAt: ago(5), attempts: 0,
    landedPrNumbers: [], verifyHeadSha: null, verifyBaseSha: null, finishedAt: null,
    ...overrides,
  };
}

function armed(reason: string, sinceMinutes: number, layers: StackLayerDto[] = [layer()], detail: string | null = null): StackDto {
  return stack(layers, {
    autoEnqueueWhenReady: true,
    autoLandWait: { reason, prNumber: 42, headSha: HEAD, since: ago(sinceMinutes), attempts: null, detail },
  });
}

const redCi = { ciStatus: "failure" as const, checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } };
const pendingCi = { ciStatus: "pending" as const, checks: { total: 2, success: 1, pending: 1, failure: 0, failingName: null } };
const approved = {
  vortexStatus: "all_clear" as const,
  vortexReview: { status: "done" as const, skip_reason: null, pass: 1, head_sha: HEAD, phase: null,
    started_at: null, settled_at: ago(1), stoppable: false, source: "pr_reviews" as const },
};
const byIgnoredAuthor = {
  reviewStatus: "none" as const, vortexStatus: "skipped" as const,
  vortexReview: { status: "skipped" as const, skip_reason: "ignored_author", pass: 1, head_sha: HEAD, phase: null,
    started_at: null, stoppable: false, source: "pr_reviews" as const },
};
const ciBounce = entry({
  id: "bounce", state: "bounced", position: 0, attempts: 1, verifyHeadSha: HEAD,
  bounceDetail: { kind: "ci_failure", headSha: HEAD, failingCheck: "lint" }, finishedAt: ago(2),
});

const pause = { pausedAt: ago(300), resumesAt: null, reason: "release day", pausedBy: "ada" };

type Case = { name: string; stack: StackDto; entries?: MergeQueueEntryDto[]; cursor?: StackVerdictCursor };

const CASES: Case[] = [
  { name: "a clean unarmed stack", stack: stack() },
  { name: "an armed stack with no wait row", stack: stack([layer()], { autoEnqueueWhenReady: true }) },
  { name: "red CI", stack: stack([layer(redCi)]) },
  { name: "red CI the caller already saw", stack: stack([layer(redCi)]),
    cursor: { ciFailureSeen: Buffer.from(JSON.stringify({ headSha: HEAD, seenAt: ago(5), check: "lint", failures: 1 }), "utf8").toString("base64url") } },
  { name: "a conflict while Cyclone patches", stack: stack([layer({ mergeable: false, mergeableState: "dirty",
    agentsBusy: { vortex: false, cyclone: true, headSha: HEAD } })]) },
  { name: "red CI while Cyclone patches", stack: stack([layer({ ...redCi, agentsBusy: { vortex: false, cyclone: true, headSha: HEAD } })]) },
  { name: "a queued entry", stack: stack(), entries: [entry()] },
  { name: "an entry running on CI", stack: stack(), entries: [entry({ state: "running", claimedAt: ago(10), attempts: 1, waitReason: "ci_pending" })] },
  { name: "an entry stuck for an hour", stack: stack(), entries: [entry({ state: "running", claimedAt: ago(60), attempts: 1 })] },
  { name: "an entry of a paused queue", stack: stack(), entries: [entry({ state: "running", claimedAt: ago(310), attempts: 1, pause })] },
  { name: "an entry of a queue whose pause ends by itself", stack: stack(), entries: [entry({ enqueuedAt: ago(200), pause: { ...pause, resumesAt: ago(-30) } })] },
  { name: "an entry held on since the pause ended", stack: stack(), entries: [entry({ state: "running", claimedAt: ago(310), attempts: 1, pause: null, pauseEndedAt: ago(15) })] },
  { name: "an entry not picked up since the pause ended", stack: stack(), entries: [entry({ enqueuedAt: ago(200), pause: null, pauseEndedAt: ago(5) })] },
  { name: "a CI bounce at the head", stack: stack([layer(redCi)]), entries: [ciBounce] },
  { name: "a merge bounce at the head", stack: stack(), entries: [{ ...ciBounce, bounceDetail: { kind: "merge_failed", headSha: HEAD, message: "not mergeable" } }] },
  { name: "a bounce the caller already saw", stack: stack(), entries: [ciBounce], cursor: { bounceId: "bounce", afterFinishedAt: ciBounce.finishedAt } },
  { name: "Auto land waiting on pending CI", stack: armed("ci_pending", 10, [layer(pendingCi)]) },
  { name: "Auto land waiting on pending CI for an hour", stack: armed("ci_pending", 60, [layer(pendingCi)]) },
  { name: "Auto land waiting on a cancelled check", stack: armed("ci_cancelled", 4, [layer(pendingCi)], "unit") },
  { name: "Auto land waiting on a cancelled check for ten minutes", stack: armed("ci_cancelled", 10, [layer(pendingCi)], "unit") },
  { name: "Auto land waiting on Vortex", stack: armed("vortex_not_green", 5) },
  { name: "Auto land holding a head Vortex just approved", stack: armed("vortex_not_green", 500, [layer(approved)]) },
  { name: "Auto land waiting on a closed layer", stack: armed("layer_closed", 20) },
  { name: "Auto land waiting for an approval on GitHub", stack: armed("github_approval_missing", 20) },
  { name: "Auto land waiting for a reviewer who asked for changes on GitHub", stack: armed("github_changes_requested", 50) },
  { name: "Auto land reading a failed check", stack: armed("ci_failure", 1) },
  { name: "Auto land unable to read checks", stack: armed("check_runs_unreadable", 3) },
  { name: "Auto land settling", stack: stack([layer()], { autoEnqueueWhenReady: true,
    autoEnqueueSettle: { action: "ready", prNumber: 42, headSha: HEAD, startedAt: ago(0.5) } }) },
  { name: "Auto land switched off by a cancelled entry", stack: stack([layer()], { autoEnqueueWhenReady: false,
    autoLandOff: { reason: "cancelled", entryId: null, at: ago(3) } }) },
  { name: "Vortex reviewing the head", stack: stack([layer({ vortexStatus: "reviewing", agentsBusy: { vortex: true, cyclone: false, headSha: HEAD } })],
    { autoEnqueueWhenReady: true }) },
  { name: "an ignored author's PR with Auto land off", stack: stack([layer(byIgnoredAuthor)], { autoEnqueueWhenReady: false }) },
  { name: "an ignored author's PR with Auto land on", stack: armed("vortex_not_green", 5, [layer(byIgnoredAuthor)]) },
  { name: "an ignored author's PR that may land without a review", stack: { ...armed("ci_pending", 5, [layer({ ...byIgnoredAuthor, ...pendingCi })]), autoLandIgnoredBots: true } },
  { name: "an ignored author's PR that may not land without a review", stack: { ...armed("vortex_not_green", 5, [layer(byIgnoredAuthor)]), autoLandIgnoredBots: true } },
  { name: "a draft PR", stack: stack([layer({ draft: true })]) },
  { name: "a landed stack", stack: stack([layer({ state: "merged" })]) },
  { name: "a stack closed without landing", stack: stack([layer({ state: "closed" })]) },
  { name: "an archived stack", stack: stack([layer(redCi)], { archivedAt: ago(1) }) },
];

async function watchOnce(item: Case): Promise<StackWatchEnvelope> {
  const cursor: StackWatchCursor | undefined = item.cursor
    ? { stackId: "stack", enrolledHeadSha: HEAD, ...item.cursor }
    : undefined;
  return pollStackWatch(cfg, "stack", {
    timeoutMs: 0, now: () => NOW, cursor,
    fetch: async (_cfg, route) => ({
      status: 200,
      body: route.includes("/queue") ? { entries: item.entries ?? [] } : { stacks: [item.stack] },
    }),
  });
}

test("the verdict carries exactly what the watch reports for the same stack, queue, cursor and time", async () => {
  for (const item of CASES) {
    const envelope = await watchOnce(item);
    const verdict = stackVerdict(item.stack, item.entries ?? [], item.cursor ?? {}, NOW);
    const ended = verdict.state === "landed" || verdict.state === "gone";
    assert.equal(verdict.schema, STACK_VERDICT_SCHEMA, item.name);
    assert.equal(verdict.decidedAt, new Date(NOW).toISOString(), item.name);
    if (!ended) {
      assert.equal(verdict.state, { attention: "attention", in_progress: "progressing", waiting: "waiting" }[envelope.status as "attention"], item.name);
    }
    assert.equal(envelope.watch.done, ended, item.name);
    assert.equal(verdict.blocker, envelope.blocker, item.name);
    assert.equal(verdict.bounceKind, envelope.bounceKind, item.name);
    assert.equal(verdict.prNumber, envelope.prNumber, item.name);
    assert.equal(verdict.headSha, envelope.headSha, item.name);
    assert.equal(verdict.actAfter, envelope.actAfter, item.name);
    assert.deepEqual(verdict.repair, envelope.repair, item.name);
    assert.deepEqual(verdict.detail, {
      issues: envelope.issues, currentCandidate: envelope.currentCandidate, busy: envelope.busy,
      waitingOn: envelope.waitingOn, agents: envelope.agents, landGatePending: envelope.landGatePending,
      queueWait: envelope.queueWait ?? null,
    }, item.name);
    const { stackId: _stackId, enrolledHeadSha: _enrolled, ...carried } = envelope.cursor;
    assert.deepEqual(verdict.cursor, Object.fromEntries(Object.entries(carried).filter(([, value]) => value != null)), item.name);
  }
});

const CURSOR_QUERY: Record<string, keyof StackVerdictCursor> = {
  bounce_id: "bounceId",
  after_finished_at: "afterFinishedAt",
  ci_failure_seen: "ciFailureSeen",
  ci_pending_seen: "ciPendingSeenAt",
  queue_stalled_seen: "queueStalledSeenAt",
};

function cursorFromRoute(route: string): StackVerdictCursor {
  const params = new URL(route, "https://local").searchParams;
  const cursor: StackVerdictCursor = {};
  for (const [param, field] of Object.entries(CURSOR_QUERY)) {
    const value = params.get(param);
    if (value) cursor[field] = value;
  }
  return cursor;
}

async function watchOnceWithServerVerdict(item: Case): Promise<{ envelope: StackWatchEnvelope; routes: string[] }> {
  const cursor: StackWatchCursor | undefined = item.cursor
    ? { stackId: "stack", enrolledHeadSha: HEAD, ...item.cursor }
    : undefined;
  const routes: string[] = [];
  const envelope = await pollStackWatch(cfg, "stack", {
    timeoutMs: 0, now: () => NOW, cursor,
    fetch: async (_cfg, route) => {
      routes.push(route);
      if (route.includes("/queue")) return { status: 200, body: { entries: item.entries ?? [] } };
      const verdict = stackVerdict(item.stack, item.entries ?? [], cursorFromRoute(route), NOW);
      return { status: 200, body: JSON.parse(JSON.stringify({ stacks: [{ ...item.stack, verdict }] })) };
    },
  });
  return { envelope, routes };
}

function withoutUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("a watch that renders the server's verdict reports the same envelope as the local rule for every parity case", async () => {
  for (const item of CASES) {
    const local = await watchOnce(item);
    const { envelope, routes } = await watchOnceWithServerVerdict(item);
    assert.deepEqual(cursorFromRoute(routes[0]!), item.cursor ?? {}, item.name);
    assert.deepEqual(withoutUndefined({ ...envelope, queueWait: envelope.queueWait ?? null }),
      withoutUndefined({ ...local, queueWait: local.queueWait ?? null }), item.name);
    assert.equal(envelope.cursor.stackId, "stack", item.name);
    assert.equal(envelope.cursor.enrolledHeadSha, local.cursor.enrolledHeadSha, item.name);
    if (item.cursor) assert.equal(envelope.cursor.enrolledHeadSha, HEAD, item.name);
  }
});

test("server and local verdicts report landed only for a merged stack", async () => {
  const ended = ["a landed stack", "a stack closed without landing", "an archived stack"];
  for (const name of ended) {
    const item = CASES.find((candidate) => candidate.name === name)!;
    const local = await watchOnce(item);
    const { envelope } = await watchOnceWithServerVerdict(item);
    const expected = name === "a landed stack" ? "landed" : "waiting";
    assert.equal(local.status, expected, name);
    assert.equal(envelope.status, expected, name);
    assert.equal(envelope.watch.done, true, name);
  }
});

test("stackReadView returns the server verdict's fields when the stack carries one and the local rule's when it does not", () => {
  const red = CASES.find((item) => item.name === "red CI")!;
  const own: StackWatchCursor = { stackId: "stack", enrolledHeadSha: HEAD };
  const local = stackReadView(red.stack, [], own, NOW);
  assert.equal(local.source, "local");
  assert.equal(local.status, "attention");
  assert.equal(local.attention?.blocker, "CI failed — lint");
  const verdict = {
    ...stackVerdict(stack(), [], {}, NOW),
    state: "progressing" as const, blocker: "Vortex reviewing #42", prNumber: 42, headSha: HEAD, bounceKind: null,
    actAfter: "agents_idle" as const,
    detail: { issues: [], currentCandidate: { prNumber: 42, headSha: HEAD }, busy: [], waitingOn: ["vortex" as const], agents: null,
      landGatePending: null, queueWait: null },
    cursor: { bounceId: "server-bounce" },
  };
  const seen: StackWatchCursor = { ...own, ciFailureSeen: "client-seen", ciPendingSeenAt: ago(1) };
  const served = stackReadView({ ...red.stack, verdict }, [], seen, NOW);
  assert.equal(served.source, "verdict");
  assert.equal(served.status, "in_progress");
  assert.equal(served.attention, null);
  assert.deepEqual(served.held, { prNumber: 42, headSha: HEAD, blocker: "Vortex reviewing #42", bounceKind: null,
    actAfter: "agents_idle", waitingOn: ["vortex"] });
  assert.equal(served.blocker, "Vortex reviewing #42");
  assert.deepEqual(served.waitingOn, ["vortex"]);
  assert.deepEqual(served.currentCandidate, { prNumber: 42, headSha: HEAD });
  assert.deepEqual(served.cursor, { stackId: "stack", enrolledHeadSha: HEAD, bounceId: "server-bounce" });
  const attention = stackReadView({ ...stack(), verdict: { ...verdict, state: "attention" as const, actAfter: null } }, [], {}, NOW);
  assert.deepEqual(attention.attention, { prNumber: 42, headSha: HEAD, blocker: "Vortex reviewing #42", bounceKind: null });
  assert.equal(attention.held, null);
  const unknown = stackReadView({ ...red.stack, verdict: { ...verdict, schema: "mergestorm.stack_verdict/v2" as typeof STACK_VERDICT_SCHEMA } },
    [], own, NOW);
  assert.deepEqual(unknown, local);
  assert.deepEqual(stackReadView({ ...red.stack, verdict: null }, [], own, NOW), local);
  for (const [state, status] of [["waiting", "waiting"], ["landed", "waiting"], ["gone", "waiting"], ["attention", "attention"]] as const) {
    assert.equal(stackReadView({ ...stack(), verdict: { ...verdict, state } }, [], {}, NOW).status, status, state);
  }
});

test("stackReadView gives status reads the same attention, held, issues, repair and queue wait from the verdict as from the local rule", () => {
  for (const item of CASES) {
    const own: StackWatchCursor = { stackId: "stack", enrolledHeadSha: HEAD, ...item.cursor };
    const entries = item.entries ?? [];
    const local = stackReadView(item.stack, entries, own, NOW);
    const verdict = JSON.parse(JSON.stringify(stackVerdict(item.stack, entries, item.cursor ?? {}, NOW)));
    const served = stackReadView({ ...item.stack, verdict }, entries, own, NOW);
    assert.equal(served.source, "verdict", item.name);
    assert.deepEqual(served.attention, local.attention, item.name);
    assert.deepEqual(served.held, local.attention ? null : local.held, item.name);
    assert.deepEqual(withoutUndefined(served.issues), withoutUndefined(local.issues), item.name);
    assert.deepEqual(withoutUndefined(served.repair), withoutUndefined(local.repair), item.name);
    assert.deepEqual(served.queueWait, local.queueWait ?? null, item.name);
  }
});

test("stackVerdictCursorQuery sends only the cursor fields the server parser accepts", () => {
  assert.equal(stackVerdictCursorQuery({}), "");
  const seen = Buffer.from(JSON.stringify({ headSha: HEAD, seenAt: ago(5), check: "lint", failures: 1 }), "utf8").toString("base64url");
  const query = stackVerdictCursorQuery({
    bounceId: "bounce-1", afterFinishedAt: ago(2), ciFailureSeen: seen, ciPendingSeenAt: ago(3), queueStalledSeenAt: ago(4),
  });
  assert.deepEqual(cursorFromRoute(`/x?stackId=stack${query}`), {
    bounceId: "bounce-1", afterFinishedAt: ago(2), ciFailureSeen: seen, ciPendingSeenAt: ago(3), queueStalledSeenAt: ago(4),
  });
  assert.equal(stackVerdictCursorQuery({ bounceId: null, afterFinishedAt: "", ciPendingSeenAt: "not a time",
    ciFailureSeen: "a=b", queueStalledSeenAt: "x".repeat(2000) }), "");
});

function verdictOf(name: string) {
  const item = CASES.find((candidate) => candidate.name === name);
  assert.ok(item, name);
  return stackVerdict(item.stack, item.entries ?? [], item.cursor ?? {}, NOW);
}

test("a run whose only pending job is queued wakes the watch the moment that job has waited 20 minutes", () => {
  const verdictAfter = (minutes: number) => stackVerdict(stack(), [entry({ state: "running", claimedAt: ago(minutes + 1), attempts: 1,
    ci: { sha: HEAD, observedAt: ago(1), checks: [
      { name: "CI scope", state: "queued", startedAt: ago(minutes), completedAt: null },
      { name: "Security", state: "queued", startedAt: ago(minutes - 2), completedAt: null },
    ] } })], {}, NOW);
  assert.equal(verdictAfter(12).state, "progressing");
  assert.equal(verdictAfter(12).escalatesAt, new Date(NOW + 8 * 60_000).toISOString());
  assert.equal(verdictAfter(21).reason, "queue_stalled");
});

test("every verdict names a state, a reason and who moves next", () => {
  const expected: Record<string, [string, string | null, string | null]> = {
    "a clean unarmed stack": ["waiting", "auto_land_off", "person"],
    "an armed stack with no wait row": ["waiting", "auto_land_deciding", "auto_land"],
    "red CI": ["attention", "ci_failed", "person"],
    "red CI the caller already saw": ["waiting", "auto_land_off", "person"],
    "a conflict while Cyclone patches": ["progressing", "merge_conflict", "cyclone"],
    "red CI while Cyclone patches": ["progressing", "cyclone_patching", "cyclone"],
    "a queued entry": ["progressing", "queue_queued", "queue"],
    "an entry running on CI": ["progressing", "queue_running", "queue"],
    "an entry stuck for an hour": ["attention", "queue_stalled", "person"],
    "an entry of a paused queue": ["progressing", "queue_paused", "person"],
    "an entry of a queue whose pause ends by itself": ["progressing", "queue_paused", "queue"],
    "an entry held on since the pause ended": ["progressing", "queue_running", "queue"],
    "an entry not picked up since the pause ended": ["progressing", "queue_queued", "queue"],
    "a CI bounce at the head": ["attention", "ci_failed", "person"],
    "a merge bounce at the head": ["attention", "bounce", "person"],
    "a bounce the caller already saw": ["waiting", "auto_land_off", "person"],
    "Auto land waiting on pending CI": ["waiting", "ci_pending", "ci"],
    "Auto land waiting on pending CI for an hour": ["attention", "auto_land_ci_pending", "person"],
    "Auto land waiting on a cancelled check": ["waiting", "ci_cancelled", "person"],
    "Auto land waiting on a cancelled check for ten minutes": ["attention", "auto_land_ci_pending", "person"],
    "Auto land waiting on Vortex": ["waiting", "vortex_not_green", "vortex"],
    "Auto land holding a head Vortex just approved": ["waiting", "vortex_not_green", "vortex"],
    "Auto land waiting on a closed layer": ["waiting", "layer_closed", "person"],
    "Auto land waiting for an approval on GitHub": ["waiting", "github_approval_missing", "person"],
    "Auto land waiting for a reviewer who asked for changes on GitHub": ["attention", "auto_land_waited", "person"],
    "Auto land reading a failed check": ["attention", "ci_failed", "person"],
    "Auto land unable to read checks": ["waiting", "check_runs_unreadable", "github"],
    "Auto land settling": ["waiting", "settle_ready", "auto_land"],
    "Auto land switched off by a cancelled entry": ["attention", "auto_land_switched_off", "person"],
    "Vortex reviewing the head": ["waiting", "vortex_reviewing", "vortex"],
    "an ignored author's PR with Auto land off": ["waiting", "auto_land_off", "person"],
    "an ignored author's PR with Auto land on": ["attention", "vortex_skipped", "person"],
    "an ignored author's PR that may land without a review": ["waiting", "ci_pending", "ci"],
    "an ignored author's PR that may not land without a review": ["attention", "vortex_skipped", "person"],
    "a draft PR": ["attention", "draft_pr", "person"],
    "a landed stack": ["landed", "landed", null],
    "a stack closed without landing": ["gone", "closed", null],
    "an archived stack": ["gone", "archived", null],
  };
  assert.deepEqual(Object.keys(expected).sort(), CASES.map((item) => item.name).sort());
  for (const [name, [state, reason, nextMover]] of Object.entries(expected)) {
    const verdict = verdictOf(name);
    assert.deepEqual([verdict.state, verdict.reason, verdict.nextMover], [state, reason, nextMover], name);
  }
});

function firstAttentionByScan(item: Case, cursor: StackVerdictCursor, horizonMinutes: number): number | null {
  for (let t = NOW + 1_000; t <= NOW + horizonMinutes * MINUTE; t += 1_000) {
    if (stackBlockers(item.stack, item.entries ?? [], cursor, t).attention) return t;
  }
  return null;
}

test("escalatesAt is the first moment the unchanged facts turn into attention", () => {
  for (const item of CASES) {
    const verdict = stackVerdict(item.stack, item.entries ?? [], item.cursor ?? {}, NOW);
    if (verdict.state !== "waiting" && verdict.state !== "progressing") {
      assert.equal(verdict.escalatesAt, null, item.name);
      continue;
    }
    const scanned = firstAttentionByScan(item, verdict.cursor, 200);
    if (scanned === null) {
      assert.equal(verdict.escalatesAt, null, item.name);
      continue;
    }
    assert.ok(verdict.escalatesAt, item.name);
    const edge = Date.parse(verdict.escalatesAt);
    assert.ok(scanned - edge >= 0 && scanned - edge <= 1_000, `${item.name}: scan ${new Date(scanned).toISOString()} vs ${verdict.escalatesAt}`);
  }
  assert.equal(verdictOf("Auto land waiting on pending CI").escalatesAt, new Date(NOW + 35 * MINUTE).toISOString());
  assert.equal(verdictOf("Auto land waiting on a cancelled check").escalatesAt, new Date(NOW + 6 * MINUTE).toISOString());
  assert.equal(verdictOf("Auto land holding a head Vortex just approved").escalatesAt, new Date(NOW + 29 * MINUTE).toISOString());
  assert.equal(verdictOf("Auto land unable to read checks").escalatesAt, new Date(NOW + 7 * MINUTE).toISOString());
  assert.equal(verdictOf("Auto land waiting on a closed layer").escalatesAt, new Date(NOW + 25 * MINUTE).toISOString());
  assert.equal(verdictOf("a queued entry").escalatesAt, new Date(NOW + 40 * MINUTE).toISOString());
  assert.equal(verdictOf("an entry of a paused queue").escalatesAt, null);
  assert.equal(verdictOf("an entry held on since the pause ended").escalatesAt, new Date(NOW + 30 * MINUTE).toISOString());
  assert.equal(verdictOf("an entry not picked up since the pause ended").escalatesAt, new Date(NOW + 40 * MINUTE).toISOString());
  assert.equal(verdictOf("red CI the caller already saw").escalatesAt, new Date(NOW + 40 * MINUTE).toISOString());
  assert.equal(verdictOf("a clean unarmed stack").escalatesAt, null);
});

test("the key stays the same while the same thing is reported and changes when it does not", () => {
  const waiting = CASES.find((item) => item.name === "Auto land waiting on pending CI")!;
  const early = stackVerdict(waiting.stack, [], {}, NOW);
  const later = stackVerdict(waiting.stack, [], {}, NOW + 5 * MINUTE);
  assert.equal(early.key, later.key);
  const named = stackVerdict(waiting.stack, [], {}, NOW + 40 * MINUTE);
  const stillNamed = stackVerdict(waiting.stack, [], {}, NOW + 44 * MINUTE);
  assert.equal(named.state, "attention");
  assert.notEqual(named.blocker, stillNamed.blocker);
  assert.equal(named.key, stillNamed.key);
  assert.notEqual(named.key, early.key);
  const otherHead = armed("ci_pending", 60, [layer({ ...pendingCi, headSha: "b".repeat(40), mergeableHeadSha: "b".repeat(40) })]);
  otherHead.autoLandWait!.headSha = "b".repeat(40);
  assert.notEqual(stackVerdict(otherHead, [], {}, NOW).key, verdictOf("Auto land waiting on pending CI for an hour").key);
});

test("seen stamps in the next cursor come from the clock the verdict was decided on", () => {
  const red = verdictOf("red CI");
  assert.equal(decodeCiFailureSeen(red.cursor.ciFailureSeen)?.seenAt, new Date(NOW).toISOString());
  assert.equal(verdictOf("Auto land waiting on pending CI for an hour").cursor.ciPendingSeenAt, new Date(NOW).toISOString());
  assert.equal(verdictOf("Auto land waiting on a cancelled check for ten minutes").cursor.ciPendingSeenAt, new Date(NOW).toISOString());
  assert.equal(verdictOf("an entry stuck for an hour").cursor.queueStalledSeenAt, new Date(NOW).toISOString());
  assert.deepEqual(verdictOf("a merge bounce at the head").cursor, { bounceId: "bounce", afterFinishedAt: ciBounce.finishedAt });
  assert.deepEqual(verdictOf("a clean unarmed stack").cursor, {});
});

test("a verdict reads only its own stack's queue entries", () => {
  const other = entry({ stackId: "other" });
  assert.equal(stackVerdict(stack(), [other], {}, NOW).state, "waiting");
  assert.equal(stackVerdict(stack(), [other, entry()], {}, NOW).state, "progressing");
});

test("a land gate that only waits names who moves next", () => {
  const land = layer({ branch: "mg-stack-79", prNumber: 90 });
  const gated = (gate: string) => stackVerdict(stack([layer({ state: "merged" })], {
    autoEnqueueWhenReady: true,
    unit: { id: "unit", uNumber: 79, state: "growing", branch: "mg-stack-79", landTarget: "main", members: [],
      landPrNumber: 90, landPr: land, landingBlockReason: `landing blocked: ${gate}` },
  }), [], {}, NOW);
  for (const [gate, mover] of [
    ["ci_pending on land PR #90", "ci"],
    ["ci_cancelled on land PR #90: unit, lint", "person"],
    ["vortex_pending on land PR #90", "vortex"],
    ["cyclone_running on land PR #90", "cyclone"],
    ["mergeability_pending on land PR #90", "github"],
    ["some_new_gate_running on land PR #90", "auto_land"],
  ]) {
    const verdict = gated(gate!);
    assert.deepEqual([verdict.state, verdict.reason, verdict.nextMover], ["progressing", "land_gate_pending", mover], gate);
  }
});

test("every Auto land wait reason with words has a next mover", () => {
  const named = ["ci_failure", "ci_pending", "vortex_not_green", "promote_merge_failed", "check_runs_unreadable",
    "commit_statuses_unreadable", "ci_unreadable", "unit_abandoned"];
  for (const reason of [...Object.keys(AUTO_LAND_WAIT_WORDS), ...named]) {
    assert.ok(AUTO_LAND_WAIT_MOVERS[reason], reason);
  }
});

test("#9866: the quiet reason names findings Cyclone is due to take, and Auto land when it has not decided since Vortex approved", () => {
  const green = { total: 1, success: 1, pending: 0, failure: 0, failingName: null };
  const settledAt = (minutes: number) => ({ status: "done" as const, skip_reason: null, pass: 1, head_sha: HEAD, phase: null,
    started_at: ago(minutes), settled_at: ago(minutes), stoppable: false, source: "pr_reviews" as const });
  const row = (reason: string, since = 5) => ({ reason, prNumber: 42, headSha: HEAD, since: ago(since), attempts: null, detail: null });
  const verdictFor = (one: StackLayerDto, overrides: Partial<StackDto> = {}) =>
    stackVerdict(stack([one], { autoEnqueueWhenReady: true, ...overrides }), [], {}, NOW);
  const of = (one: StackLayerDto, overrides: Partial<StackDto> = {}) => {
    const verdict = verdictFor(one, overrides);
    return [verdict.state, verdict.reason, verdict.nextMover];
  };
  const approved = layer({ checks: green, vortexStatus: "all_clear", vortexReview: settledAt(10) });
  const wait = row("vortex_not_green", 20);
  const behind = verdictFor(approved, { autoLandWait: wait, autoLandDecidedAt: ago(12) });
  assert.deepEqual([behind.state, behind.reason, behind.nextMover], ["waiting", "auto_land_deciding", "auto_land"]);
  assert.equal(behind.escalatesAt, ago(-3));
  const after = verdictFor(approved, { autoLandWait: wait, autoLandDecidedAt: ago(2) });
  assert.deepEqual([after.state, after.reason, after.nextMover], ["waiting", "vortex_not_green", "vortex"]);
  assert.equal(after.escalatesAt, ago(-13));
  assert.deepEqual(of(approved, { autoLandWait: wait, autoLandDecidedAt: ago(10) }), ["waiting", "vortex_not_green", "vortex"]);
  assert.deepEqual(of(approved, { autoLandWait: wait }), ["waiting", "vortex_not_green", "vortex"]);
  assert.deepEqual(of(approved, { autoLandWait: row("vortex_not_green", 45), autoLandDecidedAt: ago(2) }), ["waiting", "vortex_not_green", "vortex"]);
  assert.deepEqual(of(layer({ checks: green, vortexStatus: "all_clear", vortexReview: settledAt(40) }),
    { autoLandWait: row("vortex_not_green", 60), autoLandDecidedAt: ago(1) })[1], "auto_land_vortex_wait");
  const findings = (extra: Partial<StackLayerDto> = {}) => layer({ checks: green, reviewStatus: "changes_requested", vortexStatus: "findings",
    vortexReview: settledAt(5), cycloneFindingsTakenAtHead: false, ...extra });
  assert.deepEqual(of(findings(), { autoLandWait: row("vortex_not_green") }), ["waiting", "cyclone_due", "cyclone"]);
  assert.deepEqual(of(findings({ cycloneFindingsTakenAtHead: true })), ["waiting", "cyclone_due", "cyclone"]);
  assert.deepEqual(of(findings(), { cyclonePatchOff: "repo_auto_patch_off", autoLandWait: row("vortex_not_green") }),
    ["attention", "vortex_findings_need_person", "person"]);
  const red = { ciStatus: "failure" as const, checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } };
  assert.deepEqual(of(findings(red)), ["progressing", "cyclone_due", "cyclone"]);
  assert.deepEqual(of(findings({ ...red, vortexReview: settledAt(10) })), ["attention", "ci_failed", "person"]);
  const late = verdictFor(approved, { autoLandDecidedAt: ago(16) });
  assert.deepEqual([late.state, late.reason, late.nextMover, late.blocker],
    ["attention", "auto_land_not_deciding", "person", "Auto land has not finished a decision on this stack for 16m"]);
  const fresh = verdictFor(approved, { autoLandDecidedAt: ago(5) });
  assert.deepEqual([fresh.state, fresh.reason, fresh.escalatesAt], ["waiting", "auto_land_deciding", ago(-10)]);
});

const VERDICT_TABLE = "stack-verdict.table.json";
const MODEL_TICK_MINUTES = 15;
const OLD_HEAD = "0".repeat(40);

type ModelRead = {
  pr: "open" | "merged" | "closed";
  armed: boolean;
  off: "user" | "bounced";
  autoPatch: boolean;
  ci: "pending" | "green" | "red";
  review: "queued" | "reviewing" | "approved" | "findings";
  reviewAge: number;
  cyclone: "idle" | "queued" | "patching" | "handoff";
  claimAge: number;
  wait: "none" | "ci_pending" | "ci_failure" | "vortex_not_green" | "cyclone_running";
  waitAge: number;
  waitAtHead: boolean;
  queue: "none" | "queued" | "running" | "bounced_merge" | "bounced_moved";
  queueAge: number;
  jobWait: number;
  bounceAtHead: boolean;
  deciderAge: number;
  lookedSinceReview: boolean;
  state: string;
  reason: string;
  mover: string;
};

const MODEL_READ_COLUMNS: (keyof ModelRead)[] = [
  "pr", "armed", "off", "autoPatch", "ci", "review", "reviewAge", "cyclone", "claimAge",
  "wait", "waitAge", "waitAtHead", "queue", "queueAge", "jobWait", "bounceAtHead", "deciderAge", "lookedSinceReview",
  "state", "reason", "mover",
];

function modelAge(ticks: number): string {
  return ago(ticks * MODEL_TICK_MINUTES + 1);
}

function modelDecidedAt(read: ModelRead, settled: boolean): string {
  if (!settled) return modelAge(read.deciderAge);
  const settledMinutes = read.reviewAge * MODEL_TICK_MINUTES + 1;
  const minutes = read.lookedSinceReview
    ? (read.deciderAge > 0 ? settledMinutes - 0.5 : 0.5)
    : Math.max(settledMinutes + 1, read.deciderAge * MODEL_TICK_MINUTES + 1);
  const late = minutes >= MODEL_TICK_MINUTES;
  if (late !== (read.deciderAge > 0)) throw new Error(`no decider stamp fits ${JSON.stringify(read)}`);
  return ago(minutes);
}

function stackOfModelRead(read: ModelRead): { stack: StackDto; entries: MergeQueueEntryDto[] } {
  const settled = read.review === "approved" || read.review === "findings";
  const one = layer({
    state: read.pr === "open" ? "clean" : read.pr,
    ciStatus: read.ci === "green" ? "success" : read.ci === "red" ? "failure" : "pending",
    checks: {
      total: 1, success: read.ci === "green" ? 1 : 0, pending: read.ci === "pending" ? 1 : 0,
      failure: read.ci === "red" ? 1 : 0, failingName: read.ci === "red" ? "lint" : null,
    },
    reviewStatus: read.review === "approved" ? "approved" : read.review === "findings" ? "changes_requested" : "none",
    vortexStatus: read.review === "approved" ? "all_clear" : read.review,
    cycloneStatus: read.cyclone === "patching" ? "patching" : null,
    agentRuns: [
      ...(read.review === "reviewing" ? [{ agent: "vortex" as const, status: "reviewing" as const, sha: HEAD, pass: 1, startedAt: modelAge(0) }] : []),
      ...(read.review === "queued" ? [{ agent: "vortex" as const, status: "queued" as const, sha: HEAD, startedAt: modelAge(read.reviewAge) }] : []),
      ...(read.cyclone === "patching" ? [{ agent: "cyclone" as const, status: "patching" as const, sha: HEAD, startedAt: modelAge(read.claimAge) }] : []),
    ],
    vortexReview: {
      status: settled ? "done" : read.review as "queued" | "reviewing", skip_reason: null, pass: settled ? 1 : null,
      head_sha: HEAD, phase: null, started_at: modelAge(read.reviewAge), settled_at: settled ? modelAge(read.reviewAge) : null,
      stoppable: false, source: settled ? "pr_reviews" : "github_webhook_jobs",
    },
    ...(read.cyclone === "handoff" ? { cycloneHandoff: { headSha: HEAD, reason: "no_changes", at: modelAge(0) } } : {}),
    ...(read.review === "findings" ? { cycloneFindingsTakenAtHead: read.cyclone !== "idle" } : {}),
  });
  one.agentsBusy = deriveStackAgentsBusy(one, { nowMs: NOW });
  const bounced = read.queue === "bounced_merge" || read.queue === "bounced_moved";
  const bounceHead = read.bounceAtHead ? HEAD : OLD_HEAD;
  return {
    stack: stack([one], {
      ...(read.autoPatch ? {} : { cyclonePatchOff: "repo_auto_patch_off" as const }),
      autoEnqueueWhenReady: read.armed,
      ...(read.armed ? { autoLandDecidedAt: modelDecidedAt(read, settled) } : {}),
      autoLandOff: read.armed ? null : { reason: read.off, entryId: read.off === "bounced" ? "entry" : null, at: modelAge(0) },
      ...(read.wait === "none" ? {} : { autoLandWait: {
        reason: read.wait, prNumber: 42, headSha: read.waitAtHead ? HEAD : OLD_HEAD, since: modelAge(read.waitAge), attempts: null, detail: null,
      } }),
    }),
    entries: read.queue === "none" ? [] : [entry({
      state: bounced ? "bounced" : read.queue as "queued" | "running",
      position: bounced ? 0 : 1,
      bounceDetail: read.queue === "bounced_merge" ? { kind: "merge_failed", headSha: bounceHead, message: "merge refused" }
        : read.queue === "bounced_moved" ? { kind: "head_moved", headSha: bounceHead } : null,
      enqueuedAt: modelAge(bounced ? 1 : read.queueAge),
      attempts: read.queue === "queued" ? 0 : 1,
      claimedAt: read.queue === "queued" ? null : modelAge(bounced ? 1 : read.queueAge),
      verifyHeadSha: read.queue === "queued" ? null : bounced ? bounceHead : HEAD,
      finishedAt: bounced ? modelAge(0) : null,
      ci: read.jobWait === 0 ? null : {
        sha: HEAD, observedAt: ago(1),
        checks: [{ name: "CI scope", state: "queued", startedAt: modelAge(read.jobWait - 1), completedAt: null }],
      },
    })],
  };
}

test("every read the StackVerdict model reaches gets the verdict the model gives it (#9848)", () => {
  const table = JSON.parse(readFileSync(new URL(`./${VERDICT_TABLE}`, import.meta.url), "utf8")) as { columns: string[]; rows: unknown[][] };
  assert.deepEqual(table.columns, MODEL_READ_COLUMNS);
  assert.ok(table.rows.length > 1000, `${VERDICT_TABLE} has ${table.rows.length} rows`);
  const differ: string[] = [];
  for (const row of table.rows) {
    const read = Object.fromEntries(MODEL_READ_COLUMNS.map((column, index) => [column, row[index]])) as ModelRead;
    const { stack: one, entries } = stackOfModelRead(read);
    const verdict = stackVerdict(one, entries, {}, NOW);
    const got = `${verdict.state}/${verdict.reason}/${verdict.nextMover ?? "none"}`;
    const want = `${read.state}/${read.reason}/${read.mover}`;
    if (got !== want) differ.push(`${JSON.stringify(row)}: the rule says ${got}`);
  }
  assert.deepEqual(differ.slice(0, 5), [], `${differ.length} of ${table.rows.length} reads differ`);
});
