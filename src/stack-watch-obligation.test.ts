import assert from "node:assert/strict";
import { test } from "node:test";
import type { StackDto, StackLayerDto } from "./stack-dto.js";
import { STACK_WATCH_NOT_DONE_SENTENCE, stackTerminalReason, stackWatchBackgroundCommand, stackWatchObligation } from "./stack-watch-obligation.js";

const stackId = "11111111-1111-4111-8111-111111111111";

test("stack watch background command carries the bounce cursor so a restart skips a handled bounce", () => {
  assert.equal(stackWatchBackgroundCommand(stackId), `mg stack watch ${stackId}`);
  assert.equal(stackWatchBackgroundCommand(stackId, { bounceId: null, afterFinishedAt: null }), `mg stack watch ${stackId}`);
  const cursor = { enrolledHeadSha: "a".repeat(40), bounceId: "bounce-1", afterFinishedAt: "2026-10-18T10:00:00.000Z" };
  const restart = `mg stack watch ${stackId} --bounce-id bounce-1 --after-finished-at 2026-10-18T10:00:00.000Z`;
  assert.equal(stackWatchBackgroundCommand(stackId, cursor), restart);
  const watch = stackWatchObligation({
    stackId, terminal: null, cursor, attention: { prNumber: 7, blocker: "Auto land off after merge_failed bounce" },
  });
  assert.equal(watch.next?.background, restart);
  assert.ok(watch.message.includes(`start \`${restart} --head <pushed-sha>\``));
  assert.ok(watch.message.includes(`If you handle it without a push (for example by turning Auto land back on), start \`${restart}\``));
});

const HEAD = "a".repeat(40);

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

function unitStack(layers: StackLayerDto[], unit: Partial<NonNullable<StackDto["unit"]>> = {}): StackDto {
  return {
    ...stack(layers), trunkBranch: "mg-stack-79",
    unit: {
      id: "unit", uNumber: 79, state: "growing", branch: "mg-stack-79", landTarget: "main", members: [],
      landPrNumber: null, landingBlockReason: null, landPr: null, ...unit,
    },
  };
}

test("terminal states: only merged/closed layers with a landed, abandoned, or absent unit end the watch", () => {
  const merged = layer({ state: "merged" });
  const closed = layer({ state: "closed", prNumber: 43, position: 1 });
  assert.equal(stackTerminalReason(null), "not_found");
  assert.equal(stackTerminalReason({ ...stack(), archivedAt: "2026-09-28T00:00:00Z" }), "archived");
  assert.equal(stackTerminalReason(stack([merged])), "landed");
  assert.equal(stackTerminalReason(unitStack([merged], { state: "landed" })), "landed");
  assert.equal(stackTerminalReason(stack([merged, closed])), "closed");
  assert.equal(stackTerminalReason(unitStack([merged], { state: "abandoned" })), "closed");
  assert.equal(stackTerminalReason(stack([layer()])), null);
  assert.equal(stackTerminalReason(stack([layer({ prNumber: 0 })])), null);
  assert.equal(stackTerminalReason(stack([])), null);
  assert.equal(stackTerminalReason(stack([merged, layer({ prNumber: 43, position: 1, state: "conflict" })])), null);
  for (const state of ["open", "growing", "stale", "landing"]) {
    assert.equal(stackTerminalReason(unitStack([merged], { state })), null, state);
  }
  assert.equal(stackTerminalReason(unitStack([merged], { state: "landed", landPrNumber: 90,
    landPr: layer({ prNumber: 90, branch: "mg-land-79" }) })), null);
});

test("#8144: a CI-failed attention carries the acknowledgement into the restart command and the next stack_wait args", () => {
  const cursor = { enrolledHeadSha: "a".repeat(40), ciFailureSeen: "eyJoZWFk" };
  const restart = `mg stack watch ${stackId} --ci-failure-seen eyJoZWFk`;
  assert.equal(stackWatchBackgroundCommand(stackId, cursor), restart);
  const red = stackWatchObligation({ stackId, terminal: null, cursor, attention: { prNumber: 7, blocker: "CI failed — lint" } });
  assert.equal(red.next?.args.ci_failure_seen, "eyJoZWFk");
  assert.ok(red.message.includes(`If you handle a CI failure without a push (for example by re-running the failed job), start \`${restart}\``));
  const other = stackWatchObligation({ stackId, terminal: null, cursor, attention: { prNumber: 7, blocker: "Conflict" } });
  assert.ok(!other.message.includes("If you handle a CI failure without a push"));
});

test("#8171: the CI pending reminder carries its shown time into the restart command and the next stack_wait args", () => {
  const cursor = { enrolledHeadSha: "a".repeat(40), ciPendingSeenAt: "2026-12-01T15:39:02.000Z" };
  const restart = `mg stack watch ${stackId} --ci-pending-seen 2026-12-01T15:39:02.000Z`;
  assert.equal(stackWatchBackgroundCommand(stackId, cursor), restart);
  const reminder = stackWatchObligation({ stackId, terminal: null, cursor,
    attention: { prNumber: 7, blocker: "CI pending for 45m — a check on this head has not finished, so Auto land will not queue it" } });
  assert.equal(reminder.next?.args.ci_pending_seen, "2026-12-01T15:39:02.000Z");
  assert.ok(reminder.message.includes(`If the pending check is healthy and you leave it running, start \`${restart}\``));
  const other = stackWatchObligation({ stackId, terminal: null, cursor, attention: { prNumber: 7, blocker: "Conflict" } });
  assert.ok(!other.message.includes("If the pending check is healthy"));
  assert.ok(!reminder.message.includes("started the cancelled checks again"));
  const cancelled = stackWatchObligation({ stackId, terminal: null, cursor,
    attention: { prNumber: 7, blocker: "CI cancelled for 10m — unit did not run again, so Auto land will not queue this head" } });
  assert.ok(cancelled.message.includes(`Once you have started the cancelled checks again, start \`${restart}\``));
  assert.ok(!cancelled.message.includes("If the pending check is healthy"));
});

test("#8884: a reported queue stall carries its shown time into the restart command and the next stack_wait args", () => {
  const cursor = { enrolledHeadSha: "a".repeat(40), queueStalledSeenAt: "2026-12-10T14:18:23.000Z" };
  const restart = `mg stack watch ${stackId} --queue-stalled-seen 2026-12-10T14:18:23.000Z`;
  assert.equal(stackWatchBackgroundCommand(stackId, cursor), restart);
  const stuck = stackWatchObligation({ stackId, terminal: null, cursor,
    attention: { prNumber: 7, blocker: "Merge queue stuck: Merge queue running for 50m: no reason recorded" } });
  assert.equal(stuck.next?.args.queue_stalled_seen, "2026-12-10T14:18:23.000Z");
  assert.ok(stuck.message.includes(`Once you have told the human, start \`${restart}\``));
  const other = stackWatchObligation({ stackId, terminal: null, cursor, attention: { prNumber: 7, blocker: "Conflict" } });
  assert.ok(!other.message.includes("Once you have told the human"));
});

test("#8144 #8171: a cursor carrying both acknowledgements restarts with both flags and passes both to stack_wait", () => {
  const cursor = { enrolledHeadSha: "a".repeat(40), ciFailureSeen: "eyJoZWFk", ciPendingSeenAt: "2026-12-01T15:39:02.000Z" };
  const restart = `mg stack watch ${stackId} --ci-failure-seen eyJoZWFk --ci-pending-seen 2026-12-01T15:39:02.000Z`;
  assert.equal(stackWatchBackgroundCommand(stackId, cursor), restart);
  const red = stackWatchObligation({ stackId, terminal: null, cursor, attention: { prNumber: 7, blocker: "CI failed — lint" } });
  assert.equal(red.next?.args.ci_failure_seen, "eyJoZWFk");
  assert.equal(red.next?.args.ci_pending_seen, "2026-12-01T15:39:02.000Z");
  assert.ok(red.message.includes("If you handle a CI failure without a push"));
  assert.ok(!red.message.includes("If the pending check is healthy"));
  const reminder = stackWatchObligation({ stackId, terminal: null, cursor,
    attention: { prNumber: 7, blocker: "CI pending for 45m — a check on this head has not finished, so Auto land will not queue it" } });
  assert.ok(reminder.message.includes(`If the pending check is healthy and you leave it running, start \`${restart}\``));
  assert.ok(!reminder.message.includes("If you handle a CI failure without a push"));
});

test("the obligation: not-done sentence first, exact next call, done only for terminal reasons", () => {
  const open = stackWatchObligation({ stackId: "stack", terminal: null,
    cursor: { enrolledHeadSha: HEAD, afterFinishedAt: null, bounceId: "b1" }, status: "waiting" });
  assert.equal(open.done, false);
  assert.equal(open.until, "landed");
  assert.equal(open.reason, "open");
  assert.ok(open.message.startsWith(STACK_WATCH_NOT_DONE_SENTENCE));
  assert.match(open.message, /A clean push, a submit, or one merged layer does not finish it/);
  assert.deepEqual(open.next, { tool: "stack_wait", command: "mg stack wait stack --json", background: "mg stack watch stack --bounce-id b1",
    args: { stack_id: "stack", enrolled_head_sha: HEAD, after_finished_at: null, bounce_id: "b1", timeout_s: 45 } });
  assert.match(open.message, /If your host has a confirmed notification that resumes this task/);
  assert.match(open.message, /a process left running is not a notification/);
  assert.match(open.message, /it cannot wake an agent by itself/);
  assert.match(open.message, /Without a confirmed notification, keep using stack_wait with the returned cursor/);
  const attention = stackWatchObligation({ stackId: "stack", terminal: null, status: "attention", attention: { prNumber: 12, blocker: "Conflict" } });
  assert.match(attention.message, /or start `mg stack watch stack --head <pushed-sha>` in the background/);
  const limited = stackWatchObligation({ stackId: "stack", terminal: null, status: "rate_limited", retryAfterSeconds: 9 });
  assert.equal(limited.reason, "rate_limited");
  assert.match(limited.message, /Wait 9s first/);
  const failed = stackWatchObligation({ stackId: "stack", terminal: null, status: "failed" });
  assert.equal(failed.done, false);
  assert.match(failed.message, /does not end the task/);
  assert.equal(stackWatchObligation({ stackId: "stack", terminal: null, unread: true }).reason, "unread");
  assert.match(stackWatchObligation({ stackId: "stack", terminal: null, freshCursor: true }).message, /keep passing that cursor/);
  for (const terminal of ["landed", "closed", "archived", "not_found"] as const) {
    const done = stackWatchObligation({ stackId: "stack", terminal, status: "failed" });
    assert.deepEqual({ done: done.done, reason: done.reason, next: done.next }, { done: true, reason: terminal, next: null });
    assert.doesNotMatch(done.message, /Your task is not done/);
  }
});
