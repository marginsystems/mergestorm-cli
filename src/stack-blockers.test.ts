import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_LAND_WAITS } from "./stack-dto.js";
import type {
  AutoLandOffReason, AutoLandWaitReason, AutoLandWaitReasonOf, MergeQueueBatchCiCheckState, MergeQueueEntryDto, StackDto, StackLayerDto,
} from "./stack-dto.js";
import {
  stackBlockerClockEdges,
  AUTO_LAND_VORTEX_THROTTLED_BLOCKER,
  CI_DID_NOT_FINISH_BLOCKER,
  VORTEX_FINDINGS_NEED_PERSON,
  agentsCannotClear,
  autoFixCiActive,
  autoResolveActive,
  conflictLiveParent,
  conflictRepairSteps,
  cycloneStatusWords,
  ciFailureSeenAfterRead,
  decodeCiFailureSeen,
  encodeCiFailureSeen,
  ciPendingReminderSeen,
  stackBlockers,
  stackBlockersSummary,
  type StackBlockerReason,
} from "./stack-blockers.js";
import { mergeQueueWait, queueAwaitsLiveCi, queueStalledSeen } from "./stack-queue-wait.js";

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

function stack(layers: StackLayerDto[] = [layer()], overrides: Partial<StackDto> = {}): StackDto {
  return { id: "stack", owner: "owner", repo: "repo", trunkBranch: "main", landTarget: "main", archivedAt: null,
    cycloneConflictOff: "account_auto_resolve_off", layers, ...overrides };
}

function timeoutBounce(): MergeQueueEntryDto {
  return {
    id: "bounce", stackId: "stack", owner: "owner", repo: "repo", state: "bounced", position: 0,
    waitReason: null, bounceReason: null,
    bounceDetail: { kind: "ci_timeout", headSha: HEAD, message: "Checks stayed in flight on aaaaaaa for 30 minutes" },
    enqueuedBy: "agent", enqueuedVia: "cli", enqueuedAt: "2026-01-01T00:00:00Z", attempts: 1,
    landedPrNumbers: [], verifyHeadSha: HEAD, verifyBaseSha: null, finishedAt: "2026-01-01T00:31:00Z",
  };
}

const green = { total: 2, success: 2, pending: 0, failure: 0, failingName: null };
const pending = { total: 2, success: 1, pending: 1, failure: 0, failingName: null };

function offStack(reason: AutoLandOffReason, overrides: Partial<StackDto> = {}): StackDto {
  return stack([layer()], { autoEnqueueWhenReady: false,
    autoLandOff: { reason, entryId: null, at: "2026-01-01T00:10:00Z" }, ...overrides });
}

test("the status line says a held fix was held and why, and repeats any other Cyclone status as it is", () => {
  const held = "rewrites existing test assertions (src/a.test.ts: removes or renames a test)";
  assert.equal(
    cycloneStatusWords(layer({ cycloneStatus: "held", cycloneHandoff: { headSha: HEAD, reason: "fix_held", at: null, detail: held } })),
    `held its fix, not pushed (${held})`,
  );
  assert.equal(
    cycloneStatusWords(layer({ cycloneStatus: "held", cycloneHandoff: { headSha: "b".repeat(40), reason: "fix_held", at: null, detail: held } })),
    "held its fix, not pushed",
  );
  assert.equal(cycloneStatusWords(layer({ cycloneStatus: "failed" })), "failed");
  assert.equal(cycloneStatusWords(layer({ cycloneStatus: "patching" })), "patching");
  assert.equal(cycloneStatusWords(layer()), null);
});

test("a CI fix Cyclone held on purpose is named as held, with the reason, and not as a failed CI fix", () => {
  const redCi = { ciStatus: "failure" as const, checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } };
  const held = "rewrites existing test assertions (src/a.test.ts: removes or renames a test)";
  const note = (handoff: StackLayerDto["cycloneCiHandoff"]) => {
    const repair = stackBlockers(stack([layer({ ...redCi, cycloneCiHandoff: handoff })])).repair;
    return repair?.kind === "ci_failure" ? repair.note : null;
  };
  assert.equal(
    note({ headSha: HEAD, reason: "ci_fix_held", at: null, detail: held }),
    `Cyclone tried to fix this failing CI at ${HEAD} and left it for a person (Cyclone wrote a CI fix and held it on purpose, so it pushed nothing: ${held}), so it will not try this head again.`,
  );
  assert.equal(
    note({ headSha: HEAD, reason: "ci_fix_held", at: null }),
    `Cyclone tried to fix this failing CI at ${HEAD} and left it for a person (Cyclone wrote a CI fix and held it on purpose, so it pushed nothing), so it will not try this head again.`,
  );
  assert.equal(
    note({ headSha: HEAD, reason: "ci_unresolved", at: null, detail: "boom" }),
    `Cyclone tried to fix this failing CI at ${HEAD} and left it for a person (Cyclone's CI fix failed), so it will not try this head again.`,
  );
});

test("a conflict hand-off names whether Cyclone retries the head", () => {
  const note = (reason: string) => {
    const repair = stackBlockers(stack([layer({ mergeable: false, mergeableState: "dirty", cycloneConflictHandoff: { headSha: HEAD, reason, at: null } })], { cycloneConflictOff: undefined })).repair;
    return repair?.kind === "merge_conflict" ? repair.note ?? null : null;
  };
  for (const reason of ["credits_exhausted", "auto_resolve_daily_cap"]) {
    assert.match(note(reason) ?? "", new RegExp(`^Cyclone did not start on this conflict at ${HEAD} \\(.+\\)\\. It tries this head again later, waiting longer after each try that is stopped the same way\\.$`), reason);
  }
  for (const reason of ["conflict_needs_person", "conflict_unresolved", "run_deadline", "no_billing", "policy_owner_changed"]) {
    assert.match(note(reason) ?? "", /so it will not try this head again\.$/, reason);
  }
  const off = stackBlockers(stack([layer({ mergeable: false, mergeableState: "dirty", cycloneConflictHandoff: { headSha: HEAD, reason: "credits_exhausted", at: null } })], { cycloneConflictOff: "stack_auto_resolve_off" })).repair;
  assert.match(off?.kind === "merge_conflict" ? off.note ?? "" : "", /so it will not try this head again\.$/);
});

const H1 = "332a61e".padEnd(40, "1");
const H2 = "827099e".padEnd(40, "2");
const H3 = "9c3b8f0".padEnd(40, "3");
const NOW = Date.parse("2026-10-18T10:44:00Z");

function review(head: string) {
  return { status: "done" as const, skip_reason: null, pass: 1, head_sha: head, phase: null,
    started_at: null, stoppable: false, source: "pr_reviews" as const };
}

function stack8Layer(overrides: Partial<StackLayerDto> & Pick<StackLayerDto, "prNumber" | "position" | "branch" | "headSha">): StackLayerDto {
  return {
    parentBranch: "mg-stack-8", state: "clean",
    openedAt: null, mergedAt: null, closedAt: null, additions: null, deletions: null,
    openAdditions: null, openDeletions: null, title: null, htmlUrl: null,
    ciStatus: "success", reviewStatus: "approved", checks: null, vortexStatus: "all_clear",
    cycloneStatus: null, conflictDetail: null, lastRestackedSha: null,
    mergeable: true, mergeableState: "clean", mergeableHeadSha: overrides.headSha,
    vortexReview: review(overrides.headSha!),
    ...overrides,
  };
}

function findings(prNumber: number, position: number, branch: string, headSha: string, parentBranch: string,
  reviewStatus: StackLayerDto["reviewStatus"], extra: Partial<StackLayerDto> = {}): StackLayerDto {
  return stack8Layer({
    prNumber, position, branch, headSha, parentBranch, reviewStatus, vortexStatus: "findings",
    agentRuns: [{ agent: "vortex", status: "findings", sha: headSha, findingCount: 2 }],
    ...extra,
  });
}

function stack8(overrides: { layers?: StackLayerDto[] } & Partial<StackDto> = {}): StackDto {
  return {
    id: "8f161154-5544-400c-91fe-6b1fdeff7354", owner: "marginsystems", repo: "mergestorm-agent-mac",
    trunkBranch: "mg-stack-8", landTarget: "main", archivedAt: null,
    autoEnqueueWhenReady: true, autoPatchOverride: false, cyclonePatchOff: "stack_auto_patch_off",
    autoLandWait: { reason: "vortex_not_green", prNumber: 1088, headSha: H2, since: "2026-10-18T09:15:38Z", attempts: null, detail: null },
    layers: [
      stack8Layer({ prNumber: 1087, position: 0, branch: "mac/one", headSha: H1 }),
      findings(1088, 1, "mac/two", H2, "mac/one", "changes_requested"),
      findings(1089, 2, "mac/three", H3, "mg-park-8-g1", "reviewed"),
    ],
    ...overrides,
  } as StackDto;
}

test("stack 8: findings on layer 2 with auto-patch off are attention behind a clean candidate", () => {
  const result = stackBlockers(stack8(), [], {}, NOW);
  assert.deepEqual(result.currentCandidate, { prNumber: 1087, headSha: H1 });
  assert.deepEqual(result.attention, { prNumber: 1088, headSha: H2, blocker: VORTEX_FINDINGS_NEED_PERSON, bounceKind: null });
  assert.equal(result.repair?.kind, "vortex_findings");
  assert.equal(result.repair?.prNumber, 1088);
  assert.equal(result.agents?.prNumber, 1088);
  assert.deepEqual(result.issues, [{ prNumber: 1089, headSha: H3, blocker: VORTEX_FINDINGS_NEED_PERSON, bounceKind: null }]);
  assert.equal(
    stackBlockersSummary(result.attention, result.issues, result.busy, result.landGatePending, null, result.queueWait),
    ` · blocked: #1088 ${VORTEX_FINDINGS_NEED_PERSON} · issues: #1089 ${VORTEX_FINDINGS_NEED_PERSON}`,
  );
});

test("clearing one blocker surfaces the next layer's blocker on the next read", () => {
  const before = stack8();
  before.layers[2] = stack8Layer({ prNumber: 1089, position: 2, branch: "mac/three", headSha: H3, parentBranch: "mg-park-8-g1",
    ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "swift test" } });
  const first = stackBlockers(before, [], {}, NOW);
  assert.equal(first.attention?.prNumber, 1088);
  assert.deepEqual(first.issues.map((issue) => issue.prNumber), [1089]);
  const after = structuredClone(before);
  after.layers[1] = stack8Layer({ prNumber: 1088, position: 1, branch: "mac/two", headSha: H2, parentBranch: "mac/one" });
  after.autoLandWait = null;
  const next = stackBlockers(after, [], {}, NOW);
  assert.deepEqual(next.attention, { prNumber: 1089, headSha: H3, blocker: "CI failed — swift test", bounceKind: null });
  assert.equal(next.repair?.kind, "ci_failure");
  assert.deepEqual(next.issues, []);
});

test("a blocked layer an agent is working is skipped for the next blocked layer", () => {
  const base = stack8();
  base.layers[0] = stack8Layer({ prNumber: 1087, position: 0, branch: "mac/one", headSha: H1, ciStatus: "failure",
    cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: H1 }] });
  const result = stackBlockers(base, [], {}, NOW);
  assert.deepEqual(result.attention, { prNumber: 1088, headSha: H2, blocker: VORTEX_FINDINGS_NEED_PERSON, bounceKind: null });
  assert.equal(result.repair?.kind, "vortex_findings");
  assert.equal(result.agents?.prNumber, 1088);
  assert.deepEqual(result.busy, []);
});

test("a stack whose only blocked layer is being patched stays held", () => {
  const base = stack8({ autoLandWait: null });
  base.layers[1] = findings(1088, 1, "mac/two", H2, "mac/one", "changes_requested", {
    ciStatus: "failure", cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: H2 }],
  });
  base.layers[2] = stack8Layer({ prNumber: 1089, position: 2, branch: "mac/three", headSha: H3, parentBranch: "mg-park-8-g1" });
  const result = stackBlockers(base, [], {}, NOW);
  assert.equal(result.attention, null);
});

type Shape = "clean" | "ci" | "findings" | "draft" | "conflict" | "warnings";

const BLOCKING_SHAPES: readonly Shape[] = ["ci", "findings", "draft", "conflict", "warnings"];

function shaped(prNumber: number, position: number, shape: Shape, busy: boolean): StackLayerDto {
  const branch = `mac/${position}`;
  const headSha = String(position + 1).repeat(40);
  const parentBranch = position === 0 ? "mg-stack-8" : position === 1 ? "mac/0" : "mg-park-8-g1";
  const agent: Partial<StackLayerDto> = busy
    ? { cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: headSha }] }
    : {};
  switch (shape) {
    case "ci": return stack8Layer({ prNumber, position, branch, headSha, parentBranch, ciStatus: "failure", ...agent });
    case "findings": return findings(prNumber, position, branch, headSha, parentBranch, "changes_requested", agent);
    case "warnings": return findings(prNumber, position, branch, headSha, parentBranch, "reviewed", agent);
    case "draft": return stack8Layer({ prNumber, position, branch, headSha, parentBranch, draft: true, ...agent });
    case "conflict": return stack8Layer({ prNumber, position, branch, headSha, parentBranch, state: "conflict", ...agent });
    default: return stack8Layer({ prNumber, position, branch, headSha, parentBranch, ...agent });
  }
}

test("invariant: attention is the lowest blocked layer no agent works, and never null while Auto land waits on one", () => {
  const shapes: Shape[] = ["clean", "ci", "findings", "draft", "conflict", "warnings"];
  let waitedOnActionable = 0;
  for (const s0 of shapes) for (const s1 of shapes) for (const s2 of shapes) {
    for (const busyMask of [0, 1, 2, 4, 7]) {
      const shapesHere = [s0, s1, s2];
      const busyAt = (index: number) => (busyMask & (1 << index)) !== 0;
      const layers = shapesHere.map((shape, index) => shaped(1087 + index, index, shape, busyAt(index)));
      const blocked = shapesHere.flatMap((shape, index) => BLOCKING_SHAPES.includes(shape) ? [index] : []);
      const waited = blocked.length ? layers[blocked[0]!]! : null;
      const result = stackBlockers(stack8({
        layers,
        autoLandWait: waited
          ? { reason: "vortex_not_green", prNumber: waited.prNumber, headSha: waited.headSha!, since: "2026-10-18T09:15:38Z", attempts: null, detail: null }
          : null,
      }), [], {}, NOW);
      const actionable = blocked.filter((index) => !busyAt(index));
      const label = `${shapesHere.join("/")} busy=${busyMask}`;
      if (!actionable.length) {
        assert.equal(result.attention, null, label);
        continue;
      }
      assert.equal(result.attention?.prNumber, 1087 + actionable[0]!, label);
      if (waited && actionable.includes(blocked[0]!)) waitedOnActionable += 1;
    }
  }
  assert.ok(waitedOnActionable > 100, `only ${waitedOnActionable} cases waited on an actionable layer`);
});

const SETTLED = "2026-10-20T10:00:00Z";
const settledPlus = (minutes: number) => Date.parse(SETTLED) + minutes * 60_000;

function reviewedAt(reviewStatus: StackLayerDto["reviewStatus"], overrides: Partial<StackLayerDto> = {}): StackLayerDto {
  return layer({
    vortexStatus: "findings", reviewStatus,
    vortexReview: { status: "done", skip_reason: null, pass: 1, head_sha: HEAD, phase: null, started_at: null,
      stoppable: false, source: "pr_reviews", settled_at: SETTLED },
    agentRuns: [],
    ...overrides,
  });
}

test("a conflict on a branch named breeze/ gets the same merge steps as any other branch", () => {
  const breeze = stackBlockers(stack([layer({ branch: "breeze/fix-login-ab12", prNumber: 77, mergeable: false, mergeableState: "dirty" })]));
  const repair = breeze.repair?.kind === "merge_conflict" ? breeze.repair : null;
  assert.equal(repair?.steps, conflictRepairSteps("breeze/fix-login-ab12", "main"));
  assert.equal("publishedBy" in (repair ?? {}), false);
  assert.doesNotMatch(repair?.steps ?? "", /open_pull_request|fetch_repository/);
});

test("a failed restack of a branch named breeze/ gets the same merge steps as any other branch", () => {
  const failed = stackBlockers(stack([layer({
    branch: "breeze/fix-login-ab12", prNumber: 77, state: "needs_restack",
    restackError: { kind: "checkout_failed", detail: "boom", headSha: HEAD, attemptedAt: "2026-01-01T00:00:00Z", attempts: 3, backupRef: null },
  })]));
  const repair = failed.repair?.kind === "restack_failed" ? failed.repair : null;
  assert.equal("publishedBy" in (repair ?? {}), false);
  assert.match(repair?.steps ?? "", /^Mergestorm could not restack breeze\/fix-login-ab12 onto main \(checkout_failed: boom\)/);
  assert.match(repair?.steps ?? "", /Merge main into breeze\/fix-login-ab12: git fetch origin/);
  assert.doesNotMatch(repair?.steps ?? "", /open_pull_request|fetch_repository|git rebase/);
});

function throttledWaitStack(layerOverrides: Partial<StackLayerDto>, since = "2026-11-20T16:17:29Z"): StackDto {
  return stack([layer({
    prNumber: 289, ciStatus: "none", reviewStatus: "reviewed", vortexStatus: "throttled",
    vortexReview: { status: "done", head_sha: HEAD, pass: 1, skip_reason: null, settled_at: since } as StackLayerDto["vortexReview"],
    cycloneHandoff: { headSha: HEAD, reason: "hold", at: since },
    agentRuns: [{ agent: "vortex", status: "throttled", sha: HEAD, pass: 1 }],
    ...layerOverrides,
  })], {
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "vortex_not_green", prNumber: 289, headSha: HEAD, since, attempts: null, detail: null },
  });
}

const NEXT = "b".repeat(40);

function bounce(overrides: Partial<MergeQueueEntryDto> = {}): MergeQueueEntryDto {
  return {
    id: "bounce", stackId: "stack", owner: "owner", repo: "repo", state: "bounced", position: 0,
    waitReason: null, bounceReason: null, bounceDetail: { kind: "ci_failure", headSha: HEAD, failingCheck: "lint" },
    enqueuedBy: "agent", enqueuedVia: "cli", enqueuedAt: "2026-01-01T00:00:00Z", attempts: 1,
    landedPrNumbers: [], verifyHeadSha: NEXT, verifyBaseSha: null, finishedAt: "2026-01-01T00:01:00Z",
    ...overrides,
  };
}

const redCi = { ciStatus: "failure" as const, checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } };

const reviewing = (head: string) => ({
  status: "reviewing" as const, skip_reason: null, pass: 2, head_sha: head, phase: null,
  started_at: null, stoppable: true, source: "pr_reviews" as const,
});

const done = (head: string) => ({ ...reviewing(head), status: "done" as const, stoppable: false });

const dirtyMain = { mergeable: false, mergeableState: "dirty" };

const vortexBusy = { vortexStatus: "reviewing" as const, vortexReview: reviewing(HEAD),
  agentRuns: [{ agent: "vortex" as const, status: "reviewing", sha: HEAD }] };

const cycloneBusy = { cycloneStatus: "patching" as const, agentRuns: [{ agent: "cyclone" as const, status: "patching", sha: HEAD }] };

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

function unitStack(layers: StackLayerDto[], unit: Partial<NonNullable<StackDto["unit"]>> = {}): StackDto {
  return {
    ...stack(layers), trunkBranch: "mg-stack-79",
    unit: {
      id: "unit", uNumber: 79, state: "growing", branch: "mg-stack-79", landTarget: "main", members: [],
      landPrNumber: null, landingBlockReason: null, landPr: null, ...unit,
    },
  };
}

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

function mergeabilitySettle(prNumber: number, headSha: string): NonNullable<StackDto["autoEnqueueSettle"]> {
  return { action: "mergeability", prNumber, headSha, startedAt: "2026-10-02T00:00:00Z" };
}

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

const OLDER = "0".repeat(40);

function approvedWait(settledAtMs: number, overrides: Partial<NonNullable<StackDto["autoLandWait"]>> = {}): StackDto {
  return waiting("vortex_not_green", overrides, [layer({
    vortexStatus: "all_clear",
    vortexReview: { status: "done", head_sha: HEAD, pass: 2, skip_reason: null, settled_at: new Date(settledAtMs).toISOString() } as StackLayerDto["vortexReview"],
  })]);
}

const stalledPatch = (startedMinutesAgo: number, nowMs: number) => changesRequested({
  cycloneStatus: "patching",
  cycloneFindingsTakenAtHead: true,
  agentRuns: [{ agent: "cyclone", status: "patching", sha: OLDER, startedAt: new Date(nowMs - startedMinutesAgo * MINUTE).toISOString() }],
  agentsBusy: undefined,
});

const changesRequested = (extra: Partial<StackLayerDto> = {}) => layer({
  vortexStatus: "findings", reviewStatus: "changes_requested", vortexReview: done(HEAD), ...extra,
});

const importantFindings = (extra: Partial<StackLayerDto> = {}) => layer({
  vortexStatus: "findings", reviewStatus: "reviewed", vortexReview: done(HEAD), ...extra,
});

const QUEUE_NOW = Date.parse("2026-01-01T02:00:00Z");

function minutesBefore(minutes: number): string {
  return new Date(QUEUE_NOW - minutes * 60_000).toISOString();
}

const autoResolveOn = (layers: StackLayerDto[]): StackDto => ({ ...stack(layers), cycloneConflictOff: undefined });

const restackConflict = {
  state: "conflict" as const, conflictDetail: "conflict in api/src/a.ts",
  restackError: { kind: "rebase_conflict" as const, detail: "conflict in api/src/a.ts", headSha: HEAD,
    attemptedAt: new Date(Date.now() - 30_000).toISOString(), attempts: 1, backupRef: null },
};

const conflictHandoff = (reason = "conflict_needs_person") => ({ cycloneConflictHandoff: { headSha: HEAD, reason, at: null } });

const autoFixCiOff = (layers: StackLayerDto[]): StackDto => ({ ...stack(layers), cycloneCiOff: "stack_auto_fix_ci_off" });

const ciHandoff = (reason = "ci_unverified") => ({ cycloneCiHandoff: { headSha: HEAD, reason, at: null } });

test("the summary tells the watcher to act on a held blocker only after the agents", () => {
  const held = stackBlockers(stack([layer({ ...dirtyMain, ...vortexBusy, cycloneStatus: "patching",
    agentRuns: [{ agent: "vortex", status: "reviewing", sha: HEAD }, { agent: "cyclone", status: "patching", sha: HEAD }] })]));
  assert.equal(held.attention, null);
  assert.deepEqual(held.held?.waitingOn, ["cyclone"]);
  assert.equal(stackBlockersSummary(held.held, held.issues, held.busy, null, held.held?.actAfter ?? null),
    " · blocked after the agents: #42 Merge conflicts vs main (plan the fix; act once Cyclone patches finish and the watch returns attention)");
});

test("the live parent is the open sibling below, not the unit, trunk, or a park freeze", () => {
  const bottom = layer({ branch: "feat/a", parentBranch: "mg-stack-79", prNumber: 1, position: 1 });
  const middle = layer({ branch: "feat/b", parentBranch: "feat/a", prNumber: 2, position: 2 });
  const top = layer({ branch: "feat/c", parentBranch: "mg-park-79-g1", prNumber: 3, position: 3, state: "conflict",
    restackError: { kind: "rebase_conflict", detail: "x", headSha: HEAD, attemptedAt: "", attempts: 1, backupRef: null,
      from: { branch: "mg-park-79-g1", oldSha: NEXT } } });
  const s = unitStack([bottom, middle, top]);
  assert.equal(conflictLiveParent(s, top), "feat/b");
  assert.equal(conflictLiveParent(s, middle), "feat/a");
  assert.equal(conflictLiveParent(s, bottom), "mg-stack-79");
  const promoted = unitStack([bottom, middle, top], { members: [{ prNumber: 2, branch: "feat/b", position: 2,
    promotedHeadSha: HEAD, promotedAt: "", seamState: "approved", seamReviewedSha: null, openedAt: null, mergedAt: null,
    closedAt: null, additions: null, deletions: null, openAdditions: null, openDeletions: null }] });
  assert.equal(conflictLiveParent(promoted, top), "feat/a");
  const staleFrom = unitStack([layer({ ...middle, state: "merged" }), layer({ ...top, restackError: { ...top.restackError!,
    from: { branch: "feat/b", oldSha: NEXT } } })]);
  assert.equal(conflictLiveParent(staleFrom, staleFrom.layers[1]!), "mg-stack-79");
  const parkOnly = { ...stack([layer({ ...top, restackError: null })]), trunkBranch: "mg-park-1-g1" };
  assert.equal(conflictLiveParent(parkOnly, parkOnly.layers[0]!), null);
  assert.match(conflictRepairSteps("feat/c", null), /unknown .*stop and tell the human/);
  for (const candidate of [s, promoted, staleFrom]) {
    for (const l of candidate.layers) assert.doesNotMatch(conflictLiveParent(candidate, l) ?? "", /^mg-park-/);
  }
});

test("merge-conflict and CI repairs; a busy hold carries no repair", () => {
  const dirty = layer({ branch: "feat/b", parentBranch: "feat/a", prNumber: 2, position: 2, mergeable: false, mergeableState: "dirty" });
  const bottom = layer({ branch: "feat/a", parentBranch: "mg-stack-79", prNumber: 1, position: 1, state: "merged" });
  const s = unitStack([bottom, dirty]);
  const conflict = stackBlockers(s);
  assert.equal(conflict.repair?.kind, "merge_conflict");
  assert.equal(conflict.repair && "liveParent" in conflict.repair ? conflict.repair.liveParent : undefined, "mg-stack-79");
  const ci = stackBlockers(stack([layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } })]));
  assert.deepEqual(ci.repair && { kind: ci.repair.kind, branch: ci.repair.branch, failingCheck: "failingCheck" in ci.repair ? ci.repair.failingCheck : null },
    { kind: "ci_failure", branch: "feature", failingCheck: "lint" });
  assert.match(ci.repair!.steps, /gh run view <run-id> --log-failed/);
  const held = stackBlockers(stack([layer({ ciStatus: "failure", cycloneStatus: "patching" })]));
  assert.equal(held.attention, null);
  assert.equal(held.repair, null);
  assert.equal(stackBlockers(stack([layer({ draft: true })])).repair, null);
});

test("a missing land PR is not raised while the gate only waits, on an open layer, or once the unit is finished", () => {
  const merged = layer({ state: "merged", prNumber: 42, position: 1 });
  const reason = "landing blocked: land_pr_unavailable: Validation Failed: head invalid";
  const quiet = (s: StackDto) => assert.equal(stackBlockers(s).attention, null);
  quiet(unitStack([merged], { state: "growing", landingBlockReason: "landing blocked: ci_pending on land PR #2874" }));
  quiet(unitStack([merged], { state: "growing", landingBlockReason: null }));
  quiet(unitStack([merged], { state: "landed", landingBlockReason: reason }));
  quiet(unitStack([merged], { state: "abandoned", landingBlockReason: reason }));
  quiet({ ...unitStack([merged], { state: "growing", landingBlockReason: reason }), archivedAt: "2026-10-02T00:00:00Z" });
  quiet(unitStack([merged, layer({ prNumber: 43, position: 2 })], { state: "growing", landingBlockReason: reason }));
  quiet(unitStack([merged], { state: "growing", landPrNumber: 2874, landingBlockReason: reason,
    landPr: layer({ branch: "mg-stack-79", prNumber: 2874, position: 2, state: "merged" }) }));
  const open = layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 2 });
  assert.equal(stackBlockers(unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: open, landingBlockReason: reason }))
    .repair?.kind, undefined);
});

test("a land PR a person closed asks the human instead of telling an agent to open it again (#10617)", () => {
  const merged = layer({ state: "merged", prNumber: 42, position: 1 });
  const closedLand = layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 2, state: "closed" });
  const reason = "landing blocked: land_pr_closed: land PR #2874 was closed without merging at abcdef0, " +
    "so it stays closed until someone opens it again or a push moves mg-stack-79";
  const byGate = { ...unitStack([merged], { state: "growing", landPrNumber: 2874, landingBlockReason: reason }), autoEnqueueWhenReady: true };
  const autoLandOff = { ...unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: closedLand }), autoEnqueueWhenReady: false };
  for (const s of [byGate, autoLandOff]) {
    const { attention, repair } = stackBlockers(s);
    assert.equal(attention?.prNumber, 2874);
    assert.match(attention?.blocker ?? "", /^Closed without merging: land PR #2874/);
    assert.equal(repair?.kind, "land_pr_closed");
    assert.match(repair?.steps ?? "", /ask the human whether this work should still land/);
    assert.match(repair?.steps ?? "", /mg stack ensure-land-pr \S+ --reopen/);
  }
  const pushedAfterClose = { ...autoLandOff, autoEnqueueWhenReady: true };
  assert.equal(stackBlockers(pushedAfterClose).attention, null);
  const reopened = unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: { ...closedLand, state: "clean" }, landingBlockReason: reason });
  assert.equal(stackBlockers(reopened).attention, null);
  assert.equal(stackBlockers(reopened).repair, null);
});

test("a failed land gate on a land PR that Cyclone is patching holds in progress with no repair", () => {
  const land = layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 1, cycloneStatus: "patching" });
  const blockers = stackBlockers(unitStack([land], { state: "landing", landPrNumber: 2874,
    landingBlockReason: "landing blocked: ci_failure on land PR #2874" }));
  assert.equal(blockers.attention, null);
  assert.equal(blockers.repair, null);
  assert.deepEqual(blockers.busy.map((entry) => entry.agent), ["cyclone"]);
});

test("the unit land PR on the owned trunk gets the same repair as any layer, against its base", () => {
  const land = layer({ branch: "mg-stack-7", parentBranch: "main", prNumber: 90, position: Number.MAX_SAFE_INTEGER,
    ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "ci/test" } });
  const s = { ...unitStack([], { branch: "mg-stack-7", state: "landing", landPrNumber: 90, landPr: land }), trunkBranch: "mg-stack-7" };
  const ci = stackBlockers(s);
  assert.equal(ci.attention?.prNumber, 90);
  assert.equal(ci.repair?.kind, "ci_failure");
  assert.equal(ci.repair?.branch, "mg-stack-7");
  assert.equal(ci.repair?.kind === "ci_failure" ? ci.repair.failingCheck : null, "ci/test");
  const dirty = stackBlockers({ ...s, unit: { ...s.unit!, landPr: { ...land, ciStatus: "success", checks: null, mergeable: false, mergeableState: "dirty" } } });
  assert.match(dirty.attention?.blocker ?? "", /^Merge conflicts/);
  assert.equal(dirty.repair?.kind, "merge_conflict");
  assert.equal(dirty.repair?.branch, "mg-stack-7");
  assert.equal(dirty.repair?.kind === "merge_conflict" ? dirty.repair.liveParent : null, "main");
  assert.match(dirty.repair?.steps ?? "", /^Merge main into mg-stack-7: .*ordinary git push \(no force\)/);
});

test("a promoted member whose stack row reconcile dropped is never the live parent", () => {
  const l2 = layer({ branch: "ms/l2", parentBranch: "mg-stack-7", prNumber: 2, position: 2, state: "conflict",
    restackError: { kind: "rebase_conflict", detail: "conflict in a.ts", headSha: HEAD, attemptedAt: "", attempts: 1, backupRef: null,
      from: { branch: "ms/l1", oldSha: NEXT } } });
  const s = unitStack([l2], { branch: "mg-stack-7", members: [{ prNumber: 1, branch: "ms/l1", position: 1,
    promotedHeadSha: HEAD, promotedAt: "", seamState: "approved", seamReviewedSha: null, openedAt: null, mergedAt: null,
    closedAt: null, additions: null, deletions: null, openAdditions: null, openDeletions: null }] });
  assert.equal(conflictLiveParent(s, l2), "mg-stack-7");
});

test("the agents-busy hold names exactly the blockers no agent run clears", () => {
  const expected: Record<StackBlockerReason, boolean> = {
    restack_conflict: true,
    restack_failed: true,
    draft_pr: true,
    merge_conflict: true,
    ci_failed: false,
    ci_billing_blocked: true,
    vortex_failed: false,
    vortex_out_of_quota: true,
    vortex_skipped: true,
    vortex_findings_need_person: false,
    seam_failed: false,
    seam_findings: false,
    seam_not_running: true,
    seam_review_stuck: true,
    seam_rereview_not_running: true,
    seam_verdict_stale: true,
    unit_abandoned: true,
    land_gate: false,
    bounce: false,
    auto_land_off: false,
    auto_land_switched_off: false,
    auto_land_ci_pending: false,
    ci_needs_approval: true,
    auto_land_members_remaining: false,
    auto_land_vortex_wait: false,
    auto_land_promote_failed: false,
    auto_land_ci_unreadable: false,
    auto_land_waited: false,
    auto_land_not_deciding: false,
    queue_stalled: false,
    cyclone_stalled: false,
    land_pr_missing: false,
    land_pr_closed: false,
  };
  for (const reason of Object.keys(expected) as StackBlockerReason[]) {
    assert.equal(agentsCannotClear(reason), expected[reason], reason);
  }
});

test("attention, held and issues carry only the published blocker fields", () => {
  const published = ["blocker", "bounceKind", "headSha", "prNumber"];
  const plain = stackBlockers(stack([layer(dirtyMain)]));
  assert.deepEqual(Object.keys(plain.attention ?? {}).sort(), published);
  const held = stackBlockers(stack([layer({ ...dirtyMain, ...cycloneBusy })]));
  assert.deepEqual(Object.keys(held.held ?? {}).sort(), ["actAfter", ...published, "waitingOn"].sort());
  for (const issue of held.issues) assert.deepEqual(Object.keys(issue).sort(), published);
});

test("autoResolveActive is off for the land PR, with the toggle off, and after a handoff at the head", () => {
  const plain = layer();
  assert.equal(autoResolveActive(autoResolveOn([plain]), plain), true);
  assert.equal(autoResolveActive(stack([plain]), plain), false);
  assert.equal(autoResolveActive(autoResolveOn([plain]), layer(conflictHandoff())), false);
  assert.equal(autoResolveActive(autoResolveOn([plain]), layer({ cycloneConflictHandoff: { headSha: NEXT, reason: "x", at: null } })), true);
  const land = { ...unitStack([plain], { landPrNumber: 42 }), cycloneConflictOff: undefined };
  assert.equal(autoResolveActive(land, plain), false);
  assert.equal(agentsCannotClear("merge_conflict", autoResolveOn([plain]), plain), false);
  assert.equal(agentsCannotClear("restack_conflict", autoResolveOn([plain]), plain), false);
  assert.equal(agentsCannotClear("restack_failed", autoResolveOn([plain]), plain), true);
  assert.equal(agentsCannotClear("merge_conflict", land, plain), true);
});

test("a CI handoff never changes the findings or conflict handoffs, and ci_failed stays agent-clearable", () => {
  assert.equal(stackBlockers(stack([changesRequested(ciHandoff())])).attention, null);
  assert.equal(stackBlockers(autoResolveOn([layer({ ...restackConflict, ...ciHandoff() })])).repair?.kind, "restack_conflict");
  const conflictRepair = stackBlockers(autoResolveOn([layer({ ...restackConflict, ...ciHandoff() })])).repair;
  assert.equal(conflictRepair?.kind === "restack_conflict" ? conflictRepair.note : "", undefined);
  assert.equal(agentsCannotClear("ci_failed", stack([layer(redCi)]), layer(redCi)), false);
  const held = stackBlockers(stack([layer({ ...redCi, ...vortexBusy, ...ciHandoff() })]));
  assert.equal(held.attention, null);
  assert.equal(held.held, null);
});

test("autoFixCiActive is off for the land PR, with the toggle off, and after a CI handoff at the head", () => {
  const plain = layer();
  assert.equal(autoFixCiActive(stack([plain]), plain), true);
  assert.equal(autoFixCiActive(autoFixCiOff([plain]), plain), false);
  assert.equal(autoFixCiActive(stack([plain]), layer(ciHandoff())), false);
  assert.equal(autoFixCiActive(stack([plain]), layer({ cycloneCiHandoff: { headSha: NEXT, reason: "x", at: null } })), true);
  assert.equal(autoFixCiActive(stack([plain]), layer(conflictHandoff())), true);
  assert.equal(autoFixCiActive(unitStack([plain], { landPrNumber: 42 }), plain), false);
});

type Blockers = ReturnType<typeof stackBlockers>;

type BlockerRow = {
  label: string;
  stack: StackDto;
  entries?: MergeQueueEntryDto[];
  now?: number;
  blocker?: string | RegExp | null;
  attention?: Blockers["attention"];
  prNumber?: number;
  headSha?: string;
  bounceKind?: string | null;
  repair?: string | null;
  handoff?: string;
  held?: string | null;
  actAfter?: string;
  steps?: RegExp[];
  notSteps?: RegExp[];
  check?: (result: Blockers) => void;
};

function assertBlockerRows(rows: BlockerRow[]): void {
  for (const row of rows) {
    const result = stackBlockers(row.stack, row.entries ?? [], {}, row.now ?? Date.now());
    const label = row.label;
    if (row.blocker === null) assert.equal(result.attention, null, label);
    else if (typeof row.blocker === "string") assert.equal(result.attention?.blocker, row.blocker, label);
    else if (row.blocker) assert.match(result.attention?.blocker ?? "", row.blocker, label);
    if (row.attention !== undefined) assert.deepEqual(result.attention, row.attention, label);
    if (row.prNumber !== undefined) assert.equal(result.attention?.prNumber, row.prNumber, label);
    if (row.headSha !== undefined) assert.equal(result.attention?.headSha, row.headSha, label);
    if (row.bounceKind !== undefined) assert.equal(result.attention?.bounceKind, row.bounceKind, label);
    if (row.repair !== undefined) assert.equal(result.repair?.kind ?? null, row.repair, label);
    if (row.handoff !== undefined) {
      assert.equal(result.repair?.kind === "vortex_findings" ? result.repair.handoff : null, row.handoff, label);
    }
    if (row.held === null) assert.equal(result.held, null, label);
    else if (row.held !== undefined) assert.equal(result.held?.blocker, row.held, label);
    if (row.actAfter !== undefined) assert.equal(result.held?.actAfter, row.actAfter, label);
    for (const pattern of row.steps ?? []) assert.match(result.repair?.steps ?? "", pattern, label);
    for (const pattern of row.notSteps ?? []) assert.doesNotMatch(result.repair?.steps ?? "", pattern, label);
    row.check?.(result);
  }
}

test("Auto land's recorded wait is a wait until it means attention, then names the blocker and its repair (#3453)", () => {
  const late = 120 * MINUTE;
  const land2874 = layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 2, ciStatus: "pending" });
  const merged = layer({ state: "merged", prNumber: 42, position: 1 });
  const landCiPending: StackDto = {
    ...unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: land2874,
      landingBlockReason: "landing blocked: ci_pending on land PR #2874" }),
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "ci_pending", prNumber: 2874, headSha: HEAD, since: new Date(0).toISOString(), attempts: null, detail: null },
  };
  const landCiCancelled: StackDto = {
    ...unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: land2874,
      landingBlockReason: "landing blocked: ci_cancelled on land PR #2874: unit" }),
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "ci_cancelled", prNumber: 2874, headSha: HEAD, since: new Date(0).toISOString(), attempts: null, detail: "unit" },
  };
  const landVortexWait: StackDto = {
    ...unitStack([layer({ branch: "mg-land-79", parentBranch: "main", prNumber: 2874, position: 1 })], { state: "growing", landPrNumber: 2874 }),
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "vortex_not_green", prNumber: 2874, headSha: HEAD, since: new Date(0).toISOString(), attempts: null, detail: null },
  };
  const landedWait: StackDto = {
    ...unitStack([merged], { state: "growing" }),
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "trunk_in_land_target_without_land_pr", prNumber: null, headSha: NEXT,
      since: new Date(0).toISOString(), attempts: null, detail: null },
  };
  const strayDetail = "PR #4 is still open on mg-stack-79 and is not a layer of this stack: close it, retarget it or adopt it";
  const stray: StackDto = {
    ...unitStack([merged], { state: "growing", landPrNumber: 2874, landPr: layer({ branch: "mg-stack-79", parentBranch: "main", prNumber: 2874, position: 2 }) }),
    autoEnqueueWhenReady: true,
    autoLandWait: { reason: "members_remaining", prNumber: 2874, headSha: HEAD, since: new Date(0).toISOString(), attempts: null, detail: strayDetail },
  };
  const child = layer({ branch: "child", parentBranch: "feature", prNumber: 43, position: 1, headSha: NEXT, mergeableHeadSha: NEXT });
  const stalledNow = Date.now();
  const throttledNow = Date.parse("2026-11-20T16:18:30Z");
  const notGreenFindings = throttledWaitStack({ vortexStatus: "findings", cycloneHandoff: null, agentRuns: [] });
  const waitedWords = [
    ["stack_dirty", "this layer is not clean (it has a conflict or needs a restack)"],
    ["mergeability_unknown", "GitHub has not said whether this PR can merge into its base"],
    ["must_consolidate", "this PR's base is not the stack's land target, and the stack has no review unit to promote it into"],
    ["missing_head", "GitHub returned no head commit for this PR"],
    ["github_unreadable", "Mergestorm cannot read this PR from GitHub"],
    ["parked_base", "this PR's base is a parked branch (mg-park-*) and has not been moved back"],
    ["land_pr_push_unreviewed", "someone other than Stacks pushed to the stack trunk, and the land PR has no clean Vortex review at that push or at its head"],
    ["land_pr_head_unexplained", "GitHub's activity list for the stack trunk does not show the push that made the land PR head"],
    ["bot_pr_untested", "no check has passed on this head, and Vortex does not review this bot's pull requests"],
    ["bot_pr_push_unreviewed", "someone other than the bot pushed to this PR's branch, and Vortex has not reviewed it"],
    ["github_approval_missing", "GitHub requires an approving review before this PR can merge into its base"],
    ["github_changes_requested", "a reviewer asked for changes on GitHub, and the PR's base requires an approving review"],
    ["some_new_token", "some new token"],
    ["cyclone_failed", "cyclone failed"],
  ] as const;
  const unreadable = [
    ["check_runs_unreadable", "the check runs", /Checks: read on owner\/repo/],
    ["commit_statuses_unreadable", "the commit statuses", /Commit statuses: read on owner\/repo/],
    ["ci_unreadable", "the check runs and commit statuses", /Checks: read and Commit statuses: read on owner\/repo/],
  ] as const;
  assertBlockerRows([
    ...waitedWords.flatMap(([reason, words]): BlockerRow[] => [
      { label: `${reason} at 44m`, stack: waiting(reason), now: 44 * MINUTE, blocker: null },
      { label: `${reason} at 50m`, stack: waiting(reason), now: 50 * MINUTE, blocker: `Auto land has waited 50m: ${words}`,
        prNumber: 42, repair: "auto_land_waiting",
        steps: reason === "cyclone_failed" ? [] : [/Run mg stack status stack and read what it shows for #42/, /tell the human what Auto land is waiting for and since when/],
        check: (result) => assert.equal(result.repair?.kind === "auto_land_waiting" ? result.repair.reason : null, reason) },
    ]),
    ...unreadable.map(([reason, what, permission]): BlockerRow => ({
      label: `${reason} refused`, stack: waiting(reason, { detail: "HTTP 403" }), now: MINUTE,
      blocker: `Mergestorm cannot read ${what} on this head (HTTP 403) — Auto land cannot tell whether CI passed`,
      repair: "ci_unreadable", steps: [permission, /do not patch or push for this/],
    })),
    { label: "unreadable 502 at 9m", stack: waiting("check_runs_unreadable", { detail: "HTTP 502" }), now: 9 * MINUTE, blocker: null },
    { label: "unreadable without detail at 9m", stack: waiting("check_runs_unreadable"), now: 9 * MINUTE, blocker: null },
    { label: "unreadable 502 at 11m", stack: waiting("check_runs_unreadable", { detail: "HTTP 502" }), now: 11 * MINUTE,
      blocker: "Mergestorm cannot read the check runs on this head (HTTP 502) — Auto land cannot tell whether CI passed", repair: "ci_unreadable" },
    { label: "unreadable 404 at once", stack: waiting("check_runs_unreadable", { detail: "HTTP 404" }), now: MINUTE, repair: "ci_unreadable" },
    { label: "ci_pending at 10m", stack: waiting("ci_pending"), now: 10 * MINUTE, blocker: null,
      check: (result) => assert.deepEqual(result.issues, []) },
    { label: "ci_pending at 50m", stack: waiting("ci_pending"), now: 50 * MINUTE,
      attention: { prNumber: 42, headSha: HEAD, bounceKind: null,
        blocker: "CI pending for 50m — a check on this head has not finished, so Auto land will not queue it" },
      repair: "ci_pending", steps: [/gh run rerun/] },
    { label: "ci_cancelled at 9m", stack: waiting("ci_cancelled", { detail: "unit" }), now: 10 * MINUTE - 1, blocker: null,
      check: (result) => assert.deepEqual(result.issues, []) },
    { label: "ci_cancelled at 10m", stack: waiting("ci_cancelled", { detail: "unit, e2e, lint and 2 more" }), now: 10 * MINUTE,
      attention: { prNumber: 42, headSha: HEAD, bounceKind: null,
        blocker: "CI cancelled for 10m — unit, e2e, lint and 2 more did not run again, so Auto land will not queue this head" },
      repair: "ci_pending",
      steps: [
        new RegExp(`^CI on feature at ${HEAD} was cancelled and has not run again \\(unit, e2e, lint and 2 more\\), and Auto land will not queue an unfinished head\\.`),
        /nothing on feature needs a change for it/,
        /gh run list --branch feature\) and start it again: gh run rerun <run-id> --failed starts the cancelled jobs, gh run rerun <run-id> the whole run/,
        /GitHub allows that for 30 days after the run first started; after that, push a new commit/,
        /If it is cancelled again or no runner takes the job, tell the human/,
      ] },
    { label: "ci_cancelled that no runner took", now: 10 * MINUTE,
      stack: waiting("ci_cancelled", { detail: "unit, e2e (no runner took them for 24 hours; check their runs-on labels first)" }),
      blocker: "CI cancelled for 10m — unit, e2e (no runner took them for 24 hours; check their runs-on labels first) did not run again, so Auto land will not queue this head",
      repair: "ci_pending", steps: [/has not run again \(unit, e2e \(no runner took them for 24 hours; check their runs-on labels first\)\), and Auto land/] },
    { label: "ci_cancelled without names", stack: waiting("ci_cancelled"), now: 10 * MINUTE,
      blocker: "CI cancelled for 10m — a cancelled check did not run again, so Auto land will not queue this head",
      repair: "ci_pending", steps: [/was cancelled and has not run again, and Auto land/] },
    { label: "the summary of a land PR whose CI runs", stack: landCiPending, now: 9 * MINUTE, blocker: null,
      check: (result) => assert.match(stackBlockersSummary(result.attention, result.issues, result.busy, result.landGatePending),
        /^ · land gate: #2874 landing blocked: ci_pending on land PR #2874 \(nothing to fix; wait\)$/) },
    { label: "land PR ci_cancelled at 9m", stack: landCiCancelled, now: 9 * MINUTE, blocker: null,
      check: (result) => {
        const reason = "landing blocked: ci_cancelled on land PR #2874: unit";
        assert.deepEqual(result.landGatePending, { prNumber: 2874, headSha: HEAD, reason });
        assert.equal(stackBlockersSummary(result.attention, result.issues, result.busy, result.landGatePending),
          ` · land gate: #2874 ${reason} (start the cancelled checks again on GitHub)`);
      } },
    { label: "land PR ci_cancelled at 10m", stack: landCiCancelled, now: 10 * MINUTE, prNumber: 2874,
      blocker: "CI cancelled for 10m — unit did not run again, so Auto land will not queue this head",
      repair: "ci_pending", steps: [/^CI on mg-stack-79 at /, /gh run list --branch mg-stack-79/] },
    { label: "land PR ci_pending at 10m", stack: landCiPending, now: 10 * MINUTE, blocker: null,
      check: (result) => assert.deepEqual(result.landGatePending,
        { prNumber: 2874, headSha: HEAD, reason: "landing blocked: ci_pending on land PR #2874" }) },
    { label: "land PR ci_pending at 50m", stack: landCiPending, now: 50 * MINUTE,
      attention: { prNumber: 2874, headSha: HEAD, bounceKind: null,
        blocker: "CI pending for 50m — a check on this head has not finished, so Auto land will not queue it" },
      repair: "ci_pending", steps: [/gh run list --branch mg-stack-79/],
      check: (result) => assert.match(stackBlockersSummary(result.attention, result.issues, result.busy, result.landGatePending), /blocked: #2874 CI pending for 50m/) },
    { label: "vortex_not_green at 20m", stack: waiting("vortex_not_green"), now: 20 * MINUTE, blocker: null },
    { label: "vortex_not_green while Vortex reviews", stack: waiting("vortex_not_green", {}, [layer({ vortexStatus: "reviewing" })]), now: 40 * MINUTE,
      blocker: null, check: (result) => assert.deepEqual(result.busy.map((entry) => entry.agent), ["vortex"]) },
    { label: "vortex_not_green idle at 40m", stack: waiting("vortex_not_green"), now: 40 * MINUTE,
      blocker: "No green Vortex review for 40m — Auto land is waiting for an approving Vortex review at this head", repair: "vortex_not_green" },
    { label: "vortex_not_green where Vortex does not watch the repository", now: 40 * MINUTE, repair: "vortex_not_green",
      stack: { ...waiting("vortex_not_green"), vortexReviewOff: "vortex_not_connected", queueTakesUnreviewed: true },
      steps: [/^Vortex does not watch /, /do not re-run the review/, /Install Vortex on it \(https:\/\/github\.com\/apps\/mergestorm-vortex\/installations\/new\)/,
        /land without a review: mg queue add .*do not queue it yourself\.$/] },
    { label: "vortex_not_green unwatched, where the queue wants a review too", now: 40 * MINUTE, repair: "vortex_not_green",
      stack: { ...waiting("vortex_not_green"), vortexReviewOff: "vortex_not_connected" },
      steps: [/^Vortex does not watch (?!.*mg queue add)/] },
    { label: "vortex_not_green 503m old, seconds after Vortex approved the head", stack: approvedWait(503 * MINUTE - 8_000),
      now: 503 * MINUTE, blocker: null, check: (result) => assert.deepEqual(result.issues, []) },
    { label: "vortex_not_green 29m after Vortex approved the head", stack: approvedWait(474 * MINUTE), now: 503 * MINUTE, blocker: null },
    { label: "vortex_not_green 31m after Vortex approved the head", stack: approvedWait(472 * MINUTE), now: 503 * MINUTE,
      blocker: "Auto land has held an approved head for 31m — Vortex approved this head, and Auto land still reads no green Vortex review here",
      repair: "vortex_not_green", steps: [/Vortex approved feature at a{40}/, /do not patch or push for this/] },
    { label: "vortex_not_green that started after the approval", stack: approvedWait(0, { since: new Date(10 * MINUTE).toISOString() }),
      now: 45 * MINUTE, blocker: /^Auto land has held an approved head for 35m/ },
    { label: "approval with no settle time keeps the wait's age", now: 40 * MINUTE, blocker: /^No green Vortex review for 40m/,
      stack: waiting("vortex_not_green", {}, [layer({ vortexStatus: "all_clear",
        vortexReview: { status: "done", head_sha: HEAD, pass: 2, skip_reason: null, settled_at: null } as StackLayerDto["vortexReview"] })]) },
    { label: "approval at an older head keeps the wait's age", now: 40 * MINUTE, blocker: /^No green Vortex review for 40m/,
      stack: waiting("vortex_not_green", {}, [layer({ vortexStatus: "all_clear",
        vortexReview: { status: "done", head_sha: NEXT, pass: 2, skip_reason: null, settled_at: new Date(39 * MINUTE).toISOString() } as StackLayerDto["vortexReview"] })]) },
    { label: "land PR Vortex wait at 29m", stack: landVortexWait, now: 29 * MINUTE, blocker: null },
    { label: "land PR Vortex wait at 31m", stack: landVortexWait, now: 31 * MINUTE, blocker: /^No green Vortex review for 31m/, repair: "vortex_not_green",
      check: (result) => assert.equal(result.repair?.prNumber, 2874) },
    { label: "Governance-throttled Vortex wait", stack: throttledWaitStack({}), now: throttledNow,
      attention: { prNumber: 289, headSha: HEAD, blocker: AUTO_LAND_VORTEX_THROTTLED_BLOCKER, bounceKind: null }, repair: "vortex_not_green",
      check: (result) => assert.equal(result.repair?.prNumber, 289) },
    { label: "unthrottled Vortex wait at once", stack: notGreenFindings, now: throttledNow, blocker: null },
    { label: "unthrottled Vortex wait at 31m", stack: notGreenFindings, now: Date.parse("2026-11-20T16:48:30Z"), blocker: /^No green Vortex review for 31m/ },
    { label: "throttle on an older head", now: throttledNow, blocker: null, stack: throttledWaitStack({
      vortexReview: { status: "done", head_sha: NEXT, pass: 1, skip_reason: null, settled_at: null } as StackLayerDto["vortexReview"] }) },
    { label: "young Cyclone patch", stack: waiting("vortex_not_green", {}, [stalledPatch(30, stalledNow)]), now: stalledNow, blocker: null,
      check: (result) => assert.deepEqual(result.busy.map((entry) => entry.agent), ["cyclone"]) },
    { label: "stalled Cyclone patch", stack: waiting("vortex_not_green", {}, [stalledPatch(80, stalledNow)]), now: stalledNow,
      blocker: "Cyclone stalled: patching 0000000 for 80m with no push or result", repair: "cyclone_stalled",
      steps: [/Patch the open Vortex findings at a{40} yourself/],
      check: (result) => {
        assert.deepEqual(result.busy, []);
        assert.equal(result.repair?.kind === "cyclone_stalled" ? result.repair.runSha : null, OLDER);
      } },
    { label: "promote refused twice", stack: waiting("promote_merge_failed", { attempts: 2, detail: "Base branch was modified" }), now: MINUTE, blocker: null },
    { label: "promote refused 3 times", stack: waiting("promote_merge_failed", { attempts: 3, detail: "Base branch was modified" }), now: MINUTE,
      blocker: "Promote failed 3 times (merge_failed) — Auto land stopped retrying this head: Base branch was modified",
      repair: "promote_failed", steps: [/mg stack set stack --auto-land off/],
      check: (result) => {
        assert.equal(result.repair?.kind === "promote_failed" ? result.repair.attempts : null, 3);
        assert.match(stackBlockersSummary(result.attention, result.issues), /blocked: #42 Promote failed 3 times/);
      } },
    { label: "red CI that is also red on the base says so", now: MINUTE,
      blocker: "CI failed — lint. lint is also failing on main at bbbbbbb, so this PR did not cause it.",
      stack: waiting("ci_failure", { detail: "lint is also failing on main at bbbbbbb, so this PR did not cause it." },
        [layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } })]) },
    { label: "an Auto land CI wait carries the base note", now: MINUTE,
      blocker: "CI failed — Auto land reads a failing check on GitHub at this head. lint is also failing on main at bbbbbbb, so this PR did not cause it.",
      stack: waiting("ci_failure", { detail: "lint is also failing on main at bbbbbbb, so this PR did not cause it." }) },
    { label: "wait on another head", stack: waiting("ci_failure", { headSha: NEXT }), now: late, blocker: null },
    { label: "unarmed stack", stack: { ...waiting("ci_failure"), autoEnqueueWhenReady: false }, now: late, blocker: null },
    { label: "archived stack", stack: { ...waiting("ci_failure"), archivedAt: "2026-10-02T00:00:00Z" }, now: late, blocker: null },
    { label: "a wait on another PR", stack: waiting("stack_dirty", { prNumber: 41 }), now: late, blocker: null },
    { label: "armed with no wait", stack: { ...stack(), autoEnqueueWhenReady: true }, now: late, blocker: null },
    { label: "conflict wins over the wait", stack: waiting("ci_failure", {}, [layer({ state: "conflict" })]), now: MINUTE, blocker: "Conflict" },
    { label: "red CI wins over the wait", now: MINUTE, blocker: "CI failed — lint",
      stack: waiting("ci_failure", {}, [layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } })]) },
    { label: "wait on the child of a clean bottom", stack: waiting("ci_failure", { prNumber: 43, headSha: NEXT }, [layer(), child]), now: MINUTE,
      attention: { prNumber: 43, headSha: NEXT, bounceKind: null, blocker: "CI failed — Auto land reads a failing check on GitHub at this head" },
      repair: "ci_failure",
      check: (result) => {
        assert.deepEqual(result.currentCandidate, { prNumber: 42, headSha: HEAD });
        assert.equal(result.repair?.prNumber, 43);
      } },
    { label: "wait stored without a head", stack: waiting("conflict_unchanged", { headSha: null }), now: 50 * MINUTE, prNumber: 42, repair: "auto_land_waiting",
      blocker: "Auto land has waited 50m: the merge queue bounced this PR for a conflict, and neither the PR nor its base has changed since" },
    { label: "wait stored without a PR", stack: waiting("layer_without_pr", { prNumber: null, headSha: null }), now: 50 * MINUTE, prNumber: 42,
      blocker: "Auto land has waited 50m: a layer of this stack has no pull request" },
    { label: "land target wait at 10m", stack: landedWait, now: 10 * MINUTE, blocker: null },
    { label: "land target wait at 50m", stack: landedWait, now: 50 * MINUTE, repair: "auto_land_waiting",
      attention: { prNumber: 42, headSha: HEAD, bounceKind: null,
        blocker: "Auto land has waited 50m: the stack's commits are already in the land target, but no merged land PR was found" } },
    { label: "stray PR on the stack branch", stack: stray, now: MINUTE, repair: "members_remaining",
      attention: { prNumber: 2874, headSha: HEAD, bounceKind: null, blocker: `The land PR cannot be queued: ${strayDetail}` },
      steps: [/do not patch or push for this\. Close that PR, retarget it to another base, or adopt it into the stack/,
        /a draft PR or a PR from a fork cannot be adopted, so close or retarget it/],
      check: (result) => assert.equal(result.repair?.kind === "members_remaining" ? result.repair.detail : null, strayDetail) },
    { label: "token-shaped stray detail", stack: { ...stray, autoLandWait: { ...stray.autoLandWait!, detail: "members_remaining: #4, #5 still open" } },
      now: MINUTE, blocker: "The land PR cannot be queued: members_remaining: #4, #5 still open", repair: "members_remaining" },
    { label: "stray wait with no detail", stack: { ...stray, autoLandWait: { ...stray.autoLandWait!, detail: null } }, now: MINUTE, repair: "members_remaining",
      blocker: "The land PR cannot be queued: a PR that is not a layer of this stack is still open on the stack branch" },
  ]);
});

test("Vortex findings are attention only once nothing will patch them, with the Cyclone hand-off in the repair", () => {
  const findingsBlocker = "Vortex findings need a person";
  const handoffAt = (reason: string, headSha = HEAD) => ({ cycloneHandoff: { headSha, reason, at: null } });
  const cleanTwo = () => stack8Layer({ prNumber: 1088, position: 1, branch: "mac/two", headSha: H2, parentBranch: "mac/one" });
  const stack8With = (overrides: Partial<StackDto>, second: StackLayerDto | null, third: StackLayerDto) => {
    const base = stack8(overrides);
    if (second) base.layers[1] = second;
    base.layers[2] = third;
    return base;
  };
  const patchable = { autoLandWait: null, cyclonePatchOff: undefined, autoPatchOverride: null };
  const thirdWith = (reason: string) => findings(1089, 2, "mac/three", H3, "mg-park-8-g1", "reviewed", { cycloneHandoff: { headSha: H3, reason, at: null } });
  const onH3 = { prNumber: 1089, headSha: H3, blocker: VORTEX_FINDINGS_NEED_PERSON, bounceKind: null };
  const noIssues = (result: Blockers) => assert.deepEqual(result.issues, []);
  const unsettled = reviewedAt("changes_requested", { cycloneFindingsTakenAtHead: false });
  unsettled.vortexReview = { ...unsettled.vortexReview!, settled_at: null };
  const heldDetail = "rewrites existing test assertions (src/a.test.ts: changes a test's inputs, not its assertions)";
  const leftReasons = ["fix_held", "left_for_human", "failed", "infra_failure", "patch_job_lost", "pr_state_unavailable", "vortex_patch_cap",
    "unsupported_language", "credits_exhausted", "no_billing", "policy_owner_changed", "push_blocked_by_rules"];
  const plainWords = [
    ["infra_failure", /Cyclone could not start the patch: GitHub sign-in, comment load or checkout kept failing/],
    ["no_changes", /Cyclone found nothing to change for these findings/],
    ["credits_exhausted", /the account is out of standard credits this month/],
    ["no_billing", /the account has no billing set up/],
    ["unsupported_language", /the findings are in a language Cyclone does not patch/],
    ["policy_owner_changed", /the stack's owner changed while the patch was queued/],
    ["patch_job_lost", /Cyclone's patch job was lost before it finished/],
    ["run_deadline", /Cyclone's patch ran past its time limit and stopped without pushing/],
    ["push_blocked_by_rules", /GitHub refused Cyclone's push by this repository's rules; add the Mergestorm Cyclone app to their bypass list/],
  ] as const;
  const patchOffWords = [
    ["account_auto_patch_off", /auto-patch is off for the account/],
    ["repo_auto_patch_off", /auto-patch is off for this repository and this stack does not turn it on/],
    ["repo_setting_unavailable", /repository's auto-patch setting could not be read/],
    ["cyclone_not_connected", /Cyclone is not connected to this repo/],
    ["stack_auto_patch_off", /auto-patch is off for this stack/],
  ] as const;
  const mayPatch = { headSha: HEAD, reason: "vortex_patch_cap", at: null };
  assertBlockerRows([
    { label: "comment verdict handed to a person", stack: stack8With({ autoLandWait: null }, cleanTwo(), thirdWith("failed")), now: NOW, attention: onH3 },
    ...["auto_patch_off", "no_changes"].map((reason): BlockerRow => ({
      label: `Important findings Cyclone declined (${reason})`, stack: stack8With(patchable, cleanTwo(), thirdWith(reason)), now: NOW, attention: onH3 })),
    { label: "Important findings under a Governance hold", stack: stack8With(patchable, cleanTwo(), thirdWith("hold")), now: NOW, blocker: null, check: noIssues },
    { label: "request_changes Cyclone may still patch", now: NOW, blocker: null, check: noIssues,
      stack: stack8With(patchable, null, stack8Layer({ prNumber: 1089, position: 2, branch: "mac/three", headSha: H3, parentBranch: "mg-park-8-g1" })) },
    { label: "failed Cyclone check with no handoff row", stack: stack([reviewedAt("changes_requested", { cycloneStatus: "failed" })]), now: settledPlus(1),
      blocker: VORTEX_FINDINGS_NEED_PERSON, repair: "vortex_findings", handoff: "failed", steps: [/You fix them/] },
    { label: "Cyclone never ran, 29m", stack: stack([reviewedAt("changes_requested", { cycloneFindingsTakenAtHead: false })]), now: settledPlus(29), blocker: null },
    { label: "Cyclone never ran, 30m", stack: stack([reviewedAt("changes_requested", { cycloneFindingsTakenAtHead: false })]), now: settledPlus(30),
      blocker: VORTEX_FINDINGS_NEED_PERSON, handoff: "not_run", steps: [/Cyclone has not run on this head in the 30 minutes since Vortex posted these findings/] },
    ...[true, undefined].flatMap((settled): BlockerRow[] => [
      { label: `request_changes settled ${settled}`, stack: stack([reviewedAt("changes_requested", { cycloneFindingsTakenAtHead: settled })]), now: settledPlus(120), blocker: null },
      { label: `Important settled ${settled}`, stack: stack([reviewedAt("reviewed", { cycloneFindingsTakenAtHead: settled })]), now: settledPlus(120), blocker: null },
    ]),
    { label: "Important findings after a failed Cyclone check", stack: stack([reviewedAt("reviewed", { cycloneStatus: "failed" })]), now: settledPlus(1),
      blocker: VORTEX_FINDINGS_NEED_PERSON, steps: [/Vortex left Important findings on/] },
    { label: "Important findings Cyclone never ran, 29m", stack: stack([reviewedAt("reviewed", { cycloneFindingsTakenAtHead: false })]), now: settledPlus(29), blocker: null },
    { label: "Important findings Cyclone never ran, 30m", stack: stack([reviewedAt("reviewed", { cycloneFindingsTakenAtHead: false })]), now: settledPlus(30),
      blocker: VORTEX_FINDINGS_NEED_PERSON, handoff: "not_run" },
    { label: "not run while patching", now: settledPlus(120), blocker: null,
      stack: stack([reviewedAt("changes_requested", { cycloneFindingsTakenAtHead: false, cycloneStatus: "patching" })]) },
    { label: "not run on a throttled head", now: settledPlus(120), blocker: null,
      stack: stack([reviewedAt("changes_requested", { cycloneFindingsTakenAtHead: false, vortexStatus: "throttled" })]) },
    { label: "not run before the review settles", stack: stack([unsettled]), now: settledPlus(120), blocker: null },
    ...leftReasons.flatMap((reason): BlockerRow[] => [
      { label: `${reason} handoff on a settled review`, stack: stack([reviewedAt("reviewed", handoffAt(reason))]), now: settledPlus(1),
        blocker: VORTEX_FINDINGS_NEED_PERSON,
        steps: [/You fix them/, /Dismiss a finding you verified is wrong yourself: mg dismiss owner\/repo#42/], notSteps: [/tell the human/] },
      { label: `${reason} handoff on Important findings`, stack: stack([importantFindings(handoffAt(reason))]), now: 0,
        blocker: findingsBlocker, prNumber: 42, repair: "vortex_findings", handoff: reason, steps: [/Vortex left Important findings on/] },
    ]),
    ...["vortex_patch_cap", "hold", "auto_patch_off", "no_billing", "pr_state_unavailable"].map((reason): BlockerRow => ({
      label: `${reason} handoff on changes requested`, stack: stack([changesRequested(handoffAt(reason))]), now: 0,
      blocker: findingsBlocker, prNumber: 42, repair: "vortex_findings", handoff: reason, steps: [/repos\/owner\/repo\/pulls\/42\/reviews/] })),
    ...plainWords.map(([reason, words]): BlockerRow => ({
      label: `${reason} in plain words`, stack: stack([changesRequested(handoffAt(reason))]), repair: "vortex_findings", steps: [words] })),
    ...patchOffWords.map(([reason, words]): BlockerRow => ({
      label: `Cyclone will not patch (${reason})`, stack: { ...stack([changesRequested()]), cyclonePatchOff: reason }, now: 0,
      blocker: findingsBlocker, repair: "vortex_findings", handoff: reason, steps: [words] })),
    { label: "a held fix names the hold", stack: stack([importantFindings({ cycloneHandoff: { headSha: HEAD, reason: "fix_held", at: null, detail: heldDetail } })]),
      now: 0, handoff: "fix_held", notSteps: [/patch failed/],
      check: (result) => assert.ok((result.repair?.steps ?? "").includes(`Cyclone left them undone (Cyclone wrote a fix and held it on purpose, so it pushed nothing: ${heldDetail})`)) },
    { label: "a plain failure says nothing was pushed", stack: stack([importantFindings(handoffAt("failed"))]), now: 0,
      check: (result) => assert.ok((result.repair?.steps ?? "").includes("(Cyclone's patch failed, so it pushed nothing)")) },
    { label: "throttled head Cyclone held while Auto land waits on Vortex", now: 0,
      stack: { ...stack([changesRequested({ vortexStatus: "throttled", ...handoffAt("hold") })]), autoEnqueueWhenReady: true,
        autoLandWait: { reason: "vortex_not_green", prNumber: 42, headSha: HEAD, since: new Date(0).toISOString(), attempts: null, detail: null } },
      blocker: findingsBlocker, prNumber: 42, repair: "vortex_findings", handoff: "hold" },
    { label: "Important findings with auto-patch overridden off", stack: { ...stack([importantFindings()]), autoPatchOverride: false }, blocker: findingsBlocker },
    { label: "Important findings with account auto-patch off", stack: { ...stack([importantFindings()]), cyclonePatchOff: "account_auto_patch_off" }, blocker: findingsBlocker },
    ...["no_changes", "auto_patch_off"].map((reason): BlockerRow => ({
      label: `Important findings left (${reason})`, stack: stack([importantFindings(handoffAt(reason))]), blocker: findingsBlocker })),
    { label: "Important findings Cyclone may patch", stack: stack([importantFindings()]), blocker: null },
    { label: "Important findings under hold", stack: stack([importantFindings(handoffAt("hold"))]), blocker: null },
    { label: "Important findings left at an older head", stack: stack([importantFindings(handoffAt("failed", OLDER))]), blocker: null },
    { label: "approved review with a handoff", blocker: null,
      stack: stack([layer({ vortexStatus: "all_clear", reviewStatus: "approved", vortexReview: done(HEAD), ...handoffAt("failed") })]) },
    { label: "throttled with no handoff", stack: stack([changesRequested({ vortexStatus: "throttled" })]), blocker: null },
    { label: "throttled with an older hold", stack: stack([changesRequested({ vortexStatus: "throttled", ...handoffAt("hold", OLDER) })]), blocker: null },
    { label: "throttled hold while Cyclone patches", blocker: null,
      stack: stack([changesRequested({ vortexStatus: "throttled", ...handoffAt("hold"), cycloneStatus: "patching" })]) },
    { label: "throttled approved with a hold", blocker: null,
      stack: stack([layer({ vortexStatus: "throttled", reviewStatus: "approved", vortexReview: done(HEAD), ...handoffAt("hold") })]) },
    { label: "throttled Important findings under hold", stack: stack([importantFindings({ vortexStatus: "throttled", ...handoffAt("hold") })]), blocker: null },
    { label: "throttled Important findings left for a person", blocker: findingsBlocker,
      stack: stack([importantFindings({ vortexStatus: "throttled", ...handoffAt("left_for_human") })]) },
    { label: "throttled with account auto-patch off", blocker: findingsBlocker,
      stack: { ...stack([changesRequested({ vortexStatus: "throttled" })]), cyclonePatchOff: "account_auto_patch_off" } },
    { label: "auto-patch overridden off with no Cyclone row", stack: { ...stack([changesRequested()]), autoPatchOverride: false }, blocker: findingsBlocker },
    { label: "no Cyclone row with auto-patch on", stack: stack([changesRequested()]), blocker: null },
    { label: "Cyclone will not patch but is working the PR", blocker: null,
      stack: { ...stack([changesRequested({ cycloneStatus: "patching" })]), cyclonePatchOff: "account_auto_patch_off" } },
    ...[
      changesRequested({ cycloneHandoff: { ...mayPatch, headSha: NEXT } }),
      changesRequested({ cycloneHandoff: null }),
      changesRequested({ cycloneHandoff: mayPatch, reviewStatus: "approved" }),
      changesRequested({ cycloneHandoff: mayPatch, vortexStatus: "all_clear" }),
      changesRequested({ cycloneHandoff: mayPatch, vortexReview: done(NEXT) }),
      changesRequested({ cycloneHandoff: mayPatch, vortexReview: reviewing(HEAD) }),
      changesRequested({ cycloneHandoff: mayPatch, cycloneStatus: "patching" }),
    ].map((candidate): BlockerRow => ({ label: JSON.stringify(candidate), stack: stack([candidate]), blocker: null })),
    { label: "red CI wins over findings left for a person", stack: stack([changesRequested({ ...handoffAt("hold"), ...redCi })]), blocker: "CI failed — lint" },
    { label: "a failed Cyclone run does not change the findings blocker",
      stack: stack([changesRequested({ ...handoffAt("hold"), agentRuns: [{ agent: "cyclone", status: "failed", sha: HEAD }] })]),
      check: (result) => assert.equal(result.attention?.blocker, stackBlockers(stack([changesRequested(handoffAt("hold"))])).attention?.blocker) },
    { label: "a conflict handoff is not a findings handoff", stack: autoResolveOn([changesRequested(conflictHandoff())]), blocker: null },
    { label: "a findings handoff with auto-resolve on", stack: autoResolveOn([changesRequested(handoffAt("hold"))]), blocker: findingsBlocker },
    { label: "#45 fix_held", now: settledPlus(1), prNumber: 45, repair: "vortex_findings",
      stack: stack([reviewedAt("reviewed", { prNumber: 45, cycloneStatus: "held",
        cycloneHandoff: { headSha: HEAD, reason: "fix_held", at: null, detail: "accounting parse failed" } })]) },
    { label: "#1970 left_for_human", now: settledPlus(1), prNumber: 1970, repair: "vortex_findings",
      stack: stack([reviewedAt("reviewed", { prNumber: 1970, ...handoffAt("left_for_human") })]) },
    { label: "#1964 conflict with auto-resolve off", now: settledPlus(1), prNumber: 1964, repair: "merge_conflict",
      stack: stack([layer({ prNumber: 1964, mergeable: false, mergeableState: "dirty" })], { cycloneConflictOff: "account_auto_resolve_off" }),
      check: (result) => assert.match(result.repair && "note" in result.repair ? result.repair.note ?? "" : "", /auto-resolve conflicts is off for the account/) },
  ]);
});

test("a bounce or a recorded Auto land off reason is attention only while it still blocks the head", () => {
  const offAt = (reason: "bounced", entryId: string) => ({ reason, entryId, at: "2026-01-01T00:31:00Z" });
  const later = disarmingBounce({ id: "later", state: "queued", enqueuedAt: "2026-01-01T00:05:00Z", bounceDetail: null, finishedAt: null });
  const recorded = disarmingBounce({ id: "recorded", enqueuedAt: "2026-01-01T00:00:00Z" });
  const newer = disarmingBounce({ id: "newer", enqueuedAt: "2026-01-01T00:05:00Z",
    bounceReason: "ci_timeout", bounceDetail: { kind: "ci_timeout", prNumber: 42, headSha: NEXT, message: "timed out" } });
  const strayMessage = "PR #4 is still open on mg-stack-79 and is not a layer of this stack: close it, retarget it or adopt it, then re-enqueue";
  const noIssues = (result: Blockers) => assert.deepEqual(result.issues, []);
  assertBlockerRows([
    { label: "ci_timeout with pending checks", stack: stack([layer({ ciStatus: "pending", checks: pending })]), entries: [timeoutBounce()],
      blocker: "CI timed out — Checks stayed in flight on aaaaaaa for 30 minutes", bounceKind: "ci_timeout" },
    { label: "ci_timeout on a green head (#4582)", stack: stack([layer({ checks: green })]), entries: [timeoutBounce()], blocker: null },
    { label: "ci_timeout on a green head with Auto land off (#4582)", entries: [timeoutBounce()],
      stack: stack([layer({ checks: green })], { autoEnqueueWhenReady: false, autoLandOff: offAt("bounced", "bounce") }),
      blocker: "Auto land off after ci_timeout bounce", bounceKind: "ci_timeout", repair: "auto_land_off",
      steps: [/Every check on feature is green at this head now, so nothing needs a change: do not patch or push for it/], notSteps: [/Fix the cause/] },
    { label: "ci_timeout on a green head re-armed", stack: stack([layer({ checks: green })], { autoEnqueueWhenReady: true }), entries: [timeoutBounce()], blocker: null },
    { label: "ci_timeout with pending checks and Auto land off", entries: [timeoutBounce()],
      stack: stack([layer({ ciStatus: "pending", checks: pending })], { autoEnqueueWhenReady: false, autoLandOff: offAt("bounced", "bounce") }),
      bounceKind: "ci_timeout", notSteps: [/nothing needs a change/] },
    ...([["cancelled", "its merge queue entry was cancelled"], ["watcher", "Mergestorm found nothing it could land, or the account that owns the stack has no write access to the repository on GitHub"]] as const).map(([reason, why]): BlockerRow => ({
      label: `switched off: ${reason}`, stack: offStack(reason), check: noIssues,
      attention: { prNumber: 42, headSha: HEAD, blocker: `Auto land switched off: ${why}`, bounceKind: null },
      repair: "auto_land_switched_off",
      steps: [/do not patch or push for it/, /do not turn Auto land back on yourself/, /mg stack set stack --auto-land on\) only when they say so/] })),
    ...(["user", "archive", "landed"] as const).map((reason): BlockerRow => ({ label: `switched off: ${reason}`, stack: offStack(reason), blocker: null })),
    ...(["cancelled", "watcher"] as const).flatMap((reason): BlockerRow[] => {
      const now = Date.parse("2026-01-01T00:12:00Z");
      const live = (overrides: Partial<MergeQueueEntryDto> = {}) => bounce({ id: "live", state: "running", enqueuedAt: "2026-01-01T00:09:00Z",
        claimedAt: "2026-01-01T00:11:00Z", bounceReason: null, bounceDetail: null, finishedAt: null, ...overrides });
      const off = { now, stack: offStack(reason), repair: "auto_land_switched_off" } as const;
      return [
        ...(["queued", "running", "waiting"] as const).map((state): BlockerRow => ({
          label: `switched off: ${reason}, back in the queue as ${state} (#12427)`, now, stack: offStack(reason), entries: [live({ state })], blocker: null })),
        { label: `switched off: ${reason}, the cancel is pending`, ...off, entries: [live({ cancelRequestedAt: "2026-01-01T00:10:00Z" })] },
        { label: `switched off: ${reason}, the entry is over`, ...off, entries: [live({ state: "cancelled", finishedAt: "2026-01-01T00:11:00Z" })] },
        { label: `switched off: ${reason}, another stack is queued`, ...off, entries: [live({ stackId: "another" })] },
      ];
    }),
    { label: "armed again", stack: offStack("cancelled", { autoEnqueueWhenReady: true }), blocker: null },
    { label: "archived", stack: offStack("cancelled", { archivedAt: "2026-01-01T00:11:00Z" }), blocker: null },
    { label: "a live blocker comes before the switched-off attention", stack: offStack("cancelled", { layers: [layer({ ciStatus: "failure" })] }),
      check: (result) => {
        assert.notEqual(result.attention, null);
        assert.notEqual(result.repair?.kind, "auto_land_switched_off");
        assert.doesNotMatch(result.attention?.blocker ?? "", /^Auto land switched off/);
      } },
    { label: "a newer enqueue after a disarming bounce", stack: disarmedStack(false), entries: [disarmingBounce(), later],
      now: Date.parse("2026-01-01T00:06:00Z"), blocker: null, check: noIssues },
    { label: "a recorded bounced reason names its entry", entries: [recorded, newer],
      stack: { ...disarmedStack(false), autoLandOff: { reason: "bounced", entryId: "recorded", at: "2026-01-01T00:01:00Z" } },
      blocker: "Auto land off after merge_failed bounce", bounceKind: "merge_failed" },
    ...[
      { reason: "user" as const, entryId: null, at: "2026-01-01T00:10:00Z" },
      { reason: "archive" as const, entryId: null, at: "2026-01-01T00:10:00Z" },
      { reason: "landed" as const, entryId: "other", at: "2026-01-01T00:10:00Z" },
      null,
    ].map((autoLandOff): BlockerRow => ({ label: `off reason ${JSON.stringify(autoLandOff)}`, stack: { ...disarmedStack(false), autoLandOff },
      entries: [disarmingBounce()], blocker: null, check: noIssues })),
    { label: "a recorded bounced reason whose entry is gone", entries: [disarmingBounce()], blocker: null, repair: null, check: noIssues,
      stack: { ...disarmedStack(false), autoLandOff: { reason: "bounced", entryId: "gone", at: "2026-01-01T00:01:00Z" } } },
    { label: "a merge_failed bounce for a stray PR", stack: stack(), entries: [bounce({ bounceDetail: { kind: "merge_failed", headSha: HEAD, message: strayMessage } })],
      blocker: `merge failed — ${strayMessage}` },
  ]);
});

test("an abandoned review unit is attention on its bottom PR with a unit_abandoned repair", () => {
  const bottom = layer({ prNumber: 42, position: 1, branch: "feat/a", parentBranch: "main" });
  const top = layer({ prNumber: 43, position: 2, branch: "feat/b", parentBranch: "feat/a", headSha: NEXT });
  const abandoned = "Review unit abandoned: based on main";
  assertBlockerRows([
    { label: "two open PRs", stack: { ...unitStack([bottom, top], { state: "abandoned" }), trunkBranch: "main" },
      prNumber: 42, blocker: abandoned, repair: "unit_abandoned",
      steps: [/mg stack adopt owner\/repo#42/, /Ask the human/, /tell the human that mg stack adopt/] },
    { label: "the next layer is the promote candidate", prNumber: 42, blocker: abandoned, repair: "unit_abandoned",
      stack: unitStack([bottom, top], { state: "abandoned", members: [{
        prNumber: 42, openedAt: null, mergedAt: null, closedAt: null, additions: null, deletions: null,
        openAdditions: null, openDeletions: null, branch: "feat/a", position: 1, seamState: "none",
        seamReviewedSha: null, promotedHeadSha: HEAD, promotedAt: "2026-10-02T00:00:00Z",
      }] }),
      check: (result) => assert.equal(result.currentCandidate?.prNumber, 43) },
    { label: "one open PR left", stack: unitStack([bottom], { state: "abandoned" }), prNumber: 42, repair: "unit_abandoned",
      steps: [/close and resubmit it/], notSteps: [/mg stack adopt/] },
    { label: "a PR-less child", prNumber: 42, repair: "unit_abandoned",
      stack: unitStack([bottom, layer({ prNumber: 0, position: 2, branch: "feat/b", parentBranch: "feat/a", headSha: NEXT })], { state: "abandoned" }) },
    { label: "a live unit", stack: unitStack([bottom, top], { state: "growing" }), repair: null },
  ]);
});

test("a merge queue entry is a named wait until it stalls, then attention with a plain repair", () => {
  const fresh = bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(10) });
  assertBlockerRows([
    { label: "fresh queued entry", stack: stack(), entries: [fresh], now: QUEUE_NOW, blocker: null,
      check: () => {
        const wait = mergeQueueWait([fresh], QUEUE_NOW);
        assert.equal(wait?.text, "Queued 10m in the merge queue, not picked up yet");
        assert.equal(wait?.stalled, false);
      } },
    { label: "running past the stall threshold", stack: stack(), now: QUEUE_NOW,
      entries: [bounce({ state: "running", bounceDetail: null, finishedAt: null, waitReason: "gh_error: Server Error, retry 2/3", claimedAt: minutesBefore(50) })],
      blocker: "Merge queue stuck: Merge queue running for 50m: gh_error: Server Error, retry 2/3", repair: "queue_stalled",
      steps: [/mg queue rm stack, then mg queue add stack/], check: (result) => assert.equal(result.queueWait, null) },
    { label: "old queue progress", stack: stack(), now: QUEUE_NOW,
      entries: [bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(50),
        repoQueue: { queuedAhead: 0, progressAt: minutesBefore(300) } })],
      blocker: "Merge queue stuck: Queued 50m in the merge queue, not picked up yet" },
    { label: "running without a claim timestamp", stack: stack(), now: QUEUE_NOW, blocker: null,
      entries: [bounce({ state: "running", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(90), claimedAt: null })],
      check: (result) => assert.deepEqual(result.queueWait, {
        prNumber: 42, headSha: HEAD, text: "Merge queue running for an unknown duration: no reason recorded", since: null, waitReason: null,
      }) },
    { label: "queued behind an entry of unknown age", stack: stack(), now: QUEUE_NOW, blocker: null,
      entries: [bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(90),
        aheadInRepo: { stackId: null, state: "running", claimedAt: null, waitReason: null } })],
      check: (result) => {
        assert.equal(result.queueWait?.text, "Queued 90m behind another user's stack, which has been running in the merge queue for an unknown duration");
        assert.equal(result.queueWait?.since, null);
      } },
    { label: "queued behind another user's entry", stack: stack(), now: QUEUE_NOW,
      entries: [bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(5),
        aheadInRepo: { stackId: null, state: "running", claimedAt: minutesBefore(3), waitReason: null } })],
      check: (result) => assert.equal(result.queueWait?.text, "Queued 5m behind another user's stack, which has been running in the merge queue for 3m") },
  ]);
});

const QUEUE_HEAD = "c".repeat(40);

const QUEUE_HOLDS = ["verifying", "building", "landing"] as const;

const liveEntry = (overrides: Partial<MergeQueueEntryDto> = {}) => bounce({
  state: "running", bounceDetail: null, finishedAt: null, verifyHeadSha: QUEUE_HEAD, enqueuedAt: minutesBefore(2), claimedAt: minutesBefore(1),
  ...overrides,
});

const landingBatch = { id: "batch", position: 1, size: 2, state: "landing" as const, landedCount: 0 };

const atQueueHead = (extra: Partial<StackLayerDto> = {}, hold: (typeof QUEUE_HOLDS)[number] = "verifying") =>
  layer({ headSha: QUEUE_HEAD, mergeableHeadSha: QUEUE_HEAD, queueHead: { headSha: QUEUE_HEAD, hold }, ...extra });

const skippedAt = (head: string, reason: string) => ({
  vortexStatus: "skipped" as const, vortexReview: { ...quotaSkipped, skip_reason: reason, head_sha: head },
});

const queueJudgedStates: [string, Partial<StackLayerDto>, string | RegExp][] = [
  ["ignored_author skip", skippedAt(QUEUE_HEAD, "ignored_author"), "Vortex skipped this head: the PR author is on the ignored authors list"],
  ["auto_review_off skip", skippedAt(QUEUE_HEAD, "auto_review_off"), "Vortex auto-review is off, so this head was not reviewed"],
  ["repo_disabled skip", skippedAt(QUEUE_HEAD, "repo_disabled"), "Vortex skipped this head: reviews are turned off for this repository"],
  ["billing skip", skippedAt(QUEUE_HEAD, "billing_unavailable"), "Vortex skipped this head: it could not confirm billing"],
  ["quota skip", skippedAt(QUEUE_HEAD, "quota_exceeded"), "Review skipped, out of review quota"],
  ["failed review", { vortexStatus: "failed", vortexReview: { ...quotaSkipped, status: "failed", skip_reason: null, head_sha: QUEUE_HEAD } }, "Review failed"],
  ["red CI", redCi, "CI failed — lint"],
  ["merge conflict", dirtyMain, "Merge conflicts vs main"],
  ["findings left for a person", { vortexStatus: "findings", reviewStatus: "changes_requested", vortexReview: done(QUEUE_HEAD),
    cycloneHandoff: { headSha: QUEUE_HEAD, reason: "left_for_human", at: null } }, VORTEX_FINDINGS_NEED_PERSON],
];

const atOtherHead = (extra: Partial<StackLayerDto>, head: string) =>
  JSON.parse(JSON.stringify(extra).replaceAll(QUEUE_HEAD, head)) as Partial<StackLayerDto>;

test("#9579: a head the merge queue holds is never attention while the stack's entry is queued, running or waiting", () => {
  assertBlockerRows(queueJudgedStates.flatMap(([state, extra]): BlockerRow[] =>
    QUEUE_HOLDS.flatMap((hold) => (["queued", "running", "waiting"] as const).map((entryState): BlockerRow => ({
      label: `${state} at a ${hold} head with a ${entryState} entry`, stack: stack([atQueueHead(extra, hold)]),
      entries: [liveEntry({ state: entryState })], now: QUEUE_NOW, blocker: null, held: null, repair: null,
      check: (result) => {
        assert.deepEqual(result.issues, [], state);
        assert.deepEqual(result.currentCandidate, { prNumber: 42, headSha: QUEUE_HEAD }, state);
        assert.equal(result.queueWait?.prNumber, 42, state);
        assert.equal(result.queueWait?.headSha, QUEUE_HEAD, state);
      },
    })))));
});

test("#9579: the two heads the watch called attention are the queue's wait: its update from main and its land commit", () => {
  const dependabot = { ...skippedAt(QUEUE_HEAD, "ignored_author"), ciStatus: "pending" as const,
    checks: { total: 3, success: 0, pending: 3, failure: 0, failingName: null } };
  const ciPending = 'ci_pending: check "CI scope" and 2 more still queued';
  const armed = (hold: (typeof QUEUE_HOLDS)[number]) => stack([atQueueHead(dependabot, hold)], { autoEnqueueWhenReady: true });
  assertBlockerRows([
    { label: "#9573: waiting on CI at the head the queue's update from main pushed", stack: armed("verifying"),
      entries: [liveEntry({ state: "waiting", waitReason: ciPending })], now: QUEUE_NOW, blocker: null, repair: null,
      check: (result) => {
        assert.equal(result.queueWait?.headSha, QUEUE_HEAD);
        assert.equal(result.queueWait?.waitReason, ciPending);
        assert.match(result.queueWait?.text ?? "", /CI scope/);
      } },
    { label: "#9573: the update is pushed and not yet recorded", stack: armed("building"),
      entries: [liveEntry({ state: "waiting", verifyHeadSha: null, waitReason: "updating #42 from main" })], now: QUEUE_NOW, blocker: null },
    { label: "#9573: the update is pushed and a failed step put the entry back to queued", stack: armed("building"),
      entries: [liveEntry({ state: "queued", verifyHeadSha: HEAD, attempts: 2, waitReason: "gh_error: PR #42 has not caught up — retry 1/3" })],
      now: QUEUE_NOW, blocker: null },
    { label: "#9573: the requeued entry is claimed again, its old floor still its verify head", stack: armed("building"),
      entries: [liveEntry({ state: "running", verifyHeadSha: HEAD, attempts: 3 })], now: QUEUE_NOW, blocker: null },
    { label: "#9573: the same head once the entry bounced", stack: armed("verifying"), now: QUEUE_NOW,
      entries: [liveEntry({ state: "bounced", finishedAt: minutesBefore(1), bounceDetail: { kind: "head_moved", headSha: QUEUE_HEAD } })],
      blocker: "Vortex skipped this head: the PR author is on the ignored authors list", repair: "vortex_skipped", headSha: QUEUE_HEAD },
    { label: "#9560: the land commit of a batch member", stack: stack([atQueueHead(skippedAt(QUEUE_HEAD, "ignored_author"), "landing")]),
      entries: [liveEntry({ verifyHeadSha: HEAD, batch: landingBatch })], now: QUEUE_NOW, blocker: null },
    { label: "#9560: the land commit of a single entry", stack: stack([atQueueHead(skippedAt(QUEUE_HEAD, "ignored_author"), "landing")]),
      entries: [liveEntry({ verifyHeadSha: HEAD })], now: QUEUE_NOW, blocker: null,
      check: (result) => assert.equal(result.queueWait?.text, "Merge queue running for 1m: no reason recorded") },
  ]);
});

test("#9579: the unit's land PR is held with its land gate, and named again once no entry is live", () => {
  const landPr = atQueueHead({ branch: "mg-stack-79", prNumber: 2874, position: 2, ...skippedAt(QUEUE_HEAD, "ignored_author") });
  const unitLand = unitStack([layer({ state: "merged", position: 1 })], { landPrNumber: 2874, landPr, landingBlockReason: "landing blocked: vortex_not_green" });
  const gateOnly = unitStack([layer({ state: "merged", position: 1 })], { landPrNumber: 2874,
    landPr: atQueueHead({ branch: "mg-stack-79", prNumber: 2874, position: 2 }), landingBlockReason: "landing blocked: vortex_not_green" });
  assertBlockerRows([
    { label: "the unit's land PR", stack: unitLand, entries: [liveEntry()], now: QUEUE_NOW, blocker: null,
      check: (result) => assert.deepEqual(result.currentCandidate, { prNumber: 2874, headSha: QUEUE_HEAD }) },
    { label: "the land gate alone", stack: gateOnly, entries: [liveEntry()], now: QUEUE_NOW, blocker: null },
    { label: "the land gate alone with no entry", stack: gateOnly, now: QUEUE_NOW, blocker: "landing blocked: vortex_not_green", prNumber: 2874 },
    { label: "the unit's land PR with no entry", stack: unitLand, now: QUEUE_NOW,
      blocker: "Vortex skipped this head: the PR author is on the ignored authors list", prNumber: 2874 },
  ]);
});

test("#9579: a head the queue held is reported as any other head once no live entry of this stack holds it", () => {
  assertBlockerRows(queueJudgedStates.flatMap(([state, extra, blocker]): BlockerRow[] => QUEUE_HOLDS.flatMap((hold): BlockerRow[] => [
    { label: `${state} at a ${hold} head with no entry`, stack: stack([atQueueHead(extra, hold)]), now: QUEUE_NOW, blocker, prNumber: 42, headSha: QUEUE_HEAD },
    { label: `${state} at a ${hold} head after the entry bounced`, stack: stack([atQueueHead(extra, hold)]), now: QUEUE_NOW, blocker, headSha: QUEUE_HEAD,
      entries: [liveEntry({ state: "bounced", finishedAt: minutesBefore(1), bounceDetail: { kind: "head_moved", headSha: QUEUE_HEAD } })] },
    { label: `${state} at a ${hold} head with another stack's live entry`, stack: stack([atQueueHead(extra, hold)]), now: QUEUE_NOW, blocker,
      entries: [liveEntry({ stackId: "other" })] },
  ])));
});

test("#9579: a live entry hides nothing on a head the queue does not hold", () => {
  assertBlockerRows(queueJudgedStates.flatMap(([state, extra, blocker]): BlockerRow[] => [
    ...(["queued", "running", "waiting"] as const).map((entryState): BlockerRow => ({
      label: `${state} at a head a ${entryState} entry's recorded verify head has moved off`, now: QUEUE_NOW, blocker, headSha: HEAD,
      stack: stack([layer({ queueHead: null, ...atOtherHead(extra, HEAD) })]), entries: [liveEntry({ state: entryState, verifyHeadSha: NEXT })],
    })),
    { label: `${state} at a head pushed over the head the queue held`, now: QUEUE_NOW, blocker, headSha: NEXT, entries: [liveEntry()],
      stack: stack([layer({ headSha: NEXT, mergeableHeadSha: NEXT, queueHead: { headSha: QUEUE_HEAD, hold: "verifying" }, ...atOtherHead(extra, NEXT) })]) },
    { label: `${state} at the reviewed head once a land commit is put back`, now: QUEUE_NOW, blocker, headSha: HEAD, entries: [liveEntry()],
      stack: stack([layer({ queueHead: { headSha: QUEUE_HEAD, hold: "landing" }, ...atOtherHead(extra, HEAD) })]) },
    { label: `${state} on a stack read that names no queue head`, now: QUEUE_NOW, blocker, headSha: QUEUE_HEAD, entries: [liveEntry()],
      stack: stack([layer({ headSha: QUEUE_HEAD, mergeableHeadSha: QUEUE_HEAD, ...extra })]) },
  ]));
});

test("#9579: what the queue does not judge keeps its blocker on a head the queue holds", () => {
  const above = layer({ prNumber: 43, position: 1, branch: "upper", parentBranch: "feature", headSha: NEXT, mergeableHeadSha: NEXT, ...redCi });
  const bottom = atQueueHead({ prNumber: 42, position: 1, branch: "feat/a", parentBranch: "main" });
  const top = layer({ prNumber: 43, position: 2, branch: "feat/b", parentBranch: "feat/a", headSha: NEXT });
  const stalled = { ...stalledPatch(80, QUEUE_NOW), headSha: QUEUE_HEAD, mergeableHeadSha: QUEUE_HEAD,
    queueHead: { headSha: QUEUE_HEAD, hold: "verifying" as const } };
  assertBlockerRows([
    { label: "draft", stack: stack([atQueueHead({ draft: true })]), entries: [liveEntry()], now: QUEUE_NOW, blocker: "Draft PR" },
    { label: "restack conflict", stack: stack([atQueueHead({ state: "conflict" })]), entries: [liveEntry()], now: QUEUE_NOW, blocker: "Conflict" },
    { label: "red CI on the layer above", stack: stack([atQueueHead(skippedAt(QUEUE_HEAD, "ignored_author")), above]), entries: [liveEntry()],
      now: QUEUE_NOW, blocker: "CI failed — lint", prNumber: 43, headSha: NEXT },
    { label: "abandoned review unit", stack: { ...unitStack([bottom, top], { state: "abandoned" }), trunkBranch: "main" }, entries: [liveEntry()],
      now: QUEUE_NOW, prNumber: 42, blocker: "Review unit abandoned: based on main", repair: "unit_abandoned" },
    { label: "stalled Cyclone patch", stack: stack([stalled]), entries: [liveEntry()], now: QUEUE_NOW,
      blocker: /^Cyclone stalled: patching 0000000 for 80m/, repair: "cyclone_stalled" },
  ]);
});

const NOT_ASKED_SKIPS = ["ignored_author", "auto_review_off", "repo_disabled"] as const;

test("a review Vortex was not asked for blocks nothing while Auto land is off and the PR is alone", () => {
  const off = { autoEnqueueWhenReady: false };
  const merged = layer({ prNumber: 41, position: 0, branch: "below", state: "merged" });
  assertBlockerRows(NOT_ASKED_SKIPS.flatMap((skip): BlockerRow[] => {
    const skipped = skippedAt(HEAD, skip);
    return [
      { label: `${skip}, checks passed`, stack: stack([layer(skipped)], off), blocker: null, held: null, repair: null,
        check: (result) => {
          assert.deepEqual(result.issues, [], skip);
          assert.deepEqual(result.currentCandidate, { prNumber: 42, headSha: HEAD }, skip);
        } },
      { label: `${skip}, checks still running`, stack: stack([layer({ ...skipped, ciStatus: "pending", checks: pending })], off), blocker: null, repair: null },
      { label: `${skip}, the layer below is merged`, stack: stack([merged, layer({ ...skipped, position: 1 })], off), blocker: null, repair: null },
      { label: `${skip}, the person turned Auto land off`, stack: offStack("user", { layers: [layer(skipped)] }), blocker: null, repair: null },
    ];
  }));
});

test("a skipped review still blocks where something waits for it", () => {
  const off = { autoEnqueueWhenReady: false };
  assertBlockerRows([
    ...NOT_ASKED_SKIPS.flatMap((skip): BlockerRow[] => {
      const skipped = skippedAt(HEAD, skip);
      const above = layer({ prNumber: 43, position: 1, branch: "upper", parentBranch: "feature", headSha: NEXT, mergeableHeadSha: NEXT });
      return [
        { label: `${skip}, Auto land on`, stack: stack([layer(skipped)], { autoEnqueueWhenReady: true }), repair: "vortex_skipped" },
        { label: `${skip}, a read that does not say whether Auto land is on`, stack: stack([layer(skipped)]), repair: "vortex_skipped" },
        { label: `${skip}, a second open layer`, stack: stack([layer(skipped), above], off), repair: "vortex_skipped" },
        { label: `${skip}, a layer of a review unit`, stack: { ...unitStack([layer(skipped)]), ...off }, repair: "vortex_skipped" },
      ];
    }),
    ...["billing_unavailable", "billing_blocked"].map((skip): BlockerRow => ({
      label: `${skip}: Vortex was asked and could not review`, stack: stack([layer(skippedAt(HEAD, skip))], off),
      blocker: "Vortex skipped this head: it could not confirm billing", repair: "vortex_skipped",
    })),
    { label: "out of review quota", stack: stack([layer(skippedAt(HEAD, "quota_exceeded"))], off), blocker: "Review skipped, out of review quota" },
    { label: "a review of only a part", stack: stack([layer({ vortexStatus: "incomplete", vortexReview: done(HEAD) })], off),
      blocker: "Vortex reviewed only part of this PR", repair: "vortex_skipped" },
  ]);
});

test("an ignored author's PR that Auto land may take without a review is not blocked by the skip", () => {
  const mayLand = { autoEnqueueWhenReady: true, autoLandIgnoredBots: true };
  const skipped = skippedAt(HEAD, "ignored_author");
  const waitsFor = (reason: string, extra: Partial<StackLayerDto> = {}, wait: Partial<NonNullable<StackDto["autoLandWait"]>> = {}) =>
    ({ ...waiting(reason, wait, [layer({ ...skipped, ...extra })]), ...mayLand });
  const merged = layer({ prNumber: 41, position: 0, branch: "below", state: "merged" });
  const soon = 60_000;
  const late = 46 * 60_000;
  assertBlockerRows([
    { label: "before Auto land has looked at the head", stack: stack([layer(skipped)], mayLand), blocker: null, held: null, repair: null,
      check: (result) => {
        assert.deepEqual(result.issues, []);
        assert.deepEqual(result.currentCandidate, { prNumber: 42, headSha: HEAD });
      } },
    { label: "the layer below is merged", stack: stack([merged, layer({ ...skipped, position: 1 })], mayLand), blocker: null, repair: null },
    { label: "checks are running", stack: waitsFor("ci_pending", { ciStatus: "pending", checks: pending }), now: soon, blocker: null, repair: null },
    { label: "no check has passed yet", stack: waitsFor("bot_pr_untested"), now: soon, blocker: null, repair: null },
    { label: "no check has passed for 46 minutes", stack: waitsFor("bot_pr_untested"), now: late,
      blocker: /^Auto land has waited 46m: /, repair: "auto_land_waiting" },
    { label: "a wait for a review at an older head", stack: waitsFor("vortex_not_green", {}, { headSha: OLDER }), now: late, blocker: null, repair: null },
    { label: "red CI", stack: stack([layer({ ...skipped, ...redCi })], mayLand), blocker: "CI failed — lint", repair: "ci_failure" },
    { label: "a conflict", stack: stack([layer({ ...skipped, ...dirtyMain })], mayLand), blocker: "Merge conflicts vs main", repair: "merge_conflict" },
  ]);
});

test("an ignored author's PR stays blocked by the skip where Auto land asks for a review", () => {
  const blocker = "Vortex skipped this head: the PR author is on the ignored authors list";
  const skipped = skippedAt(HEAD, "ignored_author");
  const mayLand = { autoEnqueueWhenReady: true, autoLandIgnoredBots: true };
  const above = layer({ prNumber: 43, position: 1, branch: "upper", parentBranch: "feature", headSha: NEXT, mergeableHeadSha: NEXT });
  assertBlockerRows([
    { label: "Auto land itself still asks for one at this head", now: 60_000, blocker, repair: "vortex_skipped",
      stack: { ...waiting("vortex_not_green", {}, [layer(skipped)]), autoLandIgnoredBots: true } },
    { label: "the setting is off", stack: stack([layer(skipped)], { ...mayLand, autoLandIgnoredBots: false }), blocker, repair: "vortex_skipped" },
    { label: "the setting is unknown", stack: stack([layer(skipped)], { autoEnqueueWhenReady: true }), blocker, repair: "vortex_skipped" },
    { label: "a read that does not say whether Auto land is on", stack: stack([layer(skipped)], { autoLandIgnoredBots: true }), blocker, repair: "vortex_skipped" },
    { label: "a second open layer", stack: stack([layer(skipped), above], mayLand), blocker, repair: "vortex_skipped" },
    { label: "a layer of a review unit", stack: { ...unitStack([layer(skipped)]), ...mayLand }, blocker, repair: "vortex_skipped" },
    { label: "auto-review off, which the setting does not cover", stack: stack([layer(skippedAt(HEAD, "auto_review_off"))], mayLand),
      blocker: "Vortex auto-review is off, so this head was not reviewed", repair: "vortex_skipped" },
    { label: "reviews off for the repository, which the setting does not cover", stack: stack([layer(skippedAt(HEAD, "repo_disabled"))], mayLand),
      blocker: "Vortex skipped this head: reviews are turned off for this repository", repair: "vortex_skipped" },
  ]);
});

test("what really holds a PR that Vortex skipped is named while Auto land is off", () => {
  const skipped = skippedAt(HEAD, "ignored_author");
  const off = { autoEnqueueWhenReady: false };
  assertBlockerRows([
    { label: "red CI", stack: stack([layer({ ...skipped, ...redCi })], off), blocker: "CI failed — lint", repair: "ci_failure" },
    { label: "a conflict", stack: stack([layer({ ...skipped, ...dirtyMain })], off), blocker: "Merge conflicts vs main", repair: "merge_conflict" },
    { label: "a draft", stack: stack([layer({ ...skipped, draft: true })], off), blocker: "Draft PR" },
    { label: "Auto land switched off by a cancelled entry", stack: offStack("cancelled", { layers: [layer(skipped)] }),
      blocker: "Auto land switched off: its merge queue entry was cancelled", repair: "auto_land_switched_off" },
  ]);
});

test("#9579: a stalled queue is still reported for a stack at a head the queue holds", () => {
  assertBlockerRows(QUEUE_HOLDS.map((hold): BlockerRow => ({
    label: `${hold} for 50 minutes`, stack: stack([atQueueHead(skippedAt(QUEUE_HEAD, "ignored_author"), hold)]), now: QUEUE_NOW,
    entries: [liveEntry({ claimedAt: minutesBefore(50) })],
    blocker: "Merge queue stuck: Merge queue running for 50m: no reason recorded", repair: "queue_stalled",
  })));
});

test("a merge queue batch whose CI the queue still watches is a wait past 45 minutes, and a stall once it stops watching", () => {
  const ci = (observedMinutes: number, ...states: MergeQueueBatchCiCheckState[]) => ({
    sha: NEXT, observedAt: minutesBefore(observedMinutes),
    checks: states.map((state, index) => ({ name: `check-${index}`, state, startedAt: minutesBefore(40), completedAt: null })),
  });
  const running = (extra: Partial<MergeQueueEntryDto>) =>
    bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: minutesBefore(46), ...extra });
  const inBatch = (batchCi: ReturnType<typeof ci>) =>
    running({ batch: { id: "batch", position: 1, size: 6, state: "verifying", landedCount: 0, ci: batchCi } });
  assertBlockerRows([
    { label: "batch CI running, observed 1m ago", stack: stack(), now: QUEUE_NOW, entries: [inBatch(ci(1, "passed", "running"))], blocker: null,
      check: (result) => assert.equal(result.queueWait?.text, 'Merge queue running for 46m: waiting on "check-1", running for 40m (1 of 2 checks passed)') },
    { label: "entry CI running", stack: stack(), now: QUEUE_NOW, entries: [running({ state: "waiting", ci: ci(3, "running") })], blocker: null },
    { label: "batch CI last observed 16m ago", stack: stack(), now: QUEUE_NOW, entries: [inBatch(ci(16, "running"))],
      blocker: "Merge queue stuck: Merge queue running for 46m: no reason recorded", repair: "queue_stalled" },
    { label: "every batch check finished and the batch still held", stack: stack(), now: QUEUE_NOW,
      entries: [inBatch(ci(1, "passed", "skipped"))],
      blocker: "Merge queue stuck: Merge queue running for 46m: no reason recorded", repair: "queue_stalled" },
  ]);
  assert.equal(queueAwaitsLiveCi(inBatch(ci(15, "running")), QUEUE_NOW), true);
  assert.equal(queueAwaitsLiveCi(running({}), QUEUE_NOW), false);
});

test("a merge queue run whose job stays queued for 20 minutes is told once, with a repair that leaves the branch and the queue alone (#11261)", () => {
  const check = (name: string, state: MergeQueueBatchCiCheckState, startedMinutes: number | null) =>
    ({ name, state, startedAt: startedMinutes === null ? null : minutesBefore(startedMinutes), completedAt: null });
  const held = (checks: ReturnType<typeof check>[], extra: Partial<MergeQueueEntryDto> = {}, observedMinutes = 1) =>
    bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: minutesBefore(22),
      batch: { id: "batch", position: 1, size: 6, state: "verifying", landedCount: 0,
        ci: { sha: NEXT, observedAt: minutesBefore(observedMinutes), checks } }, ...extra });
  const machine = check("machine", "passed", 21);
  const scope = (minutes: number | null) => check("CI scope", "queued", minutes);
  const told = 'Merge queue stuck: Merge queue running for 22m: waiting on "CI scope", queued for 20m (1 of 2 checks passed)';
  assertBlockerRows([
    { label: "queued for 20m", stack: stack(), now: QUEUE_NOW, entries: [held([machine, scope(20)])], blocker: told, repair: "queue_stalled",
      steps: [/waits for the CI job "CI scope", queued for 20m, since /, /do not patch or push for this, do not re-run the job, and do not take the stack out of the queue/, /The likely cause is that no runner has taken the job/, /Tell the human which job waits/],
      notSteps: [/mg queue rm/, /gh run rerun/] },
    { label: "a recorded note and the job are both named", stack: stack(), now: QUEUE_NOW,
      blocker: told.replace("22m: ", "22m: updating #42 from main; "),
      entries: [held([machine, scope(20)], { waitReason: "updating #42 from main" })] },
    { label: "the entry's own CI", stack: stack(), now: QUEUE_NOW, blocker: told.replace("running for 22m", "waiting for 22m"),
      entries: [held([], { state: "waiting", batch: null, ci: { sha: HEAD, observedAt: minutesBefore(1), checks: [machine, scope(20)] } })] },
    { label: "queued for 19m", stack: stack(), now: QUEUE_NOW, entries: [held([machine, scope(19)])], blocker: null,
      check: (result) => assert.equal(result.queueWait?.text, 'Merge queue running for 22m: waiting on "CI scope", queued for 19m (1 of 2 checks passed)') },
    { label: "another check runs", stack: stack(), now: QUEUE_NOW, entries: [held([check("core", "running", 5), scope(40)])], blocker: null },
    { label: "a commit status is pending", stack: stack(), now: QUEUE_NOW, entries: [held([check("commit statuses", "running", null), scope(40)])], blocker: null },
    { label: "a check failed", stack: stack(), now: QUEUE_NOW, entries: [held([check("lint", "failed", 5), scope(40)])], blocker: null },
    { label: "a check was cancelled", stack: stack(), now: QUEUE_NOW, entries: [held([check("lint", "cancelled", 5), scope(40)])], blocker: null },
    { label: "last observed 16m ago", stack: stack(), now: QUEUE_NOW, entries: [held([scope(40)], {}, 16)], blocker: null,
      check: (result) => assert.equal(result.queueWait?.text, "Merge queue running for 22m: no reason recorded") },
    { label: "no start time", stack: stack(), now: QUEUE_NOW, entries: [held([scope(null)])], blocker: null },
    { label: "a start in the future", stack: stack(), now: QUEUE_NOW, entries: [held([scope(-3)])], blocker: null },
    { label: "no CI known yet", stack: stack(), now: QUEUE_NOW, entries: [held([], { batch: null })], blocker: null },
  ]);
  const later = [held([machine, scope(30)])];
  const seen = (minutes: number) => stackBlockers(stack(), later, { queueStalledSeenAt: minutesBefore(minutes) }, QUEUE_NOW).attention;
  assert.equal(seen(10), null);
  assert.notEqual(seen(31), null);
  assert.notEqual(stackBlockers(stack(), [held([machine, scope(66)])], { queueStalledSeenAt: minutesBefore(46) }, QUEUE_NOW).attention, null);
});

test("a queued entry behind another stack's live entry is a named wait while the queue keeps moving", () => {
  for (const aheadInRepo of [
    { stackId: "other-stack", state: "running" as const, claimedAt: minutesBefore(45), waitReason: null },
    { stackId: null, state: "waiting" as const, claimedAt: minutesBefore(120), waitReason: null },
  ]) {
    const queued = bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(1), aheadInRepo });
    const wait = mergeQueueWait([queued], QUEUE_NOW);
    assert.equal(wait?.stalled, false);
    const result = stackBlockers(stack(), [queued], {}, QUEUE_NOW);
    assert.equal(result.attention, null);
    assert.equal(result.repair, null);
    assert.equal(result.queueWait?.text, wait?.text);
  }
  assert.equal(mergeQueueWait([bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(1),
    aheadInRepo: { stackId: "eb5aa0c4", state: "running", claimedAt: minutesBefore(45), waitReason: null } })], QUEUE_NOW)?.text,
  "Queued 1m behind stack eb5aa0c4, which has been running in the merge queue for 45m");
});

test("a queue wait says why the entry runs alone, queued or live", () => {
  const live = { kind: "no_other_ready", text: "Running alone: no other pull request is ready" };
  const planned = { kind: "several_open_prs", text: "Will run alone: its stack has 2 pull requests that land together" };
  const entry = { bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(1) };
  const held = "held out of batches: is a multi-PR stack; runs alone once the 1 older entry ahead of it has landed or bounced";
  const textOf = (overrides: Partial<MergeQueueEntryDto>) => mergeQueueWait([bounce({ ...entry, ...overrides })], QUEUE_NOW)?.text;
  assert.equal(
    textOf({ state: "running", claimedAt: minutesBefore(2), waitReason: "updating #42 from main", alone: live }),
    `Merge queue running for 2m: updating #42 from main. ${live.text}`,
  );
  assert.equal(textOf({ state: "running", claimedAt: minutesBefore(2), alone: live }), `Merge queue running for 2m. ${live.text}`);
  assert.equal(
    textOf({ state: "queued", waitReason: held, alone: planned }),
    `Queued 1m in the merge queue, not picked up yet. ${planned.text}`,
  );
  assert.equal(
    textOf({ state: "queued", alone: planned, aheadInRepo: { stackId: "eb5aa0c4", state: "running", claimedAt: minutesBefore(5), waitReason: null } }),
    `Queued 1m behind stack eb5aa0c4, which has been running in the merge queue for 5m. ${planned.text}`,
  );
});

test("the repair for a stalled entry that runs alone gives the same reason as its status text", () => {
  const alone = { kind: "no_other_ready", text: "Running alone: no other pull request is ready" };
  const stepsOf = (overrides: Partial<MergeQueueEntryDto>) => {
    const entry = bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: minutesBefore(50), ...overrides });
    const repair = stackBlockers(stack(), [entry], {}, QUEUE_NOW).repair;
    return repair?.kind === "queue_stalled" ? repair.steps : "";
  };
  assert.match(stepsOf({ alone }), /without landing or bouncing it\. Running alone: no other pull request is ready\. If the note/);
  assert.doesNotMatch(stepsOf({ alone }), /recorded no reason/);
  assert.match(stepsOf({ alone, waitReason: "gh_error: Server Error" }),
    /its last note is: gh_error: Server Error\. Running alone: no other pull request is ready\. If the note/);
  assert.match(stepsOf({}), /, and it recorded no reason\. If the note/);
});

test("#8884: a stack queued behind a batch whose CI is still in flight waits, and is told only once the queue has not moved for 3 hours", () => {
  const behind = (claimedMinutes: number, progressMinutes: number | null) => bounce({
    state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(Math.min(claimedMinutes, 30)),
    aheadInRepo: { stackId: "6794c51c", state: "running", claimedAt: minutesBefore(claimedMinutes), waitReason: null },
    repoQueue: { queuedAhead: 6, progressAt: progressMinutes === null ? null : minutesBefore(progressMinutes) },
  });
  for (const [claimed, progress] of [[49, 49], [170, 170], [240, 60]] as const) {
    const result = stackBlockers(stack(), [behind(claimed, progress)], {}, QUEUE_NOW);
    assert.equal(result.attention, null, `claimed ${claimed}m, progress ${progress}m`);
    assert.match(result.queueWait?.text ?? "", /^Queued \d+m behind stack 6794c51c, which has been running in the merge queue for \d+m$/);
  }
  const stuck = stackBlockers(stack(), [behind(200, 190)], {}, QUEUE_NOW);
  assert.equal(stuck.attention?.blocker,
    "Merge queue stuck: Queued 30m behind stack 6794c51c, which has been running in the merge queue for 200m; the queue has not started, landed or bounced an entry for 190m, past the 180m ceiling");
  assert.equal(stuck.repair?.kind, "queue_stalled");
  const steps = stuck.repair?.kind === "queue_stalled" ? stuck.repair.steps : "";
  assert.match(steps, /behind stack 6794c51c/);
  assert.match(steps, /Nothing on feature needs a change/);
  assert.match(steps, /mg queue rm 6794c51c/);
  assert.doesNotMatch(steps, /has held #42/);
  assert.doesNotMatch(steps, /mg queue rm stack,/);
  assert.equal(stuck.queueStalledReported, true);
  const noProgressRecord = stackBlockers(stack(), [behind(200, null)], {}, QUEUE_NOW);
  assert.equal(noProgressRecord.repair?.kind, "queue_stalled");
});

test("#8884: the stack's own entry is stalled when its CI failed, was cancelled or has run past 3 hours", () => {
  const ci = (...states: MergeQueueBatchCiCheckState[]) => ({
    sha: NEXT, observedAt: minutesBefore(1),
    checks: states.map((state, index) => ({ name: `check-${index}`, state, startedAt: minutesBefore(40), completedAt: null })),
  });
  const inBatch = (claimedMinutes: number, batchCi: ReturnType<typeof ci>) => bounce({ state: "running", bounceDetail: null, finishedAt: null,
    claimedAt: minutesBefore(claimedMinutes), batch: { id: "batch", position: 1, size: 5, state: "verifying", landedCount: 0, ci: batchCi } });
  assertBlockerRows([
    { label: "queued checks beside a running one, 46m", stack: stack(), now: QUEUE_NOW, entries: [inBatch(46, ci("passed", "running", "queued"))], blocker: null },
    { label: "running, 170m", stack: stack(), now: QUEUE_NOW, entries: [inBatch(170, ci("running"))], blocker: null },
    { label: "a failed check beside a running one", stack: stack(), now: QUEUE_NOW, entries: [inBatch(46, ci("failed", "running"))],
      blocker: "Merge queue stuck: Merge queue running for 46m: no reason recorded", repair: "queue_stalled" },
    { label: "a cancelled check beside a queued one", stack: stack(), now: QUEUE_NOW, entries: [inBatch(46, ci("cancelled", "queued"))],
      blocker: "Merge queue stuck: Merge queue running for 46m: no reason recorded", repair: "queue_stalled" },
    { label: "CI still running past the ceiling", stack: stack(), now: QUEUE_NOW, entries: [inBatch(181, ci("running"))],
      blocker: 'Merge queue stuck: Merge queue running for 181m: waiting on "check-0", running for 40m (0 of 1 checks passed); its CI is still in flight past the 180m ceiling',
      repair: "queue_stalled", steps: [/has held #42/] },
  ]);
  assert.equal(queueAwaitsLiveCi(inBatch(46, ci("failed", "running")), QUEUE_NOW), false);
});

test("#8884: a queue stall the watch already reported stays quiet for 45 minutes, and a new stall reports at once", () => {
  const held = bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: minutesBefore(50) });
  const first = stackBlockers(stack(), [held], {}, QUEUE_NOW);
  assert.equal(first.repair?.kind, "queue_stalled");
  assert.equal(first.queueStalledReported, true);
  const seenAt = new Date(QUEUE_NOW).toISOString();
  const restarted = stackBlockers(stack(), [held], { queueStalledSeenAt: seenAt }, QUEUE_NOW + 60_000);
  assert.equal(restarted.attention, null);
  assert.equal(restarted.repair, null);
  assert.equal(restarted.queueStalledReported, false);
  assert.match(restarted.queueWait?.text ?? "", /^Merge queue running for 51m/);
  const later = stackBlockers(stack(), [held], { queueStalledSeenAt: seenAt }, QUEUE_NOW + 45 * 60_000);
  assert.equal(later.repair?.kind, "queue_stalled");
  const reclaimed = bounce({ state: "running", bounceDetail: null, finishedAt: null, claimedAt: new Date(QUEUE_NOW + 60_000).toISOString() });
  const fresh = stackBlockers(stack(), [reclaimed], { queueStalledSeenAt: seenAt }, QUEUE_NOW + 47 * 60_000);
  assert.equal(fresh.repair?.kind, "queue_stalled");
  const notPickedUp = bounce({ state: "queued", bounceDetail: null, finishedAt: null, enqueuedAt: minutesBefore(50),
    repoQueue: { queuedAhead: 0, progressAt: minutesBefore(300) } });
  assert.equal(stackBlockers(stack(), [notPickedUp], { queueStalledSeenAt: seenAt }, QUEUE_NOW + 60_000).attention, null);
  assert.equal(queueStalledSeen({ text: "", stalled: true, since: null, waitReason: null }, seenAt, QUEUE_NOW), false);
});

test("pending CI is attention only when Cyclone proved the runs cancelled and left it for a person", () => {
  const cancelledChecks = (headSha: string) => ({ total: 1, success: 0, pending: 1, failure: 0, failingName: null, cancelledOnly: true, namedRunsCompleteHeadSha: headSha });
  assertBlockerRows([
    { label: "cancelled runs left for a person", stack: stack([layer({ ciStatus: "pending", checks: cancelledChecks(HEAD), ...ciHandoff("ci_rerun_exhausted") })]),
      blocker: CI_DID_NOT_FINISH_BLOCKER, steps: [/gh run rerun <run-id>/],
      check: (result) => assert.match(result.repair?.kind === "ci_failure" ? result.repair.note ?? "" : "", /left it for a person/) },
    { label: "plain pending CI", stack: stack([layer({ ciStatus: "pending" })]), blocker: null },
    { label: "pending CI with an older handoff", stack: stack([layer({ ciStatus: "pending", cycloneCiHandoff: { headSha: NEXT, reason: "x", at: null } })]), blocker: null },
    ...[null, { total: 1, success: 0, pending: 1, failure: 0, failingName: null }, { total: 2, success: 0, pending: 2, failure: 0, failingName: null, cancelledOnly: false }]
      .map((checks): BlockerRow => ({ label: `active or legacy pending CI ${JSON.stringify(checks)}`, blocker: null, repair: null,
        stack: stack([layer({ ciStatus: "pending", checks, ...ciHandoff("ci_unverified") })]) })),
    { label: "cancelled evidence from an older head", stack: stack([layer({ ciStatus: "pending", checks: cancelledChecks(NEXT), ...ciHandoff() })]), blocker: null },
    ...[{ ...vortexBusy }, { agentsBusy: { vortex: false, cyclone: true, headSha: HEAD } }].map((busy): BlockerRow => ({
      label: `cancelled CI while busy ${JSON.stringify(busy)}`, blocker: null,
      stack: stack([layer({ ciStatus: "pending", checks: cancelledChecks(HEAD), ...ciHandoff(), ...busy })]) })),
    { label: "a failed Vortex review with a cancelled CI handoff", blocker: "Review failed", repair: "vortex_failed",
      stack: stack([layer({ ciStatus: "pending", vortexStatus: "failed", ...ciHandoff(), checks: cancelledChecks(HEAD) })]) },
  ]);
});

test("Auto land's mergeability settle names a Merge state unknown issue only at that layer's head (#3020)", () => {
  const unknown = layer({ mergeable: null, mergeableState: null, mergeableHeadSha: null });
  assertBlockerRows([
    { label: "settle at the head", stack: { ...stack([unknown]), autoEnqueueSettle: mergeabilitySettle(42, HEAD) }, blocker: null,
      check: (result) => {
        assert.deepEqual(result.issues, [{ prNumber: 42, headSha: HEAD, bounceKind: null,
          blocker: "Merge state unknown vs main; Auto land is waiting for a mergeability verdict" }]);
        assert.match(stackBlockersSummary(result.attention, result.issues), /issues: #42 Merge state unknown vs main; Auto land is waiting/);
      } },
    { label: "settle at an older head", stack: { ...stack([unknown]), autoEnqueueSettle: mergeabilitySettle(42, NEXT) },
      check: (result) => assert.deepEqual(result.issues, []) },
    { label: "an already pending layer", stack: { ...stack([layer({ mergeable: null, mergeableState: "pending", mergeableHeadSha: HEAD })]),
      autoEnqueueSettle: mergeabilitySettle(42, HEAD) },
      check: (result) => assert.deepEqual(result.issues.map((issue) => issue.blocker), ["Merge state unknown vs main"]) },
    { label: "another settle action", stack: { ...stack([unknown]), autoEnqueueSettle: { ...mergeabilitySettle(42, HEAD), action: "ready" } },
      check: (result) => assert.deepEqual(result.issues, []) },
  ]);
});

test("seam and Vortex review states are attention, held or quiet by head and by what is running", () => {
  const cyclonePatchingLayer = layer({ cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: HEAD }] });
  const promoted = seamUnit(stack(), "findings", HEAD);
  promoted.unit!.members[1] = { ...promoted.unit!.members[1]!, promotedHeadSha: HEAD };
  const upstack = seamUnit(stack([layer(), layer({ prNumber: 43, position: 1, branch: "upper", parentBranch: "feature", headSha: NEXT })]), "none", null);
  upstack.unit!.members.push({ prNumber: 43, promotedHeadSha: null, promotedAt: "2026-09-27T00:28:21Z", seamState: "findings", seamReviewedSha: NEXT } as UnitMember);
  const quiet = (result: Blockers) => {
    assert.equal(result.held, null);
    assert.deepEqual(result.issues, []);
  };
  const failedReview = layer({
    vortexStatus: "failed", reviewStatus: "changes_requested",
    vortexReview: { status: "failed", skip_reason: null, pass: 1, head_sha: HEAD, phase: null, started_at: null, stoppable: false, source: "pr_reviews" },
    cycloneHandoff: { headSha: HEAD, reason: "left_for_human", at: null },
  });
  assertBlockerRows([
    { label: "seam findings at the head", stack: seamUnit(stack(), "findings", HEAD), now: 0,
      blocker: "Seam findings", bounceKind: null, prNumber: 42, headSha: HEAD },
    { label: "seam findings at an abbreviated head", stack: seamUnit(stack(), "findings", HEAD.slice(0, 7).toUpperCase()), now: 0, blocker: "Seam findings" },
    ...[null, NEXT, HEAD].map((reviewed): BlockerRow => ({
      label: `failed seam reviewed at ${reviewed}`, stack: seamUnit(stack(), "failed", reviewed), now: 0, blocker: "Seam review failed" })),
    ...([["findings", NEXT], ["findings", null], ["approved", NEXT]] as const).map(([seamState, reviewed]): BlockerRow => ({
      label: `${seamState} verdict for ${reviewed}`, stack: seamUnit(stack(), seamState, reviewed), now: 0,
      blocker: "Seam verdict is for an older head, no review running", prNumber: 42, repair: "seam_review_stuck", steps: [/click Continue on the stack/] })),
    ...([
      ["reviewing", "Seam review stuck in reviewing, no review running"],
      ["pending_rereview", "Seam re-review pending, no review running"],
    ] as const).flatMap(([seamState, blocker]): BlockerRow[] => [
      { label: `seam ${seamState} with no review running`, stack: seamUnit(stack(), seamState, NEXT), now: 0,
        blocker, prNumber: 42, headSha: HEAD, repair: "seam_review_stuck",
        steps: [new RegExp(`is ${seamState} but no seam review is queued or running`)] },
      { label: `seam ${seamState} while its review runs`, stack: seamUnit(stack([layer(vortexBusy)]), seamState, NEXT), blocker: null, check: quiet },
      { label: `seam ${seamState} while Cyclone patches`, stack: seamUnit(stack([cyclonePatchingLayer]), seamState, NEXT), now: 0,
        blocker: null, held: blocker, actAfter: "agents_idle" },
    ]),
    ...["approved", "none"].map((seamState): BlockerRow => ({
      label: `seam ${seamState} at the head`, stack: seamUnit(stack(), seamState, HEAD), now: 0, blocker: null, held: null })),
    { label: "pending seam with no review running", stack: seamUnit(stack(), "pending", null), now: 0,
      blocker: "Seam review pending, no review running", prNumber: 42, headSha: HEAD },
    { label: "pending seam while Cyclone patches", stack: seamUnit(stack([cyclonePatchingLayer]), "pending", null), now: 0,
      blocker: null, held: "Seam review pending, no review running", actAfter: "agents_idle",
      check: (result) => assert.deepEqual(result.held?.waitingOn, ["cyclone"]) },
    { label: "pending seam while its review runs", stack: seamUnit(stack([layer(vortexBusy)]), "pending", null), blocker: null, check: quiet },
    ...[NEXT, null].map((reviewed): BlockerRow => ({
      label: `seam findings at ${reviewed} while the re-review runs`, stack: seamUnit(stack([layer(vortexBusy)]), "findings", reviewed), blocker: null, check: quiet })),
    { label: "stale approved seam after a review at the head", blocker: null,
      stack: seamUnit(stack([layer({ vortexReview: { status: "done", skip_reason: null, pass: 1, head_sha: HEAD, phase: null,
        started_at: null, stoppable: false, source: "pr_reviews" } })]), "approved", NEXT) },
    { label: "seam findings before any member is promoted", stack: seamUnit(stack(), "findings", HEAD, []), now: 0, blocker: null, held: null },
    { label: "seam findings on a promoted member", stack: promoted, now: 0, blocker: null, held: null },
    { label: "seam findings on an upstack member", stack: upstack, now: 0, blocker: "Seam findings", prNumber: 43, headSha: NEXT,
      check: (result) => {
        assert.deepEqual(result.currentCandidate, { prNumber: 42, headSha: HEAD });
        assert.deepEqual(result.issues, []);
      } },
    { label: "quota-skipped review at the head", stack: stack([layer({ vortexStatus: "skipped", vortexReview: quotaSkipped })]), now: 0,
      blocker: "Review skipped, out of review quota", prNumber: 42, headSha: HEAD },
    { label: "quota-skipped review while Cyclone patches", now: 0, blocker: null, held: "Review skipped, out of review quota", actAfter: "agents_idle",
      stack: stack([layer({ vortexStatus: "skipped", vortexReview: quotaSkipped, cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: HEAD }] })]) },
    ...([{ ...quotaSkipped, skip_reason: "head_superseded" }, { ...quotaSkipped, head_sha: NEXT }, { ...quotaSkipped, status: "reviewing" }] as const)
      .map((review): BlockerRow => ({ label: JSON.stringify(review), stack: stack([layer({ vortexReview: review })]), blocker: null })),
    { label: "incomplete review at an older head", blocker: null,
      stack: stack([layer({ vortexStatus: "incomplete", vortexReview: { ...quotaSkipped, status: "done", skip_reason: null, head_sha: NEXT } })]) },
    { label: "auto_review_off skip while Vortex works the head", blocker: null,
      stack: stack([layer({ vortexStatus: "skipped", vortexReview: { ...quotaSkipped, skip_reason: "auto_review_off" }, agentRuns: [{ agent: "vortex", status: "reviewing", sha: HEAD }] })]) },
    { label: "incomplete review while it runs", blocker: null,
      stack: stack([layer({ vortexStatus: "incomplete", vortexReview: { ...quotaSkipped, status: "reviewing", skip_reason: null } })]),
      check: (result) => assert.deepEqual(result.busy, []) },
    { label: "auto_review_off skip at an older head", blocker: null,
      stack: stack([layer({ vortexStatus: "skipped", vortexReview: { ...quotaSkipped, skip_reason: "auto_review_off", head_sha: NEXT } })]) },
    { label: "Review failed", stack: stack([layer({ vortexStatus: "failed" })]), blocker: "Review failed", repair: "vortex_failed",
      steps: [/Run the review again with mergestorm pr owner\/repo#42 --start --head [0-9a-f]+ \(the MCP tool review_start_pr is the same start\), which prints whether Vortex started/, /a new commit pushed to feature also queues one\. If it fails again, tell the human/] },
    { label: "a failed review with no retry ahead of Cyclone's handoff", stack: stack([failedReview]), now: settledPlus(1), blocker: "Review failed", repair: "vortex_failed" },
    { label: "a failed review with a retry scheduled", now: settledPlus(1),
      stack: stack([{ ...failedReview, vortexReview: { ...failedReview.vortexReview!, skip_reason: "retry_scheduled" } }]),
      check: (result) => assert.notEqual(result.attention?.blocker, "Review failed") },
  ]);
});

test("each layer shape is attention with the label the MCP tools show, and its repair", () => {
  const restackError = (kind: "push_failed" | "checkout_failed" | "head_unresolved" | "retarget_failed", detail = "failure", attempts = 1) =>
    ({ restackError: { kind, detail, headSha: HEAD, attemptedAt: "", attempts, backupRef: null } });
  const directChild = (conflict: Partial<StackLayerDto>) => stack([layer(), layer({ prNumber: 43, position: 1, parentBranch: "feature", headSha: NEXT, ...conflict })]);
  const noIssues = (result: Blockers) => assert.deepEqual(result.issues, []);
  const reviewingNow: Partial<StackLayerDto> = { vortexStatus: "reviewing",
    vortexReview: { status: "reviewing", head_sha: HEAD, pass: 1 } as StackLayerDto["vortexReview"],
    agentRuns: [{ agent: "vortex", status: "reviewing", sha: HEAD }] };
  const notHeld = (result: Blockers) => {
    assert.equal(result.held, null);
    assert.deepEqual(result.busy, []);
  };
  assertBlockerRows([
    { label: "conflicted non-adjacent child", now: 0, blocker: "Conflict", prNumber: 44, headSha: NEXT, check: noIssues,
      stack: stack([
        layer(),
        layer({ prNumber: 43, position: 1, branch: "middle", parentBranch: "feature" }),
        layer({ prNumber: 44, position: 2, parentBranch: "feature", headSha: NEXT, state: "conflict" }),
      ]) },
    ...[
      { state: "conflict" as const },
      { restackError: { kind: "rebase_conflict" as const, detail: "conflict", headSha: NEXT, attemptedAt: "", attempts: 1, backupRef: null } },
    ].map((conflict): BlockerRow => ({ label: `conflicted direct child ${JSON.stringify(conflict)}`, stack: directChild(conflict), now: 0,
      blocker: "Conflict", prNumber: 43, headSha: NEXT,
      check: (result) => {
        assert.deepEqual(result.currentCandidate, { prNumber: 42, headSha: HEAD });
        assert.deepEqual(result.issues, []);
      } })),
    ...([
      [{ state: "conflict" }, "Conflict"],
      [{ draft: true }, "Draft PR"],
      [{ mergeable: false }, "Merge conflicts vs main"],
      [{ vortexStatus: "failed" }, "Review failed"],
      [restackError("push_failed"), "Restack failed"],
      [restackError("push_failed", "force-push failed: ! [remote rejected] b -> b (failure)", 3), "Restack failed"],
      [restackError("checkout_failed"), "Restack failed"],
      [restackError("head_unresolved"), "Restack failed"],
    ] as [Partial<StackLayerDto>, string][]).map(([overrides, blocker]): BlockerRow => ({
      label: `MCP label ${blocker} ${JSON.stringify(overrides)}`, stack: stack([layer(overrides)]), now: 0, blocker })),
    ...(["checkout_failed", "head_unresolved", "retarget_failed"] as const).map((kind): BlockerRow => ({
      label: `Restack failed (${kind})`, stack: stack([layer({ state: "needs_restack", ...restackError(kind, "boom") })]), now: 0,
      blocker: "Restack failed", repair: "restack_failed",
      steps: [new RegExp(`\\(${kind}: boom\\)`), /git merge origin\/main/, /clears Restack failed once the pushed head contains the tip of main/],
      check: (result) => {
        assert.equal(result.repair?.kind === "restack_failed" ? result.repair.liveParent : null, "main");
        assert.equal(result.repair?.kind === "restack_failed" ? result.repair.restackKind : null, kind);
      } })),
    ...[1, 2].map((attempts): BlockerRow => ({
      label: `retryable push failure at attempt ${attempts}`, now: 0, blocker: null, held: null,
      stack: stack([layer({ state: "needs_restack", ...restackError("push_failed", "force-push failed: ! [remote rejected] b -> b (failure)", attempts) })]) })),
    { label: "a merge conflict while Vortex reviews (#7010)", stack: stack([layer({ mergeable: false, mergeableState: "dirty", ...reviewingNow })]),
      blocker: "Merge conflicts vs main", check: notHeld },
    { label: "a restack conflict while Vortex reviews (#7010)", stack: stack([layer({ state: "conflict", ...reviewingNow })]), blocker: "Conflict", check: notHeld },
    { label: "movement-lab#1896 while Vortex re-reviews a Cyclone push", prNumber: 1896, blocker: "Merge conflicts vs main", repair: "merge_conflict",
      stack: stack([layer({ prNumber: 1896, branch: "ms/lod-workers", mergeable: false, mergeableState: "dirty", vortexStatus: "reviewing",
        vortexReview: { status: "reviewing", head_sha: HEAD, pass: 2 } as StackLayerDto["vortexReview"],
        agentRuns: [{ agent: "vortex", status: "reviewing", sha: HEAD }] })]) },
    { label: "a Draft PR while Vortex reviews", stack: stack([layer({ draft: true, ...reviewingNow })]), blocker: null,
      check: (result) => assert.deepEqual(result.held?.waitingOn, ["vortex"]) },
  ]);
});

function incompleteAt(coverage: { reviewed: number; total: number; unreadable?: number; unread?: string[] }): StackLayerDto {
  return layer({
    vortexStatus: "incomplete",
    vortexReview: { status: "done", skip_reason: null, pass: 1, head_sha: HEAD, phase: null, started_at: null,
      stoppable: false, source: "pr_reviews", settled_at: SETTLED },
    agentRuns: [{ agent: "vortex", status: "incomplete", sha: HEAD, coverage }],
  });
}

test("files Vortex cannot read get the dismiss comment as the repair, not a re-review that changes nothing", () => {
  const result = stackBlockers(stack([incompleteAt({
    reviewed: 34, total: 37, unreadable: 3,
    unread: ["scripts/outreach.py", "scripts/outreach_rules.py", "tests/test_outreach_visit.py"],
  })]));
  assert.equal(result.attention?.blocker, "Vortex reviewed only part of this PR");
  assert.equal(result.repair?.kind, "vortex_skipped");
  const steps = result.repair?.steps ?? "";
  assert.match(steps, /Vortex cannot read 3 file\(s\) in #42/);
  assert.match(steps, /`scripts\/outreach\.py`, `scripts\/outreach_rules\.py`, `tests\/test_outreach_visit\.py`\./);
  assert.match(steps, /starting another review reads the same files and changes nothing/);
  assert.match(steps, /first line is mergestorm-loop: dismiss, followed by one line per unread file/);
  assert.doesNotMatch(steps, /@mergestorm-vortex review/);
});

test("more unreadable files than the status lists says the refusal names the rest", () => {
  const result = stackBlockers(stack([incompleteAt({ reviewed: 1, total: 30, unreadable: 25, unread: ["a.py", "b.py"] })]));
  assert.match(result.repair?.steps ?? "", /`a\.py`, `b\.py`\./);
  assert.match(result.repair?.steps ?? "", /This status names 2 of them; post the comment for the files you know and Vortex's refusal reply names the rest\./);
});

test("an incomplete review with no unreadable file gives the start command that continues it", () => {
  const result = stackBlockers(stack([incompleteAt({ reviewed: 21, total: 32 })]));
  assert.match(result.repair?.steps ?? "", /left the rest unreviewed/);
  assert.match(result.repair?.steps ?? "", /start a review with mergestorm pr owner\/repo#42 --start --head [0-9a-f]+ or the MCP tool review_start_pr/);
});

const RERUN_SHOWN_AT = Date.parse("2026-12-01T15:41:30Z");
const redAt = (name: string, failure = 1) => layer({
  ciStatus: "failure", checks: { total: 9, success: 8 - failure + 1, pending: 0, failure, failingName: name },
});
const pendingAgain = () => layer({
  ciStatus: "pending", checks: { total: 9, success: 7, pending: 2, failure: 0, failingName: null },
});
const seenWorkspaceTests = (overrides: Partial<Parameters<typeof encodeCiFailureSeen>[0]> = {}) => encodeCiFailureSeen({
  headSha: HEAD, seenAt: new Date(RERUN_SHOWN_AT).toISOString(), check: "Workspace tests", failures: 1, ...overrides,
});

test("#8144: red CI names the failed check and what the restart must carry to stay quiet about it", () => {
  const result = stackBlockers(stack([redAt("Workspace tests")]), [], {}, RERUN_SHOWN_AT);
  assert.equal(result.attention?.blocker, "CI failed — Workspace tests");
  assert.deepEqual(result.ciFailure, { headSha: HEAD, check: "Workspace tests", failures: 1 });
});

test("#8144: after the re-run, the same failed check at the same head stays quiet while the new attempt's runs do not exist yet", () => {
  const result = stackBlockers(stack([redAt("Workspace tests")]), [], { ciFailureSeen: seenWorkspaceTests() },
    RERUN_SHOWN_AT + 3 * 60_000);
  assert.equal(result.attention, null);
  assert.equal(result.ciFailure, null);
});

test("#8144: a stale Auto land failing-check wait at the acknowledged head stays quiet while the layer reads pending", () => {
  const target = waiting("ci_failure", { since: "2026-12-01T15:41:20Z", detail: null }, [pendingAgain()]);
  assert.equal(stackBlockers(target, [], {}, RERUN_SHOWN_AT + 4 * 60_000).attention?.blocker,
    "CI failed — Auto land reads a failing check on GitHub at this head");
  const quiet = stackBlockers(target, [], { ciFailureSeen: seenWorkspaceTests() }, RERUN_SHOWN_AT + 4 * 60_000);
  assert.equal(quiet.attention, null);
});

test("#8144: the acknowledgement is kept while the head reads red or Auto land still reads a failure there, and dropped once neither does", () => {
  const token = seenWorkspaceTests();
  const later = RERUN_SHOWN_AT + 4 * 60_000;
  assert.equal(ciFailureSeenAfterRead(stack([redAt("Workspace tests")]), token, later), token);
  assert.equal(ciFailureSeenAfterRead(waiting("ci_failure", {}, [pendingAgain()]), token, later), token);
  assert.equal(ciFailureSeenAfterRead(stack([pendingAgain()]), token, later), null);
  assert.equal(ciFailureSeenAfterRead(waiting("ci_pending", {}, [pendingAgain()]), token, later), null);
  assert.equal(ciFailureSeenAfterRead(stack([redAt("Workspace tests")]), token, RERUN_SHOWN_AT + 45 * 60_000), null);
  assert.equal(ciFailureSeenAfterRead(stack([layer({ ...redAt("Workspace tests"), headSha: OLDER })]), token, later), null);
  assert.equal(ciFailureSeenAfterRead(stack([redAt("Workspace tests")]), "not a token", later), null);
});

test("#8144: once the acknowledgement is dropped, the new attempt's failure of the same check is reported", () => {
  const token = seenWorkspaceTests();
  const kept = ciFailureSeenAfterRead(stack([pendingAgain()]), token, RERUN_SHOWN_AT + 5 * 60_000);
  const result = stackBlockers(stack([redAt("Workspace tests")]), [], { ciFailureSeen: kept }, RERUN_SHOWN_AT + 16 * 60_000);
  assert.equal(result.attention?.blocker, "CI failed — Workspace tests");
});

test("#8144: a different failing check, a second failure, a new head or 45 minutes report again at once", () => {
  const seen = { ciFailureSeen: seenWorkspaceTests() };
  const soon = RERUN_SHOWN_AT + 60_000;
  assert.equal(stackBlockers(stack([redAt("Core CI")]), [], seen, soon).attention?.blocker, "CI failed — Core CI");
  assert.equal(stackBlockers(stack([redAt("Workspace tests", 2)]), [], seen, soon).attention?.blocker,
    "CI failed — Workspace tests");
  assert.equal(stackBlockers(stack([layer({ ...redAt("Workspace tests"), headSha: OLDER })]), [], seen, soon)
    .attention?.blocker, "CI failed — Workspace tests");
  assert.equal(stackBlockers(stack([redAt("Workspace tests")]), [], seen, RERUN_SHOWN_AT + 45 * 60_000)
    .attention?.blocker, "CI failed — Workspace tests");
});

test("#8144: the acknowledgement does not hide another blocker on the head", () => {
  const seen = { ciFailureSeen: seenWorkspaceTests({ check: null, failures: 0 }) };
  const conflict = stackBlockers(stack([layer({ ...redAt("Workspace tests"), state: "conflict" })]), [], seen, RERUN_SHOWN_AT);
  assert.equal(conflict.attention?.blocker, "Conflict");
  assert.equal(conflict.ciFailure, null);
  const findingsLeft = stackBlockers(stack([{ ...changesRequested(), ...redAt("Workspace tests"), reviewStatus: "changes_requested" }]),
    [], { ciFailureSeen: seenWorkspaceTests() }, RERUN_SHOWN_AT + 60_000);
  assert.notEqual(findingsLeft.attention?.blocker?.startsWith("CI failed"), true);
});

test("#8144: the token round-trips and refuses anything else", () => {
  const seen = { headSha: HEAD, seenAt: "2026-12-01T15:41:30.000Z", check: "Core CI (Node 22)", failures: 1 };
  assert.deepEqual(decodeCiFailureSeen(encodeCiFailureSeen(seen)), seen);
  assert.match(encodeCiFailureSeen(seen), /^[A-Za-z0-9_-]+$/);
  assert.equal(decodeCiFailureSeen(Buffer.from(JSON.stringify({ ...seen, failures: -1 })).toString("base64url")), null);
  assert.equal(decodeCiFailureSeen(Buffer.from("{").toString("base64url")), null);
  assert.equal(decodeCiFailureSeen(null), null);
});

const PENDING_SINCE = "2026-12-01T14:54:00.000Z";
const minutesAfterPending = (minutes: number) => Date.parse(PENDING_SINCE) + minutes * 60_000;
const pendingWait = (since = PENDING_SINCE) => waiting("ci_pending", { since });

test("#8171: the CI pending reminder is attention at 45 minutes and says the watch may record it", () => {
  const result = stackBlockers(pendingWait(), [], {}, minutesAfterPending(45));
  assert.match(result.attention?.blocker ?? "", /^CI pending for 45m/);
  assert.equal(result.ciPendingReminder, true);
  assert.equal(stackBlockers(pendingWait(), [], {}, minutesAfterPending(44)).attention, null);
});

test("#8171: a restart carrying the time the reminder was shown stays quiet about the same pending wait", () => {
  const shown = new Date(minutesAfterPending(45)).toISOString();
  const quiet = stackBlockers(pendingWait(), [], { ciPendingSeenAt: shown }, minutesAfterPending(46));
  assert.equal(quiet.attention, null);
  assert.equal(quiet.ciPendingReminder, false);
  assert.equal(stackBlockers(pendingWait(), [], { ciPendingSeenAt: shown }, minutesAfterPending(89)).attention, null);
});

const NO_RUNNER = 'No runner has taken the check "Core CI" since 2026-12-27 18:02 UTC. It asks for a runner with these labels: self-hosted, small';
const BUSY_RUNNER = 'The check "Core CI" has waited for a free runner since 2026-12-27 18:02 UTC. It asks for a runner with this label: small';

test("#12374: a job that no runner takes is attention at 15 minutes, and its repair asks for no commit", () => {
  const stuck = waiting("ci_pending", { since: PENDING_SINCE, detail: NO_RUNNER });
  assert.equal(stackBlockers(stuck, [], {}, minutesAfterPending(14)).attention, null);
  const result = stackBlockers(stuck, [], {}, minutesAfterPending(15));
  assert.equal(result.attention?.blocker, `CI pending for 15m — ${NO_RUNNER}. Auto land will not queue it`);
  assert.equal(result.repair?.kind, "ci_pending");
  assert.match(JSON.stringify(result.repair), /No commit helps here: do not patch or push.*look at the runners with these labels/);
  assert.ok(stackBlockerClockEdges(stuck, [], {}, minutesAfterPending(14)).includes(minutesAfterPending(15)));
  const shown = { ciPendingSeenAt: new Date(minutesAfterPending(15)).toISOString() };
  assert.equal(stackBlockers(stuck, [], shown, minutesAfterPending(59)).attention, null);
  assert.notEqual(stackBlockers(stuck, [], shown, minutesAfterPending(60)).attention, null);
});

test("#12374: a job whose runners are only busy waits 45 minutes like any other check, and is named", () => {
  const busy = waiting("ci_pending", { since: PENDING_SINCE, detail: BUSY_RUNNER });
  assert.equal(stackBlockers(busy, [], {}, minutesAfterPending(44)).attention, null);
  assert.equal(stackBlockers(busy, [], {}, minutesAfterPending(45)).attention?.blocker, `CI pending for 45m — ${BUSY_RUNNER}. Auto land will not queue it`);
});

test("#8171: the same pending wait is reminded again 45 minutes after it was shown", () => {
  const shown = new Date(minutesAfterPending(45)).toISOString();
  const again = stackBlockers(pendingWait(), [], { ciPendingSeenAt: shown }, minutesAfterPending(90));
  assert.match(again.attention?.blocker ?? "", /^CI pending for 90m/);
  assert.equal(again.ciPendingReminder, true);
});

test("#8171: a pending wait that began after the reminder was shown gets its own reminder", () => {
  const shown = new Date(minutesAfterPending(45)).toISOString();
  const laterSince = new Date(minutesAfterPending(50)).toISOString();
  const later = stackBlockers(pendingWait(laterSince), [], { ciPendingSeenAt: shown }, minutesAfterPending(95));
  assert.match(later.attention?.blocker ?? "", /^CI pending for 45m/);
});

test("#12171: a restart carrying the time the cancelled checks were named stays quiet about them for 45 minutes", () => {
  const cancelled = (since = PENDING_SINCE) => waiting("ci_cancelled", { since, detail: "unit" });
  const first = stackBlockers(cancelled(), [], {}, minutesAfterPending(10));
  assert.match(first.attention?.blocker ?? "", /^CI cancelled for 10m — unit /);
  assert.equal(first.ciPendingReminder, true);
  const shown = { ciPendingSeenAt: new Date(minutesAfterPending(10)).toISOString() };
  const quiet = stackBlockers(cancelled(), [], shown, minutesAfterPending(11));
  assert.deepEqual([quiet.attention, quiet.ciPendingReminder], [null, false]);
  assert.equal(stackBlockers(cancelled(), [], shown, minutesAfterPending(54)).attention, null);
  assert.match(stackBlockers(cancelled(), [], shown, minutesAfterPending(55)).attention?.blocker ?? "", /^CI cancelled for 55m/);

  const runsAgain = waiting("ci_pending", { since: new Date(minutesAfterPending(12)).toISOString() });
  assert.equal(stackBlockers(runsAgain, [], shown, minutesAfterPending(56)).attention, null);
  assert.match(stackBlockers(runsAgain, [], shown, minutesAfterPending(57)).attention?.blocker ?? "", /^CI pending for 45m/);
  const cancelledAgain = cancelled(new Date(minutesAfterPending(20)).toISOString());
  assert.equal(stackBlockers(cancelledAgain, [], shown, minutesAfterPending(29)).attention, null);
  assert.match(stackBlockers(cancelledAgain, [], shown, minutesAfterPending(30)).attention?.blocker ?? "", /^CI cancelled for 10m/);
});

test("#8171: the shown time hides only the CI pending reminder", () => {
  const shown = new Date(minutesAfterPending(45)).toISOString();
  const red = stackBlockers(stack([layer({ ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "lint" } })]),
    [], { ciPendingSeenAt: shown }, minutesAfterPending(46));
  assert.equal(red.attention?.blocker, "CI failed — lint");
  assert.equal(red.ciPendingReminder, false);
  const vortexWait = waiting("vortex_not_green", { since: PENDING_SINCE });
  assert.notEqual(stackBlockers(vortexWait, [], { ciPendingSeenAt: shown }, minutesAfterPending(46)).attention, null);
});

test("#8171: ciPendingReminderSeen refuses unreadable times", () => {
  assert.equal(ciPendingReminderSeen(PENDING_SINCE, null, minutesAfterPending(46)), false);
  assert.equal(ciPendingReminderSeen(PENDING_SINCE, "not a time", minutesAfterPending(46)), false);
  assert.equal(ciPendingReminderSeen("not a time", PENDING_SINCE, minutesAfterPending(1)), false);
  assert.equal(ciPendingReminderSeen(PENDING_SINCE, PENDING_SINCE, minutesAfterPending(1)), true);
});

test("#8144 #8171: a cursor carrying both acknowledgements keeps each one to its own blocker", () => {
  const cursor = { ciFailureSeen: seenWorkspaceTests(), ciPendingSeenAt: new Date(minutesAfterPending(45)).toISOString() };
  const quietRed = stackBlockers(stack([redAt("Workspace tests")]), [], cursor, RERUN_SHOWN_AT + 3 * 60_000);
  assert.equal(quietRed.attention, null);
  const otherRed = stackBlockers(stack([redAt("Core CI")]), [], cursor, RERUN_SHOWN_AT + 60_000);
  assert.equal(otherRed.attention?.blocker, "CI failed — Core CI");
  assert.equal(otherRed.ciPendingReminder, false);
  assert.equal(stackBlockers(pendingWait(), [], cursor, minutesAfterPending(46)).attention, null);
  const again = stackBlockers(pendingWait(), [], cursor, minutesAfterPending(90));
  assert.match(again.attention?.blocker ?? "", /^CI pending for 90m/);
  assert.equal(again.ciPendingReminder, true);
  assert.equal(again.ciFailure, null);
});

test("every declared Auto land wait reason turns into attention when its escalation class says, and not before (#9847)", () => {
  const at = (reason: string, minutes: number, overrides: Partial<NonNullable<StackDto["autoLandWait"]>> = {}, layers = [layer()]) =>
    stackBlockers(waiting(reason, overrides, layers), [], {}, minutes * MINUTE).reason;
  const expected: Record<AutoLandWaitReasonOf<"now">, string> = {
    ci_failure: "ci_failed",
    ci_billing_blocked: "ci_billing_blocked",
    ci_needs_approval: "ci_needs_approval",
    members_remaining: "auto_land_members_remaining",
  };
  const reasons = Object.keys(AUTO_LAND_WAITS) as AutoLandWaitReason[];
  assert.ok(reasons.length >= 45);
  for (const reason of reasons) {
    const escalation = AUTO_LAND_WAITS[reason].escalation;
    switch (escalation) {
      case "now":
        assert.equal(at(reason, 1), expected[reason as AutoLandWaitReasonOf<"now">], reason);
        break;
      case "ci_pending":
        assert.deepEqual([at(reason, 44), at(reason, 46)], [null, "auto_land_ci_pending"], reason);
        break;
      case "ci_cancelled":
        assert.deepEqual([at(reason, 9), at(reason, 10)], [null, "auto_land_ci_pending"], reason);
        break;
      case "vortex": {
        const unreviewed = [layer({ reviewStatus: "none", vortexStatus: null })];
        assert.deepEqual([at(reason, 29, {}, unreviewed), at(reason, 31, {}, unreviewed)], [null, "auto_land_vortex_wait"], reason);
        break;
      }
      case "attempts":
        assert.deepEqual([at(reason, 120, { attempts: 2 }), at(reason, 1, { attempts: 3 })], [null, "auto_land_promote_failed"], reason);
        break;
      case "ci_unreadable":
        assert.deepEqual([at(reason, 9), at(reason, 11)], [null, "auto_land_ci_unreadable"], reason);
        break;
      case "aged":
        assert.deepEqual([at(reason, 44), at(reason, 46)], [null, "auto_land_waited"], reason);
        break;
      default: {
        const unhandled: never = escalation;
        assert.fail(`no expectation for ${String(unhandled)}`);
      }
    }
  }
  assert.deepEqual([at("some_new_token", 44), at("some_new_token", 46)], [null, "auto_land_waited"]);
});

test("checks that billing kept from starting ask a person at once, never for a patch, and stay quiet once shown", () => {
  const red = redAt("unit");
  const blocked = (layers = [red]) => waiting("ci_billing_blocked", {}, layers);
  const first = stackBlockers(blocked(), [], {}, MINUTE);
  assert.equal(first.reason, "ci_billing_blocked");
  assert.equal(first.attention?.blocker, AUTO_LAND_WAITS.ci_billing_blocked.words);
  const repair = first.repair!;
  assert.equal(repair.kind, "auto_land_waiting");
  assert.match(repair.steps, /do not patch or push for this.*Tell the human: the GitHub billing owner.*gh run rerun <run-id> --failed/);
  assert.deepEqual(first.ciFailure, { headSha: HEAD, check: "unit", failures: 1, billing: true });

  const seen = { ciFailureSeen: encodeCiFailureSeen({ ...first.ciFailure!, seenAt: new Date(MINUTE).toISOString() }) };
  assert.equal(ciFailureSeenAfterRead(blocked(), seen.ciFailureSeen, 2 * MINUTE), seen.ciFailureSeen);
  assert.equal(stackBlockers(blocked(), [], seen, 2 * MINUTE).attention, null);
  assert.equal(stackBlockers(blocked([layer()]), [], seen, 2 * MINUTE).attention, null);
  assert.equal(stackBlockers(blocked(), [], seen, 47 * MINUTE).reason, "ci_billing_blocked");

  const olderHead = waiting("ci_billing_blocked", { headSha: OLDER }, [red]);
  assert.equal(stackBlockers(olderHead, [], {}, MINUTE).reason, "ci_failed");
  assert.equal(stackBlockers({ ...blocked(), autoEnqueueWhenReady: false }, [], {}, MINUTE).reason, "ci_failed");
});

test("a shown CI failure does not hide that billing is the cause, nor a shown billing block a real failure", () => {
  const at = (reason: string, minute: number, ciFailureSeen: string | null = null, layers = [redAt("unit")], more: Partial<StackDto> = {}) => {
    const read = stackBlockers({ ...waiting(reason, {}, layers), ...more }, [], { ciFailureSeen }, minute * MINUTE);
    const token = read.ciFailure && encodeCiFailureSeen({ ...read.ciFailure, seenAt: new Date(minute * MINUTE).toISOString() });
    return { reason: read.reason, token };
  };
  const failed = at("ci_pending", 1);
  assert.equal(failed.reason, "ci_failed");
  assert.equal(decodeCiFailureSeen(failed.token)!.billing, undefined);
  assert.equal(at("ci_pending", 2, failed.token).reason, null);

  const billing = at("ci_billing_blocked", 2, failed.token);
  assert.equal(billing.reason, "ci_billing_blocked");
  assert.equal(at("ci_billing_blocked", 2, failed.token, [layer()]).reason, "ci_billing_blocked");
  assert.equal(decodeCiFailureSeen(billing.token)!.billing, true);
  assert.equal(at("ci_billing_blocked", 3, billing.token).reason, null);
  assert.equal(at("ci_pending", 3, billing.token, [layer()]).reason, null);

  const real = at("ci_failure", 4, billing.token);
  assert.equal(real.reason, "ci_failed");
  assert.equal(at("ci_failure", 5, real.token).reason, null);
  for (const more of [{ autoEnqueueWhenReady: false }, { autoLandWait: null }]) {
    const unexplained = at("ci_billing_blocked", 4, billing.token, [redAt("unit")], more);
    assert.equal(unexplained.reason, "ci_failed");
    assert.equal(at("ci_billing_blocked", 5, unexplained.token, [redAt("unit")], more).reason, null);
  }
});

const FACTS_NOW = Date.parse("2026-12-15T12:00:00Z");

function factsAgo(minutes: number): string {
  return new Date(FACTS_NOW - minutes * MINUTE).toISOString();
}

const approvedAtHead = { vortexStatus: "all_clear" as const, vortexReview: { ...done(HEAD), settled_at: factsAgo(40) } };

test("#9866: a merge-failed bounce at the head is named while Auto land is off and not once it is back on", () => {
  const atHead = disarmingBounce({ bounceDetail: { kind: "merge_failed", prNumber: 42, headSha: HEAD, message: "merge refused" } });
  const off = stackBlockers(stack([layer()], { autoEnqueueWhenReady: false }), [atHead]);
  assert.equal(off.reason, "bounce");
  assert.match(off.attention?.blocker ?? "", /^merge failed/);
  const rearmed = stackBlockers(stack([layer()], { autoEnqueueWhenReady: true }), [atHead]);
  assert.equal(rearmed.attention, null);
  const ciBounce = stackBlockers(stack([layer({ ciStatus: "failure", checks: { ...green, failure: 1, success: 1, failingName: "lint" } })],
    { autoEnqueueWhenReady: true }), [bounce()]);
  assert.equal(ciBounce.reason, "ci_failed");
});

test("#9866: an armed stack Auto land has not finished a decision on for over 15 minutes is attention", () => {
  const stamped = (minutes: number | null, overrides: Partial<StackDto> = {}) => stack([layer({ checks: green, ...approvedAtHead })], {
    autoEnqueueWhenReady: true, ...(minutes === null ? {} : { autoLandDecidedAt: factsAgo(minutes) }), ...overrides,
  });
  const late = stackBlockers(stamped(16), [], {}, FACTS_NOW);
  assert.equal(late.reason, "auto_land_not_deciding");
  assert.deepEqual(late.attention, { prNumber: 42, headSha: HEAD, blocker: "Auto land has not finished a decision on this stack for 16m", bounceKind: null });
  assert.equal(late.repair?.kind, "auto_land_waiting");
  assert.equal(late.repair?.kind === "auto_land_waiting" ? late.repair.reason : null, "auto_land_not_deciding");
  assert.match(late.repair?.steps ?? "", /do not patch or push for this/);
  assert.equal(stackBlockers(stamped(14), [], {}, FACTS_NOW).attention, null);
  assert.equal(stackBlockers(stamped(null), [], {}, FACTS_NOW).attention, null);
  assert.equal(stackBlockers(stamped(null, { autoLandDecidedAt: null }), [], {}, FACTS_NOW).attention, null);
  assert.equal(stackBlockers(stamped(16, { autoEnqueueWhenReady: false }), [], {}, FACTS_NOW).attention, null);
  const live = { ...bounce(), id: "live", state: "queued" as const, bounceDetail: null, finishedAt: null,
    enqueuedAt: factsAgo(1), attempts: 0, verifyHeadSha: null };
  assert.equal(stackBlockers(stamped(60), [live], {}, FACTS_NOW).attention, null);
  assert.equal(stackBlockers(stamped(16, { layers: [layer(redCi)] }), [], {}, FACTS_NOW).reason, "ci_failed");
});

test("#9866: findings Cyclone is due to take hold the other blockers on the PR for 10 minutes, and stay Cyclone's for 30", () => {
  const fresh = (minutes: number, overrides: Partial<StackDto> = {}) => stack([changesRequested({
    ...redCi, cycloneFindingsTakenAtHead: false, vortexReview: { ...done(HEAD), settled_at: factsAgo(minutes) },
  })], overrides);
  const held = stackBlockers(fresh(9), [], {}, FACTS_NOW);
  assert.equal(held.attention, null);
  assert.equal(held.held, null);
  assert.deepEqual(held.busy.map((entry) => entry.agent), ["cyclone"]);
  assert.equal(held.cycloneDue, true);
  const named = stackBlockers(fresh(10), [], {}, FACTS_NOW);
  assert.equal(named.reason, "ci_failed");
  assert.deepEqual(named.busy, []);
  assert.equal(named.cycloneDue, true);
  assert.equal(stackBlockers(fresh(9, { cyclonePatchOff: "repo_auto_patch_off" }), [], {}, FACTS_NOW).reason, "ci_failed");
  const findingsOnly = (minutes: number) => stackBlockers(stack([changesRequested({ checks: green, cycloneFindingsTakenAtHead: false,
    vortexReview: { ...done(HEAD), settled_at: factsAgo(minutes) } })]), [], {}, FACTS_NOW);
  assert.equal(findingsOnly(29).attention, null);
  assert.equal(findingsOnly(30).reason, "vortex_findings_need_person");
  const draft = stackBlockers(stack([changesRequested({ draft: true, cycloneFindingsTakenAtHead: false,
    vortexReview: { ...done(HEAD), settled_at: factsAgo(5) } })]), [], {}, FACTS_NOW);
  assert.equal(draft.attention, null);
  assert.deepEqual([draft.held?.actAfter, draft.held?.waitingOn], ["agents_idle", ["cyclone"]]);
});

test("workflows that wait for an approval are named at once, with who has to press what", () => {
  const green = layer({ ciStatus: "success" });
  const armed = waiting("ci_needs_approval", { detail: "CI, Lint" }, [green]);
  const { attention, repair } = stackBlockers(armed, [], {}, MINUTE);
  assert.equal(attention?.blocker, AUTO_LAND_WAITS.ci_needs_approval.words);
  assert.equal(repair?.kind, "auto_land_waiting");
  assert.match(repair?.steps ?? "", /\(CI, Lint\).*write access.*"Approve workflows to run".*do not patch or push.*never approve the workflows yourself/);

  const message = "GitHub waits for an approval before it runs 1 workflow on #42. No commit helps.";
  const sent = bounce({
    state: "bounced", bounceReason: "ci_failure", verifyHeadSha: HEAD, finishedAt: new Date(0).toISOString(),
    bounceDetail: { kind: "ci_failure", message, headSha: HEAD, prNumber: green.prNumber },
  });
  const sentBack = stackBlockers({ ...armed, autoLandWait: null, autoEnqueueWhenReady: false }, [sent], {}, MINUTE);
  assert.equal(sentBack.reason, "ci_needs_approval");
  assert.equal(sentBack.attention?.blocker, message);
  assert.match(sentBack.repair?.steps ?? "", /with Auto land off, it has to be queued again/);
});
