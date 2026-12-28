import {
  AUTO_LAND_WAITS,
  AUTO_RESOLVE_ENQUEUE_GRACE_MS,
  autoLandWaitRow,
  type AutoLandWaitReasonOf,
  autoLandWaitWords,
  CYCLONE_CI_FIX_HELD_REASON,
  CYCLONE_FIX_HELD_REASON,
  deriveStackAgentsBusy,
  mergeQueueBounceLabel,
  restackRetryPending,
  saysWorkflowApproval,
  STACK_AGENT_PATCHING_STALE_MS,
  STACK_AGENT_QUEUED_STALE_MS,
  stalledCycloneRun,
  type AutoLandOffReason,
  type MergeQueueEntryDto,
  type StackAgentRun,
  type StackAgentsBusy,
  type StackDto,
  type StackAgentBusy,
  type StackBlocker,
  type StackHeldBlocker,
  type StackLandGatePending,
  type StackLayerAgents,
  type StackLayerDto,
  type StackQueueWait,
  type StackRepairHint,
} from "./stack-dto.js";
import {
  LIVE_QUEUE_STATES,
  MERGE_QUEUE_CEILING_MS,
  MERGE_QUEUE_CI_OBSERVATION_FRESH_MS,
  MERGE_QUEUE_JOB_NOT_TAKEN_MS,
  MERGE_QUEUE_STALL_ATTENTION_MS,
  MERGE_QUEUE_STALLED_PREFIX,
  mergeQueueWait,
  queueStalledSeen,
  queueStalledSteps, staysInQueue,
  waitedMs,
  type MergeQueueWait,
} from "./stack-queue-wait.js";
import { noRunnerTakesTheJob, runnerWaitOf } from "./merge-queue-ci-wait.js";
import { repoNotConnectedMessage } from "./repo-not-connected.js";
import type { StackWatchCursor } from "./stack-watch.js";
import { workflowApprovalSteps } from "./workflow-approval.js";

export type {
  StackAgentBusy,
  StackBlocker,
  StackBusyAgent,
  StackHeldBlocker,
  StackLandGatePending,
  StackLayerAgents,
  StackQueueWait,
  StackRepairHint,
} from "./stack-dto.js";

export type StackBlockerReason =
  | "restack_conflict"
  | "restack_failed"
  | "draft_pr"
  | "merge_conflict"
  | "ci_failed"
  | "ci_billing_blocked"
  | "ci_needs_approval"
  | "vortex_failed"
  | "vortex_out_of_quota"
  | "vortex_skipped"
  | "vortex_findings_need_person"
  | "seam_failed"
  | "seam_findings"
  | "seam_not_running"
  | "seam_review_stuck"
  | "seam_rereview_not_running"
  | "seam_verdict_stale"
  | "unit_abandoned"
  | "land_gate"
  | "bounce"
  | "auto_land_off"
  | "auto_land_switched_off"
  | "auto_land_ci_pending"
  | "auto_land_members_remaining"
  | "auto_land_vortex_wait"
  | "auto_land_promote_failed"
  | "auto_land_ci_unreadable"
  | "auto_land_waited"
  | "auto_land_not_deciding"
  | "queue_stalled"
  | "cyclone_stalled"
  | "land_pr_missing"
  | "land_pr_closed";

type ClassifiedStackBlocker = StackBlocker & { reason: StackBlockerReason };

type NamedBlocker = { blocker: string; reason: StackBlockerReason };

const LAND_PR_CLOSED_REASON = /\bland_pr_closed\b/;

export function landGateToken(reason: string | null | undefined): string {
  return reason?.trim().replace(/^landing blocked:\s*/i, "").match(/^[a-z_]+/i)?.[0]?.toLowerCase() ?? "";
}

export function landGateIsPending(reason: string | null | undefined): boolean {
  const token = landGateToken(reason);
  return token === "ci_cancelled" || /_(?:pending|running)$/.test(token);
}

export function layerAgentsBusy(layer: StackLayerDto): StackAgentsBusy {
  return layer.agentsBusy ?? deriveStackAgentsBusy(layer);
}

export function layerAgents(layer: StackLayerDto): StackLayerAgents {
  const busy = layerAgentsBusy(layer);
  const review = layer.vortexReview;
  return {
    prNumber: layer.prNumber,
    headSha: layer.headSha ?? null,
    vortexStatus: layer.vortexStatus ?? null,
    cycloneStatus: layer.cycloneStatus ?? null,
    vortexReview: review ? { status: review.status, headSha: review.head_sha, pass: review.pass } : null,
    busy: { vortex: busy.vortex, cyclone: busy.cyclone },
  };
}

function isMgParkBase(branch: string | null | undefined): boolean {
  return (branch ?? "").trim().toLowerCase().startsWith("mg-park-");
}

/** GitHub DIRTY vs an mg-park-* freeze is not a merge conflict, verified or not. */
function boundDirty(layer: StackLayerDto): boolean {
  if (isMgParkBase(layer.parentBranch)) return false;
  if (layer.mergeable == null) return false;
  return (!layer.headSha || layer.mergeableHeadSha === layer.headSha) &&
    (layer.mergeable === false || layer.mergeableState?.toLowerCase() === "dirty");
}

function mergeabilityPending(layer: StackLayerDto): boolean {
  if (isMgParkBase(layer.parentBranch)) return false;
  return layer.mergeable == null && !!layer.headSha && layer.mergeableHeadSha === layer.headSha &&
    layer.mergeableState?.toLowerCase() === "pending";
}

export function sameHead(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  return !!left && !!right && (left.length === right.length
    ? left === right
    : left.startsWith(right) || right.startsWith(left));
}

export function currentLayer(stack: StackDto): StackLayerDto | undefined {
  const open = stack.layers.filter((layer) =>
    layer.prNumber > 0 && layer.state !== "merged" && layer.state !== "closed",
  );
  const promote = open.filter((layer) =>
    layer.prNumber !== stack.unit?.landPrNumber &&
    !stack.unit?.members?.some((member) => member.prNumber === layer.prNumber && member.promotedHeadSha),
  ).sort((a, b) => a.position - b.position);
  const land = stack.unit?.landPr;
  return promote[0] ?? open.find((layer) => layer.prNumber === stack.unit?.landPrNumber) ??
    (land && land.prNumber > 0 && land.state !== "merged" && land.state !== "closed" ? land : undefined);
}

const RESTACK_FAILED = "Restack failed";

const SEAM_REVIEW_NOT_RUNNING = "Seam review pending, no review running";

const VORTEX_REVIEW_OUT_OF_QUOTA = "Review skipped, out of review quota";

const SEAM_REVIEW_STUCK = "Seam review stuck in reviewing, no review running";

const SEAM_REREVIEW_NOT_RUNNING = "Seam re-review pending, no review running";

const SEAM_VERDICT_STALE = "Seam verdict is for an older head, no review running";

const STUCK_SEAM_REASONS: readonly StackBlockerReason[] = ["seam_review_stuck", "seam_rereview_not_running", "seam_verdict_stale"];

function coreReviewDoneAtHead(layer: StackLayerDto): boolean {
  const review = layer.vortexReview;
  return review?.status === "done" && sameHead(review.head_sha, layer.headSha);
}

export const VORTEX_FINDINGS_NEED_PERSON = "Vortex findings need a person";

function vortexFindingsRestAtHead(layer: StackLayerDto): boolean {
  const review = layer.vortexReview;
  if (review && !(review.status === "done" && sameHead(review.head_sha, layer.headSha))) return false;
  return layer.vortexStatus === "findings" || layer.vortexStatus === "throttled";
}

function vortexThrottledAtHead(layer: StackLayerDto): boolean {
  return vortexFindingsRestAtHead(layer) && layer.vortexStatus === "throttled";
}

function vortexChangesRequestedAtHead(layer: StackLayerDto): boolean {
  return vortexFindingsRestAtHead(layer) && layer.reviewStatus === "changes_requested";
}

const CYCLONE_NOT_RUN_ATTENTION_MS = 30 * 60_000;

const CYCLONE_NOT_RUN_REASON = "not_run";

function cycloneNotRunAtHead(layer: StackLayerDto, nowMs: number): boolean {
  const review = layer.vortexReview;
  if (layer.cycloneFindingsTakenAtHead !== false || layer.vortexStatus !== "findings") return false;
  if (review?.status !== "done" || !sameHead(review.head_sha, layer.headSha)) return false;
  const settledMs = Date.parse(review.settled_at ?? "");
  return Number.isFinite(settledMs) && nowMs - settledMs >= CYCLONE_NOT_RUN_ATTENTION_MS;
}

function cyclonePatchOffReason(stack: StackDto): string | null {
  return stack.cyclonePatchOff ?? (stack.autoPatchOverride === false ? "auto_patch_off" : null);
}

function cycloneHandoffAtHead(stack: StackDto, layer: StackLayerDto, nowMs: number): string | null {
  if (sameHead(layer.cycloneHandoff?.headSha, layer.headSha)) return layer.cycloneHandoff!.reason;
  if (layer.cycloneStatus === "failed") return "failed";
  const off = cyclonePatchOffReason(stack);
  if (off) return off;
  return cycloneNotRunAtHead(layer, nowMs) ? CYCLONE_NOT_RUN_REASON : null;
}

function cyclonePatchingAtHead(layer: StackLayerDto): boolean {
  return layer.cycloneStatus === "patching" || (layer.agentRuns ?? []).some((run) =>
    !run.finishedAt && run.agent === "cyclone" && run.status === "patching" && (!run.sha || sameHead(run.sha, layer.headSha)));
}

function cycloneDueAtHead(stack: StackDto, layer: StackLayerDto): boolean {
  const review = layer.vortexReview;
  if (layer.vortexStatus !== "findings" || review?.status !== "done" || !sameHead(review.head_sha, layer.headSha)) return false;
  if (sameHead(layer.cycloneHandoff?.headSha, layer.headSha) || layer.cycloneStatus === "failed") return false;
  return !cyclonePatchOffReason(stack) && !cyclonePatchingAtHead(layer);
}

const CYCLONE_EXPECTED_HOLD_MS = 10 * 60_000;

function cycloneExpectedAtHead(stack: StackDto, layer: StackLayerDto, nowMs: number): boolean {
  if (!cycloneDueAtHead(stack, layer)) return false;
  const settledMs = Date.parse(layer.vortexReview?.settled_at ?? "");
  return Number.isFinite(settledMs) && nowMs - settledMs < CYCLONE_EXPECTED_HOLD_MS;
}


const CYCLONE_HANDOFF_WORDS: Readonly<Record<string, string>> = {
  failed: "Cyclone's patch failed, so it pushed nothing",
  fix_held: "Cyclone wrote a fix and held it on purpose, so it pushed nothing",
  push_blocked_by_rules: "GitHub refused Cyclone's push by this repository's rules; add the Mergestorm Cyclone app to their bypass list",
  auto_patch_off: "auto-patch is off for this stack",
  stack_auto_patch_off: "auto-patch is off for this stack",
  repo_auto_patch_off: "auto-patch is off for this repository and this stack does not turn it on",
  repo_setting_unavailable: "the repository's auto-patch setting could not be read, so Cyclone will not patch until it can",
  account_auto_patch_off: "auto-patch is off for the account and this stack does not turn it on",
  cyclone_not_connected: "Cyclone is not connected to this repo",
  infra_failure: "Cyclone could not start the patch: GitHub sign-in, comment load or checkout kept failing",
  no_changes: "Cyclone found nothing to change for these findings",
  credits_exhausted: "the account is out of standard credits this month",
  no_billing: "the account has no billing set up",
  unsupported_language: "the findings are in a language Cyclone does not patch",
  policy_owner_changed: "the stack's owner changed while the patch was queued",
  patch_job_lost: "Cyclone's patch job was lost before it finished",
  run_deadline: "Cyclone's patch ran past its time limit and stopped without pushing",
  pr_state_unavailable: "Cyclone could not read the PR's state, so it pushed nothing",
  left_for_human: "Cyclone did not patch these findings and pushed nothing",
  hold: "the review told Cyclone to hold, so it did not patch these findings",
  vortex_patch_cap: "Cyclone already patched this PR as many times as it may",
  [CYCLONE_NOT_RUN_REASON]: `Cyclone has not run on this head in the ${CYCLONE_NOT_RUN_ATTENTION_MS / 60_000} minutes since Vortex posted these findings, and nothing is patching it`,
  conflict_needs_person: "Cyclone could not resolve the conflict and left it for a person",
  conflict_unresolved: "Cyclone's conflict resolution failed",
  auto_resolve_daily_cap: "Cyclone already resolved conflicts on this PR twice today, its daily cap",
  stack_auto_resolve_off: "auto-resolve conflicts is off for this stack",
  account_auto_resolve_off: "auto-resolve conflicts is off for the account and this stack does not turn it on",
  ci_fix_did_not_hold: "CI still fails on Cyclone's own CI fix",
  auto_fix_ci_daily_cap: "Cyclone already fixed CI on this PR twice today, its daily cap",
  ci_billing_block: "GitHub Actions is blocked by billing, so no code change turns CI green",
  ci_missing_secrets: "the failing job needs secrets its run does not have",
  ci_red_on_base: "the same check also fails on the base branch",
  ci_actor_gated: "the failing job is skipped on a commit pushed by Cyclone, so a fix from Cyclone would not turn it green",
  ci_rerun_exhausted: "Cyclone already had Surge re-run this check once at this head",
  ci_rerun_unavailable: "the failure looked flaky and Surge could not re-run it",
  ci_unverified: "Cyclone could not verify its fix, so it pushed nothing",
  ci_unreadable: "Cyclone could not read the failing checks",
  ci_needs_actions_read: "Cyclone's GitHub App cannot read the Actions logs on this repo",
  ci_fix_held: "Cyclone wrote a CI fix and held it on purpose, so it pushed nothing",
  ci_unresolved: "Cyclone's CI fix failed",
  stack_auto_fix_ci_off: "auto-fix CI is off for this stack",
  account_auto_fix_ci_off: "auto-fix CI is off for the account and this stack does not turn it on",
};

function cycloneHandoffWords(reason: string, detail?: string | null): string {
  const words = CYCLONE_HANDOFF_WORDS[reason] ?? reason.replaceAll("_", " ");
  const held = reason === CYCLONE_FIX_HELD_REASON || reason === CYCLONE_CI_FIX_HELD_REASON || reason === "push_blocked_by_rules";
  return held && detail?.trim() ? `${words}: ${detail.trim()}` : words;
}

export function cycloneStatusWords(layer: Pick<StackLayerDto, "cycloneStatus" | "cycloneHandoff" | "headSha">): string | null {
  if (!layer.cycloneStatus) return null;
  if (layer.cycloneStatus !== "held") return layer.cycloneStatus;
  const detail = cycloneHandoffDetailAtHead(layer)?.trim();
  return detail ? `held its fix, not pushed (${detail})` : "held its fix, not pushed";
}

function cycloneHandoffDetailAtHead(layer: Pick<StackLayerDto, "cycloneHandoff" | "headSha">): string | null {
  return sameHead(layer.cycloneHandoff?.headSha, layer.headSha) ? layer.cycloneHandoff!.detail ?? null : null;
}

function isLandPrLayer(stack: StackDto, layer: StackLayerDto): boolean {
  return layer.prNumber === stack.unit?.landPrNumber || (!!stack.unit?.branch && layer.branch === stack.unit.branch);
}

export function autoResolveActive(stack: StackDto, layer: StackLayerDto): boolean {
  return !stack.cycloneConflictOff && !isLandPrLayer(stack, layer) &&
    !sameHead(layer.cycloneConflictHandoff?.headSha, layer.headSha);
}

const CONFLICT_RETRY_GATES: ReadonlySet<string> = new Set(["credits_exhausted", "auto_resolve_daily_cap"]);

function conflictHandoffNote(stack: StackDto, layer: StackLayerDto): string | null {
  if (isLandPrLayer(stack, layer)) return null;
  const handoff = layer.cycloneConflictHandoff;
  if (handoff && sameHead(handoff.headSha, layer.headSha)) {
    const head = layer.headSha ?? handoff.headSha;
    const why = cycloneHandoffWords(handoff.reason);
    if (CONFLICT_RETRY_GATES.has(handoff.reason) && !stack.cycloneConflictOff) {
      return `Cyclone did not start on this conflict at ${head} (${why}). It tries this head again later, waiting longer after each try that is stopped the same way.`;
    }
    return `Cyclone tried to resolve this conflict at ${head} and left it for a person (${why}), so it will not try this head again.`;
  }
  if (stack.cycloneConflictOff) {
    return `Cyclone will not resolve this conflict by itself: ${cycloneHandoffWords(stack.cycloneConflictOff)}.`;
  }
  return null;
}

export function autoFixCiActive(stack: StackDto, layer: StackLayerDto): boolean {
  return !stack.cycloneCiOff && !isLandPrLayer(stack, layer) &&
    !sameHead(layer.cycloneCiHandoff?.headSha, layer.headSha);
}

export const CI_DID_NOT_FINISH_BLOCKER = "CI did not finish — left for a person";

function pendingCiLeftForPerson(stack: StackDto, layer: StackLayerDto): boolean {
  return layer.ciStatus === "pending" && layer.checks?.cancelledOnly === true &&
    sameHead(layer.checks.namedRunsCompleteHeadSha, layer.headSha) && !isLandPrLayer(stack, layer) &&
    sameHead(layer.cycloneCiHandoff?.headSha, layer.headSha);
}

function ciHandoffNote(stack: StackDto, layer: StackLayerDto): string | null {
  if (isLandPrLayer(stack, layer)) return null;
  const handoff = layer.cycloneCiHandoff;
  if (handoff && sameHead(handoff.headSha, layer.headSha)) {
    return `Cyclone tried to fix this failing CI at ${layer.headSha ?? handoff.headSha} and left it for a person (${cycloneHandoffWords(handoff.reason, handoff.detail)}), so it will not try this head again.`;
  }
  if (stack.cycloneCiOff) {
    return `Cyclone will not fix this failing CI by itself: ${cycloneHandoffWords(stack.cycloneCiOff)}.`;
  }
  return null;
}

const CYCLONE_GOVERNANCE_HOLD_REASON = "hold";

function vortexImportantFindingsAtHead(layer: StackLayerDto): boolean {
  return vortexFindingsRestAtHead(layer) && layer.reviewStatus === "reviewed";
}

function seamApprovedAtHead(stack: StackDto, layer: StackLayerDto): boolean {
  const member = (stack.unit?.members ?? []).find((entry) => entry.prNumber === layer.prNumber);
  return member?.seamState?.trim().toLowerCase() === "approved" && sameHead(member.seamReviewedSha, layer.headSha);
}

function vortexFindingsLeftForPerson(stack: StackDto, layer: StackLayerDto, nowMs: number): boolean {
  if (layerAgentsBusy(layer).cyclone) return false;
  if (seamApprovedAtHead(stack, layer)) return false;
  const handoff = cycloneHandoffAtHead(stack, layer, nowMs);
  if (handoff === null) return false;
  return vortexChangesRequestedAtHead(layer) ||
    (vortexImportantFindingsAtHead(layer) && handoff !== CYCLONE_GOVERNANCE_HOLD_REASON);
}

function quotaSkippedReview(layer: StackLayerDto): boolean {
  const review = layer.vortexReview;
  return review?.status === "skipped" && review.skip_reason === "quota_exceeded" &&
    sameHead(review.head_sha, layer.headSha);
}

const VORTEX_AUTO_REVIEW_OFF = "Vortex auto-review is off, so this head was not reviewed";

const VORTEX_BILLING_SKIPPED = "Vortex skipped this head: it could not confirm billing";

const VORTEX_REVIEW_INCOMPLETE = "Vortex reviewed only part of this PR";

const VORTEX_IGNORED_AUTHOR = "Vortex skipped this head: the PR author is on the ignored authors list";

const VORTEX_REPO_DISABLED = "Vortex skipped this head: reviews are turned off for this repository";

const VORTEX_RETRY_SCHEDULED = "Vortex hit a temporary error on this head and will retry by itself";

const VORTEX_REVIEW_FAILED = "Review failed";

const VORTEX_SKIP_BLOCKERS: Readonly<Record<string, string>> = {
  auto_review_off: VORTEX_AUTO_REVIEW_OFF,
  billing_blocked: VORTEX_BILLING_SKIPPED,
  billing_unavailable: VORTEX_BILLING_SKIPPED,
  ignored_author: VORTEX_IGNORED_AUTHOR,
  repo_disabled: VORTEX_REPO_DISABLED,
};

const VORTEX_OFF_SKIP_REASONS: ReadonlySet<string> = new Set(["auto_review_off", "ignored_author", "repo_disabled"]);

function aloneInItsStack(stack: StackDto): boolean {
  return !stack.unit && stack.layers.filter((layer) => !isTerminalLayer(layer)).length === 1;
}

function nothingWaitsForReview(stack: StackDto, layer: StackLayerDto, skipReason: string): boolean {
  if (!VORTEX_OFF_SKIP_REASONS.has(skipReason) || !aloneInItsStack(stack)) return false;
  if (stack.autoEnqueueWhenReady === false) return true;
  return stack.autoEnqueueWhenReady === true && stack.autoLandIgnoredBots === true && skipReason === "ignored_author" &&
    autoLandWaitOn(stack, layer)?.reason !== "vortex_not_green";
}

function vortexRetryScheduled(layer: StackLayerDto): boolean {
  const review = layer.vortexReview;
  const reason = review?.skip_reason?.trim();
  return (reason === "retry_scheduled" || reason === "post_delayed") && sameHead(review?.head_sha, layer.headSha);
}

function vortexApprovedAtHeadMs(layer: StackLayerDto): number | null {
  const review = layer.vortexReview;
  if (layer.vortexStatus !== "all_clear" || review?.status !== "done" || !sameHead(review.head_sha, layer.headSha)) {
    return null;
  }
  const settledMs = Date.parse(review.settled_at ?? "");
  return Number.isFinite(settledMs) ? settledMs : null;
}

function vortexIdleSkipBlocker(layer: StackLayerDto): { blocker: string; skipReason: string } | null {
  if (layerAgentsBusy(layer).vortex) return null;
  const review = layer.vortexReview;
  if (review?.status === "skipped" && sameHead(review.head_sha, layer.headSha)) {
    const reason = review.skip_reason?.trim() ?? "";
    const blocker = VORTEX_SKIP_BLOCKERS[reason];
    if (blocker) return { blocker, skipReason: reason };
  }
  if (layer.vortexStatus === "incomplete" && sameHead(review?.head_sha, layer.headSha)) {
    return { blocker: VORTEX_REVIEW_INCOMPLETE, skipReason: "incomplete" };
  }
  return null;
}

function startReviewCommand(stack: StackDto, layer: StackLayerDto): string {
  return `mergestorm pr ${stack.owner}/${stack.repo}#${layer.prNumber} --start${layer.headSha ? ` --head ${layer.headSha}` : ""}`;
}

function ignoredBotsLandingSteps(stack: StackDto): string {
  const slug = `${stack.owner}/${stack.repo}`;
  if (stack.autoLandIgnoredBots === true) {
    return ` "Auto land ignored bots without a review" is on for ${slug}, but Auto land still asks for a review of this PR: it may be stacked with others, its author may not be a bot account, or an earlier review may hold it back.`;
  }
  if (stack.autoLandIgnoredBots === false && aloneInItsStack(stack)) {
    return ` The human can also let PRs by the bots on that list land without a review: "Auto land ignored bots without a review" in the dashboard under Settings → Merging, or mergestorm settings --repo ${slug} --auto-land-bots on (without --repo for the whole account). That is their decision, so tell them and do not turn it on yourself.`;
  }
  return "";
}

function vortexNotConnectedSteps(stack: StackDto, layer: StackLayerDto): string | null {
  if (stack.vortexReviewOff !== "vortex_not_connected") return null;
  const queueable = stack.queueTakesUnreviewed === true && aloneInItsStack(stack)
    ? ` The human can also have it land without a review: mg queue add ${stack.id}. That is their decision, so tell them and do not queue it yourself.`
    : "";
  return `Vortex does not watch ${stack.owner}/${stack.repo}, so the review of ${layer.branch} at ${layer.headSha ?? "its head"} that Auto land waits for cannot come. Do not patch or push for this, and do not re-run the review. Tell the human: ${repoNotConnectedMessage(stack.owner, stack.repo)} After that, start the review with ${startReviewCommand(stack, layer)}.${queueable}`;
}

function vortexSkippedSteps(stack: StackDto, layer: StackLayerDto, skipReason: string): string {
  const notConnected = vortexNotConnectedSteps(stack, layer);
  if (notConnected) return notConnected;
  const head = layer.headSha ?? "its live head";
  const startOne = `start a review with ${startReviewCommand(stack, layer)} or the MCP tool review_start_pr`;
  if (skipReason === "auto_review_off") {
    const slug = `${stack.owner}/${stack.repo}`;
    const where =
      stack.vortexReviewOff === "stack_auto_review_off"
        ? "for this stack"
        : stack.vortexReviewOff === "repo_auto_review_off"
          ? `for the repository ${slug}`
          : stack.vortexReviewOff === "account_auto_review_off"
            ? "for the account"
            : `for ${slug} or for this stack`;
    const lead = `Vortex auto-review is off ${where}, so it skipped #${layer.prNumber} at ${head} and Auto land waits for a review that will not come. Do not patch or push for this.`;
    if (stack.vortexReviewOff === "repo_auto_review_off") {
      return `${lead} Tell the human: turning auto-review on for this stack only (mg stack set ${stack.id} --auto-review on) queues a review of this head by itself. Turning it on for the repository (mg settings --repo ${slug} --auto-review on) applies from the next push and queues nothing, so this head still needs a review started by hand. To review only this head and leave auto-review off, ${startOne}.`;
    }
    const sinceTurnedOn = stack.vortexReviewOff
      ? ""
      : ` If auto-review has been turned back on since this head was pushed, the skip is from before that and nothing re-queues it: ${startOne}.`;
    return `${lead} Tell the human: turning auto-review on (mg stack set ${stack.id} --auto-review on, or the account setting in the dashboard) queues a review of this head by itself. To review only this head and leave auto-review off, ${startOne}.${sinceTurnedOn}`;
  }
  if (skipReason === "ignored_author") {
    return `Vortex skipped #${layer.prNumber} at ${head} because the PR's author is on the account's ignored authors list, so Auto land waits for a review that will not come. Do not patch or push for this. To review this head once, ${startOne}. To have this author's PRs reviewed by themselves, tell the human to remove the author from the ignored authors list in the Mergestorm dashboard settings.${ignoredBotsLandingSteps(stack)}`;
  }
  if (skipReason === "repo_disabled") {
    return `Vortex skipped #${layer.prNumber} at ${head} because reviews are turned off for ${stack.owner}/${stack.repo}, so Auto land waits for a review that will not come. Do not patch or push for this, and starting a review will not run one while the repository is off. Tell the human to turn the repository on in the Mergestorm dashboard; after that a push or ${startReviewCommand(stack, layer)} runs the review.`;
  }
  if (skipReason === "incomplete") {
    const coverage = layer.agentRuns?.find((run) => run.agent === "vortex" && run.status === "incomplete")?.coverage;
    if ((coverage?.unreadable ?? 0) > 0) {
      const unread = coverage?.unread ?? [];
      const named = unread.length > 0 ? `: ${unread.map((path) => `\`${path}\``).join(", ")}` : "";
      const partial = (coverage?.unreadable ?? 0) > unread.length
        ? ` This status names ${unread.length} of them; post the comment for the files you know and Vortex's refusal reply names the rest.`
        : "";
      return `Vortex cannot read ${coverage?.unreadable} file(s) in #${layer.prNumber} at ${head}${named}. They are too large for a review pass, so starting another review reads the same files and changes nothing, and Auto land waits for full coverage. Do not patch or push for this. Read those files yourself at this head, then post on #${layer.prNumber} a comment whose first line is mergestorm-loop: dismiss, followed by one line per unread file that starts with its path, then what you checked (gh pr comment ${layer.prNumber} --repo ${stack.owner}/${stack.repo} --body-file <file>). Vortex records the files as read by you at this head and Auto land goes on; it refuses a comment that leaves a file out and names the missing ones.${partial} If you cannot judge the files, tell the human.`;
    }
    return `Vortex reviewed only some of the files in #${layer.prNumber} at ${head} and left the rest unreviewed, so Auto land waits for full coverage. Do not patch or push for this. To review the remaining files, ${startOne} (the Continue button on the stack is unrelated), or tell the human to do it; turning on automatic overflow reviews in the dashboard settings covers this for later heads.`;
  }
  return `Vortex skipped #${layer.prNumber} at ${head} because it could not confirm billing for this account, so Auto land waits for a review that will not come. Do not patch or push for this. Re-run the review: ${startOne}. If it is skipped again, tell the human to check the plan and billing in the Mergestorm dashboard.`;
}

function seamGateBlocker(stack: StackDto, layer: StackLayerDto): NamedBlocker | null {
  const members = stack.unit?.members ?? [];
  if (layer.prNumber === stack.unit?.landPrNumber) return null;
  if (!members.some((member) => member.promotedHeadSha?.trim())) return null;
  const member = members.find((entry) => entry.prNumber === layer.prNumber);
  if (!member || member.promotedHeadSha?.trim()) return null;
  const seamState = member.seamState?.trim().toLowerCase();
  const stale: NamedBlocker = { blocker: SEAM_VERDICT_STALE, reason: "seam_verdict_stale" };
  if (seamState === "failed") return { blocker: "Seam review failed", reason: "seam_failed" };
  if (seamState === "findings" && sameHead(member.seamReviewedSha, layer.headSha)) {
    return { blocker: "Seam findings", reason: "seam_findings" };
  }
  if (layerAgentsBusy(layer).vortex) return null;
  if (seamState === "pending") return { blocker: SEAM_REVIEW_NOT_RUNNING, reason: "seam_not_running" };
  if (seamState === "reviewing") return { blocker: SEAM_REVIEW_STUCK, reason: "seam_review_stuck" };
  if (seamState === "pending_rereview") return { blocker: SEAM_REREVIEW_NOT_RUNNING, reason: "seam_rereview_not_running" };
  if (!layer.headSha?.trim() || sameHead(member.seamReviewedSha, layer.headSha)) return null;
  if (seamState === "findings") return stale;
  if (seamState === "approved" && !coreReviewDoneAtHead(layer)) return stale;
  return null;
}

function headChecksAllGreen(layer: StackLayerDto): boolean {
  const checks = layer.checks;
  return layer.ciStatus === "success" && !!checks && checks.total > 0 &&
    checks.failure === 0 && checks.pending === 0 && checks.success > 0;
}

function headChecksRerunning(layer: StackLayerDto): boolean {
  const checks = layer.checks;
  return layer.ciStatus === "pending" && !!checks && checks.failure === 0 && checks.pending > 0 && checks.cancelledOnly !== true;
}

function queueJudgesHead(layer: StackLayerDto, queue: readonly MergeQueueEntryDto[]): boolean {
  return sameHead(layer.queueHead?.headSha, layer.headSha) &&
    queue.some((entry) => LIVE_QUEUE_STATES.includes(entry.state));
}

type LayerAttention =
  | { blocker: null; reason: null; bounceKind: null; bounce?: undefined }
  | { blocker: string; reason: StackBlockerReason; bounceKind: string | null; bounce?: MergeQueueEntryDto };

export type CiFailureSeen = {
  headSha: string;
  seenAt: string;
  check: string | null;
  failures: number;
  billing?: true;
};

export const CI_FAILURE_SEEN_REMINDER_MS = 45 * 60_000;

export function encodeCiFailureSeen(seen: CiFailureSeen): string {
  const { headSha, seenAt, check, failures, billing } = seen;
  return Buffer.from(JSON.stringify({ headSha, seenAt, check, failures, ...(billing ? { billing } : {}) }), "utf8").toString("base64url");
}

export function decodeCiFailureSeen(token: string | null | undefined): CiFailureSeen | null {
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const seen = raw as Partial<CiFailureSeen> | null;
  if (!seen || typeof seen.headSha !== "string" || !seen.headSha.trim() || typeof seen.seenAt !== "string" ||
    !Number.isFinite(Date.parse(seen.seenAt)) || (seen.check !== null && typeof seen.check !== "string") ||
    typeof seen.failures !== "number" || !Number.isInteger(seen.failures) || seen.failures < 0) return null;
  return { headSha: seen.headSha, seenAt: seen.seenAt, check: seen.check, failures: seen.failures, ...(seen.billing === true ? { billing: true } : {}) };
}

function layerCiRed(layer: StackLayerDto): boolean {
  return layer.ciStatus === "failure" || (layer.checks?.failure ?? 0) > 0;
}

function seenForAnotherCause(seen: CiFailureSeen, waitReason: string | null): boolean {
  return !!seen.billing !== (waitReason === "ci_billing_blocked");
}

function ciFailureSeenCovers(seen: CiFailureSeen | null, layer: StackLayerDto, waitReason: string | null, nowMs: number): boolean {
  if (!seen || !sameHead(seen.headSha, layer.headSha) || seenForAnotherCause(seen, waitReason)) return false;
  const shownFor = nowMs - Date.parse(seen.seenAt);
  if (!(shownFor >= 0 && shownFor < CI_FAILURE_SEEN_REMINDER_MS)) return false;
  if (!layerCiRed(layer)) return true;
  const failing = layer.checks?.failingName?.trim() || null;
  return (layer.checks?.failure ?? 0) === seen.failures && seen.check !== null && failing === seen.check;
}

function autoLandWaitReasonAtHead(stack: StackDto, layer: StackLayerDto): string | null {
  const wait = autoLandWaitOn(stack, layer);
  return wait && sameHead(wait.headSha, layer.headSha) ? wait.reason : null;
}

function autoLandCiFailureAt(stack: StackDto, layer: StackLayerDto): boolean {
  const reason = autoLandWaitReasonAtHead(stack, layer);
  return reason === "ci_failure" || reason === "ci_billing_blocked";
}

export function ciFailureSeenAfterRead(stack: StackDto, token: string | null | undefined, nowMs: number): string | null {
  const seen = decodeCiFailureSeen(token);
  if (!seen) return null;
  const shownFor = nowMs - Date.parse(seen.seenAt);
  if (!(shownFor >= 0 && shownFor < CI_FAILURE_SEEN_REMINDER_MS)) return null;
  const layer = stack.layers.find((candidate) => candidate.prNumber > 0 && !isTerminalLayer(candidate) &&
    sameHead(candidate.headSha, seen.headSha));
  if (!layer || (!layerCiRed(layer) && !autoLandCiFailureAt(stack, layer))) return null;
  return token ?? null;
}

function ciFailureShown(stack: StackDto, layer: StackLayerDto | undefined, reason: StackBlockerReason | null,
  blocker: string | null): Omit<CiFailureSeen, "seenAt"> | null {
  if (!layer?.headSha || (reason !== "ci_failed" && reason !== "ci_billing_blocked") || blocker === CI_DID_NOT_FINISH_BLOCKER) return null;
  if (!layerCiRed(layer) && !autoLandCiFailureAt(stack, layer)) return null;
  return {
    headSha: layer.headSha,
    check: layerCiRed(layer) ? layer.checks?.failingName?.trim() || null : null,
    failures: layerCiRed(layer) ? layer.checks?.failure ?? 0 : 0,
    ...(reason === "ci_billing_blocked" ? { billing: true } : {}),
  };
}

/** Shared live-fact precedence; bounce history is only passed for the candidate. */
function layerAttention(
  stack: StackDto,
  layer: StackLayerDto | undefined,
  queue: MergeQueueEntryDto[],
  cursor: Pick<StackWatchCursor, "bounceId" | "afterFinishedAt">,
  nowMs: number,
  seen: CiFailureSeen | null = null,
): LayerAttention {
  const none: LayerAttention = { blocker: null, reason: null, bounceKind: null };
  if (stack.archivedAt) return none;
  const bounce = queue.filter((entry) => entry.state === "bounced")
    .sort((a, b) => (Date.parse(b.finishedAt ?? "") || 0) - (Date.parse(a.finishedAt ?? "") || 0))[0];
  const kind = bounce?.bounceDetail?.kind;
  const recoverable = kind === "head_moved" || kind === "must_consolidate" || kind === "vortex_review";
  const hardBlock = (blocker: string, reason: StackBlockerReason): LayerAttention => ({ blocker, reason, bounceKind: null });
  if (layer) {
    if (layer.restackError && layer.state !== "restacking") {
      if (layer.restackError.kind === "rebase_conflict") return hardBlock("Conflict", "restack_conflict");
      if (!restackRetryPending(layer.restackError, layer)) return hardBlock(RESTACK_FAILED, "restack_failed");
    }
    if (layer.state === "conflict") return hardBlock("Conflict", "restack_conflict");
    if (layer.draft) return {
      blocker: "Draft PR", reason: "draft_pr", bounceKind: "pr_draft",
      ...(kind === "pr_draft" && sameHead(bounce.bounceDetail?.headSha ?? bounce.verifyHeadSha, layer.headSha) &&
        (bounce.bounceDetail?.prNumber == null || bounce.bounceDetail.prNumber === layer.prNumber) ? { bounce } : {}),
    };
    const queueJudges = queueJudgesHead(layer, queue);
    if (!queueJudges && boundDirty(layer)) {
      return hardBlock(`Merge conflicts${layer.parentBranch ? ` vs ${layer.parentBranch}` : ""}`, "merge_conflict");
    }
    const waitReason = autoLandWaitReasonAtHead(stack, layer);
    if (!queueJudges && layerCiRed(layer) && !ciFailureSeenCovers(seen, layer, waitReason, nowMs)) {
      if (waitReason === "ci_billing_blocked") return hardBlock(CI_BILLING_BLOCKED_BLOCKER, "ci_billing_blocked");
      const name = layer.checks?.failingName?.trim();
      const onBase = ciFailureOnBase(stack, layer);
      return hardBlock(`CI failed${name ? ` — ${name}` : ""}${onBase ? `. ${onBase}` : ""}`, "ci_failed");
    }
    if (!queueJudges && layer.vortexStatus === "failed" && !vortexRetryScheduled(layer) &&
      (!layer.vortexReview?.head_sha || sameHead(layer.vortexReview.head_sha, layer.headSha))) {
      return hardBlock(VORTEX_REVIEW_FAILED, "vortex_failed");
    }
    if (!queueJudges && pendingCiLeftForPerson(stack, layer)) return hardBlock(CI_DID_NOT_FINISH_BLOCKER, "ci_failed");
    if (!queueJudges && quotaSkippedReview(layer)) return hardBlock(VORTEX_REVIEW_OUT_OF_QUOTA, "vortex_out_of_quota");
    const vortexSkip = queueJudges ? null : vortexIdleSkipBlocker(layer);
    if (vortexSkip && !nothingWaitsForReview(stack, layer, vortexSkip.skipReason)) return hardBlock(vortexSkip.blocker, "vortex_skipped");
    const seam = seamGateBlocker(stack, layer);
    if (seam) return hardBlock(seam.blocker, seam.reason);
    if (unitAbandonedUnder(stack, layer)) {
      return hardBlock(`${UNIT_ABANDONED_BLOCKER_PREFIX}${layer.parentBranch?.trim() || stack.trunkBranch}`, "unit_abandoned");
    }
    if (!queueJudges && stack.unit?.landPrNumber === layer.prNumber) {
      const landing = stack.unit.landingBlockReason?.trim();
      if (landing && !landGateIsPending(landing) && !LAND_PR_CLOSED_REASON.test(landing)) return hardBlock(landing, "land_gate");
    }
    const stalled = stalledCycloneRun(layer, nowMs);
    if (stalled) return hardBlock(cycloneStalledBlocker(stalled, nowMs), "cyclone_stalled");
    if (!queueJudges && vortexFindingsLeftForPerson(stack, layer, nowMs)) return hardBlock(VORTEX_FINDINGS_NEED_PERSON, "vortex_findings_need_person");
  }
  if (!bounce || !kind || recoverable || !layer || queue.some((entry) => ["queued", "running", "waiting"].includes(entry.state))) return none;
  if (AUTO_LAND_DISARMING_BOUNCE_KINDS.includes(kind) && stack.autoEnqueueWhenReady === true) return none;
  if ((cursor.bounceId != null && cursor.bounceId === bounce.id) || (cursor.afterFinishedAt &&
    !(Date.parse(bounce.finishedAt ?? "") > Date.parse(cursor.afterFinishedAt)))) return none;
  // Compare with the observed promote/land head, never the enrollment or verify head.
  if (!sameHead(bounce.bounceDetail?.headSha ?? bounce.verifyHeadSha, layer.headSha) ||
    (bounce.bounceDetail?.prNumber != null && bounce.bounceDetail.prNumber !== layer.prNumber)) return none;
  const approvalMissing = saysWorkflowApproval(bounce.bounceDetail?.message);
  if (kind === "ci_failure" && !bounce.bounceDetail?.batch && !(approvalMissing && stack.autoEnqueueWhenReady !== true) &&
    (headChecksAllGreen(layer) || headChecksRerunning(layer))) return none;
  if (kind === "ci_timeout" && headChecksAllGreen(layer)) return none;
  const label = mergeQueueBounceLabel(bounce);
  return { blocker: label, reason: approvalMissing ? "ci_needs_approval" : "bounce", bounceKind: kind, bounce };
}

const UNIT_ABANDONED_BLOCKER_PREFIX = "Review unit abandoned: based on ";

export const CYCLONE_STALLED_PREFIX = "Cyclone stalled: ";

function cycloneStalledBlocker(run: StackAgentRun, nowMs: number): string {
  const minutes = Math.floor((nowMs - Date.parse(run.startedAt ?? "")) / 60_000);
  return `${CYCLONE_STALLED_PREFIX}patching ${run.sha?.slice(0, 7) ?? "this PR"} for ${minutes}m with no push or result`;
}

function unitAbandonedUnder(stack: StackDto, layer: StackLayerDto): boolean {
  if (stack.unit?.state !== "abandoned") return false;
  const open = stack.layers.filter((candidate) => candidate.prNumber > 0 && !isTerminalLayer(candidate))
    .sort((a, b) => a.position - b.position);
  return open.length > 0 && open[0]!.prNumber === layer.prNumber;
}

const AUTO_LAND_DISARMING_BOUNCE_KINDS: readonly string[] = ["merge_failed", "gh_error", "ci_timeout"];
const AUTO_LAND_OFF_BLOCKER_PREFIX = "Auto land off after ";

function isDisarmingBounce(entry: MergeQueueEntryDto | undefined): entry is MergeQueueEntryDto {
  const kind = entry?.bounceDetail?.kind;
  return entry?.state === "bounced" && !!kind && AUTO_LAND_DISARMING_BOUNCE_KINDS.includes(kind);
}

function disarmingBounce(stack: StackDto, queue: MergeQueueEntryDto[]): MergeQueueEntryDto | undefined {
  if (stack.archivedAt || stack.autoEnqueueWhenReady !== false) return undefined;
  const byRecency = [...queue].sort((a, b) =>
    (Date.parse(b.enqueuedAt) || 0) - (Date.parse(a.enqueuedAt) || 0) ||
    (Date.parse(b.finishedAt ?? "") || 0) - (Date.parse(a.finishedAt ?? "") || 0));
  if (stack.autoLandOff === undefined) {
    return isDisarmingBounce(byRecency[0]) ? byRecency[0] : undefined;
  }
  if (stack.autoLandOff?.reason !== "bounced") return undefined;
  const recorded = queue.find((entry) => entry.id === stack.autoLandOff?.entryId);
  if (isDisarmingBounce(recorded)) return recorded;
  return undefined;
}

const AUTO_LAND_SWITCHED_OFF_PREFIX = "Auto land switched off: ";
const AUTO_LAND_SWITCHED_OFF_BY: Partial<Record<AutoLandOffReason, string>> = {
  cancelled: "its merge queue entry was cancelled",
  watcher: "Mergestorm found nothing it could land, or the account that owns the stack has no write access to the repository on GitHub",
};

function switchedOffByAnotherActor(stack: StackDto): AutoLandOffReason | undefined {
  if (stack.archivedAt || stack.autoEnqueueWhenReady !== false) return undefined;
  const reason = stack.autoLandOff?.reason;
  return reason && AUTO_LAND_SWITCHED_OFF_BY[reason] ? reason : undefined;
}

const AUTO_LAND_CI_PENDING_ATTENTION_MS = 45 * 60_000;
const AUTO_LAND_NO_RUNNER_ATTENTION_MS = 15 * 60_000;
const AUTO_LAND_CI_CANCELLED_ATTENTION_MS = 10 * 60_000;
const AUTO_LAND_VORTEX_WAIT_ATTENTION_MS = 30 * 60_000;
const AUTO_LAND_PROMOTE_FAILED_ATTEMPTS = 3;
const CI_BILLING_BLOCKED_BLOCKER = AUTO_LAND_WAITS.ci_billing_blocked.words;
const AUTO_LAND_CI_FAILED_BLOCKER = "CI failed — Auto land reads a failing check on GitHub at this head";
const AUTO_LAND_CI_PENDING_PREFIX = "CI pending for ";
const AUTO_LAND_CI_CANCELLED_PREFIX = "CI cancelled for ";
const AUTO_LAND_VORTEX_WAIT_PREFIX = "No green Vortex review for ";
const AUTO_LAND_VORTEX_APPROVED_HELD_PREFIX = "Auto land has held an approved head for ";
export const AUTO_LAND_VORTEX_THROTTLED_BLOCKER =
  "Vortex paused review at this head with findings open — Auto land will not land it until a push fixes them";
const AUTO_LAND_PROMOTE_FAILED_PREFIX = "Promote failed ";
const AUTO_LAND_WAIT_ATTENTION_MS = 45 * 60_000;
const AUTO_LAND_CI_UNREADABLE_ATTENTION_MS = 10 * 60_000;
const AUTO_LAND_CI_UNREADABLE_PREFIX = "Mergestorm cannot read ";
const AUTO_LAND_WAITED_PREFIX = "Auto land has waited ";
const AUTO_LAND_MEMBERS_REMAINING_PREFIX = "The land PR cannot be queued: ";
const AUTO_LAND_NOT_DECIDING_ATTENTION_MS = 15 * 60_000;
const AUTO_LAND_NOT_DECIDING_PREFIX = "Auto land has not finished a decision on this stack for ";

const CI_UNREADABLE_WHAT: Readonly<Record<AutoLandWaitReasonOf<"ci_unreadable">, string>> = {
  check_runs_unreadable: "the check runs",
  commit_statuses_unreadable: "the commit statuses",
  ci_unreadable: "the check runs and commit statuses",
};

function ciUnreadableWhat(reason: string): string {
  return (CI_UNREADABLE_WHAT as Readonly<Record<string, string>>)[reason] ?? "the checks";
}

const CI_UNREADABLE_PERMISSION: Readonly<Record<string, string>> = {
  check_runs_unreadable: "Checks: read",
  commit_statuses_unreadable: "Commit statuses: read",
  ci_unreadable: "Checks: read and Commit statuses: read",
};


function ciUnreadableForGood(wait: Pick<AutoLandWaitDto, "detail">): boolean {
  return /\bHTTP 40[34]\b/.test(wait.detail ?? "");
}

type AutoLandWaitDto = NonNullable<StackDto["autoLandWait"]>;

function armedAutoLandWait(stack: StackDto): AutoLandWaitDto | null {
  const wait = stack.autoLandWait;
  return wait && !stack.archivedAt && stack.autoEnqueueWhenReady === true ? wait : null;
}

function lastPrLayer(stack: StackDto): StackLayerDto | undefined {
  const land = stack.unit?.landPr;
  if (land && land.prNumber > 0) return land;
  return stack.layers.filter((layer) => layer.prNumber > 0).sort((a, b) => b.position - a.position)[0];
}

function autoLandWaitLayer(stack: StackDto): StackLayerDto | undefined {
  const wait = armedAutoLandWait(stack);
  if (!wait) return undefined;
  const candidate = currentLayer(stack);
  if (wait.prNumber == null) return candidate ?? lastPrLayer(stack);
  const named = candidate?.prNumber === wait.prNumber
    ? candidate
    : stack.layers.find((layer) => layer.prNumber === wait.prNumber && !isTerminalLayer(layer));
  return named && (!wait.headSha || sameHead(wait.headSha, named.headSha)) ? named : undefined;
}

function autoLandWaitOn(stack: StackDto, layer: StackLayerDto): AutoLandWaitDto | null {
  return autoLandWaitLayer(stack)?.prNumber === layer.prNumber ? armedAutoLandWait(stack) : null;
}

function ciFailureOnBase(stack: StackDto, layer: StackLayerDto): string | null {
  const wait = autoLandWaitOn(stack, layer);
  if (wait?.reason !== "ci_failure" || !sameHead(wait.headSha, layer.headSha)) return null;
  return wait.detail?.trim() || null;
}

export function ciPendingReminderSeen(since: string, seenAt: string | null | undefined, nowMs: number): boolean {
  const seenMs = Date.parse(seenAt ?? "");
  const sinceMs = Date.parse(since);
  return Number.isFinite(seenMs) && Number.isFinite(sinceMs) && sinceMs <= seenMs && seenMs <= nowMs &&
    nowMs - seenMs < AUTO_LAND_CI_PENDING_ATTENTION_MS;
}

function vortexWaitNamed(layer: StackLayerDto, waited: number, nowMs: number): NamedBlocker | null {
  if (vortexThrottledAtHead(layer)) {
    return { blocker: AUTO_LAND_VORTEX_THROTTLED_BLOCKER, reason: "auto_land_vortex_wait" };
  }
  if (vortexRetryScheduled(layer)) return null;
  const approvedMs = vortexApprovedAtHeadMs(layer);
  const held = approvedMs == null ? waited : Math.min(waited, Math.max(0, nowMs - approvedMs));
  if (held < AUTO_LAND_VORTEX_WAIT_ATTENTION_MS) return null;
  const minutes = Math.floor(held / 60_000);
  return {
    blocker: approvedMs == null
      ? `${AUTO_LAND_VORTEX_WAIT_PREFIX}${minutes}m — Auto land is waiting for an approving Vortex review at this head`
      : `${AUTO_LAND_VORTEX_APPROVED_HELD_PREFIX}${minutes}m — Vortex approved this head, and Auto land still reads no green Vortex review here`,
    reason: "auto_land_vortex_wait",
  };
}

type WaitNamedAtOnce = (
  wait: NonNullable<StackDto["autoLandWait"]>, layer: StackLayerDto, seen: CiFailureSeen | null, nowMs: number,
) => NamedBlocker | null;

const WAIT_NAMED_AT_ONCE: Readonly<Record<AutoLandWaitReasonOf<"now">, WaitNamedAtOnce>> = {
  ci_failure: (wait, layer, seen, nowMs) => ciFailureSeenCovers(seen, layer, wait.reason, nowMs) ? null : {
    blocker: wait.detail?.trim() ? `${AUTO_LAND_CI_FAILED_BLOCKER}. ${wait.detail.trim()}` : AUTO_LAND_CI_FAILED_BLOCKER,
    reason: "ci_failed",
  },
  ci_billing_blocked: (wait, layer, seen, nowMs) => ciFailureSeenCovers(seen, layer, wait.reason, nowMs) ? null : {
    blocker: CI_BILLING_BLOCKED_BLOCKER,
    reason: "ci_billing_blocked",
  },
  ci_needs_approval: () => ({ blocker: AUTO_LAND_WAITS.ci_needs_approval.words, reason: "ci_needs_approval" }),
  members_remaining: (wait) => ({
    blocker: `${AUTO_LAND_MEMBERS_REMAINING_PREFIX}${wait.detail ?? AUTO_LAND_WAITS.members_remaining.words}`,
    reason: "auto_land_members_remaining",
  }),
};

function ciCancelledSteps(layer: StackLayerDto, wait: NonNullable<StackDto["autoLandWait"]>): string {
  return `CI on ${layer.branch} at ${layer.headSha ?? "its head"} was cancelled and has not run again${wait.detail?.trim() ? ` (${wait.detail.trim()})` : ""}, and Auto land will not queue an unfinished head. Nothing starts a cancelled check again by itself, and nothing on ${layer.branch} needs a change for it. Find its run (gh run list --branch ${layer.branch}) and start it again: gh run rerun <run-id> --failed starts the cancelled jobs, gh run rerun <run-id> the whole run. GitHub allows that for 30 days after the run first started; after that, push a new commit. If it is cancelled again or no runner takes the job, tell the human. Do not retarget the PR base.`;
}

function noRunnerSteps(layer: StackLayerDto, wait: NonNullable<StackDto["autoLandWait"]>): string {
  return `${runnerWaitOf(wait)}. No other check of ${layer.branch} at ${layer.headSha ?? "its head"} is running, and Auto land will not queue an unfinished head. No commit helps here: do not patch or push, and do not run the job again, because it would wait for the same runners. Tell the human which job waits and since when, and that a person has to look at the runners with these labels: whether they are online, not stuck on another job, and open to this repository. The job starts by itself once one of them is free. Do not retarget the PR base.`;
}

function autoLandWaitNamed(stack: StackDto, layer: StackLayerDto, nowMs: number,
  seen: CiFailureSeen | null = null, ciPendingSeenAt: string | null = null): NamedBlocker | null {
  const wait = autoLandWaitOn(stack, layer);
  if (!wait) return null;
  const waited = waitedMs(wait.since, nowMs);
  if (waited == null) return null;
  const minutes = Math.floor(waited / 60_000);
  switch (autoLandWaitRow(wait.reason).escalation) {
    case "now":
      return (WAIT_NAMED_AT_ONCE as Readonly<Record<string, WaitNamedAtOnce>>)[wait.reason]?.(wait, layer, seen, nowMs) ?? null;
    case "ci_pending":
      return waited >= (noRunnerTakesTheJob(wait) ? AUTO_LAND_NO_RUNNER_ATTENTION_MS : AUTO_LAND_CI_PENDING_ATTENTION_MS) && !ciPendingReminderSeen(wait.since, ciPendingSeenAt, nowMs)
        ? {
          blocker: `${AUTO_LAND_CI_PENDING_PREFIX}${minutes}m — ${runnerWaitOf(wait) ? `${runnerWaitOf(wait)}. ` : "a check on this head has not finished, so "}Auto land will not queue it`,
          reason: "auto_land_ci_pending",
        }
        : null;
    case "ci_cancelled":
      return waited >= AUTO_LAND_CI_CANCELLED_ATTENTION_MS && !ciPendingReminderSeen(wait.since, ciPendingSeenAt, nowMs)
        ? {
          blocker: `${AUTO_LAND_CI_CANCELLED_PREFIX}${minutes}m — ${wait.detail?.trim() || "a cancelled check"} did not run again, so Auto land will not queue this head`,
          reason: "auto_land_ci_pending",
        }
        : null;
    case "vortex":
      return vortexWaitNamed(layer, waited, nowMs);
    case "attempts":
      return (wait.attempts ?? 0) >= AUTO_LAND_PROMOTE_FAILED_ATTEMPTS
        ? {
          blocker: `${AUTO_LAND_PROMOTE_FAILED_PREFIX}${wait.attempts} times (merge_failed) — Auto land stopped retrying this head${wait.detail ? `: ${wait.detail}` : ""}`,
          reason: "auto_land_promote_failed",
        }
        : null;
    case "ci_unreadable":
      return ciUnreadableForGood(wait) || waited >= AUTO_LAND_CI_UNREADABLE_ATTENTION_MS
        ? {
          blocker: `${AUTO_LAND_CI_UNREADABLE_PREFIX}${ciUnreadableWhat(wait.reason)} on this head${wait.detail ? ` (${wait.detail})` : ""} — Auto land cannot tell whether CI passed`,
          reason: "auto_land_ci_unreadable",
        }
        : null;
    case "aged":
      return waited >= AUTO_LAND_WAIT_ATTENTION_MS
        ? { blocker: `${AUTO_LAND_WAITED_PREFIX}${minutes}m: ${autoLandWaitWords(wait.reason)}`, reason: "auto_land_waited" }
        : null;
  }
}

function autoLandNotDeciding(stack: StackDto, queue: readonly MergeQueueEntryDto[], nowMs: number): NamedBlocker | null {
  if (stack.archivedAt || stack.autoEnqueueWhenReady !== true) return null;
  if (queue.some((entry) => LIVE_QUEUE_STATES.includes(entry.state))) return null;
  const decidedMs = Date.parse(stack.autoLandDecidedAt ?? "");
  if (!Number.isFinite(decidedMs) || nowMs - decidedMs <= AUTO_LAND_NOT_DECIDING_ATTENTION_MS) return null;
  return {
    blocker: `${AUTO_LAND_NOT_DECIDING_PREFIX}${Math.floor((nowMs - decidedMs) / 60_000)}m`,
    reason: "auto_land_not_deciding",
  };
}

function isTerminalLayer(layer: StackLayerDto): boolean {
  return layer.state === "merged" || layer.state === "closed";
}

export function conflictLiveParent(stack: StackDto, layer: StackLayerDto): string | null {
  const promoted = (candidate: StackLayerDto) =>
    !!stack.unit?.members?.some((member) => member.prNumber === candidate.prNumber && member.promotedHeadSha?.trim());
  const sibling = stack.layers
    .filter((candidate) => candidate.prNumber > 0 && candidate.position < layer.position &&
      !isTerminalLayer(candidate) && !promoted(candidate))
    .sort((a, b) => b.position - a.position)[0];
  if (sibling) return sibling.branch;
  const retired = new Set([
    ...stack.layers.filter((candidate) => isTerminalLayer(candidate) || promoted(candidate)).map((candidate) => candidate.branch),
    ...(stack.unit?.members ?? []).filter((member) => member.promotedHeadSha?.trim()).map((member) => member.branch),
  ]);
  const usable = (branch: string | null | undefined): branch is string =>
    !!branch?.trim() && !isMgParkBase(branch) && !retired.has(branch) && branch !== layer.branch;
  for (const branch of [layer.restackError?.from?.branch, layer.parentBranch, stack.unit?.branch, stack.trunkBranch]) {
    if (usable(branch)) return branch;
  }
  return null;
}

function conflictFiles(layer: StackLayerDto, bounce: MergeQueueEntryDto | undefined): string[] {
  const paths = bounce?.bounceDetail?.conflictPaths?.filter((path) => path.trim());
  if (paths?.length) return [...paths];
  const detail = layer.restackError?.kind === "rebase_conflict" ? layer.restackError.detail : layer.conflictDetail;
  const listed = detail?.match(/^conflict in (.+)$/)?.[1];
  return listed ? listed.split(", ").map((path) => path.trim()).filter(Boolean) : [];
}

export function conflictRepairSteps(branch: string, liveParent: string | null): string {
  if (!liveParent) {
    return `The live parent of ${branch} is unknown (it is never an mg-park-* freeze). Do not merge or rebase anything; stop and tell the human.`;
  }
  return `Merge ${liveParent} into ${branch}: git fetch origin, check out ${branch} at its live remote head, git merge origin/${liveParent}, resolve the conflicts, run the tests, then an ordinary git push (no force). Do not rebase onto trunk, main, or mg-park-*, and do not retarget the PR base.`;
}

function restackFailedRepairSteps(
  branch: string,
  liveParent: string | null,
  failure: { kind: string; detail?: string | null },
): string {
  const why = `Mergestorm could not restack ${branch}${liveParent ? ` onto ${liveParent}` : ""} (${failure.kind}${failure.detail?.trim() ? `: ${failure.detail.trim()}` : ""}) and will not try this head again.`;
  if (!liveParent) {
    return `${why} The live parent of ${branch} is unknown (it is never an mg-park-* freeze). Do not merge or rebase anything; stop and tell the human.`;
  }
  return `${why} Merge ${liveParent} into ${branch}: git fetch origin, check out ${branch} at its live remote head, git merge origin/${liveParent}, resolve any conflicts, run the tests, then an ordinary git push (no force). Mergestorm clears Restack failed once the pushed head contains the tip of ${liveParent}. If GitHub refuses the push (branch protection or permissions), stop and tell the human. Do not rebase onto trunk, main, or mg-park-*, and do not retarget the PR base.`;
}

function landPrLiveParent(stack: StackDto, layer: StackLayerDto): string | null {
  const base = stack.unit?.landTarget?.trim() || layer.parentBranch?.trim();
  return base && !isMgParkBase(base) && base !== layer.branch ? base : null;
}

const AGENTS_CANNOT_CLEAR: readonly StackBlockerReason[] = [
  "restack_conflict",
  "restack_failed",
  "draft_pr",
  "merge_conflict",
  "seam_not_running",
  ...STUCK_SEAM_REASONS,
  "vortex_out_of_quota",
  "vortex_skipped",
  "unit_abandoned",
  "ci_billing_blocked",
  "ci_needs_approval",
];

const AUTO_RESOLVE_REASONS: readonly StackBlockerReason[] = ["restack_conflict", "merge_conflict"];

export function agentsCannotClear(reason: StackBlockerReason, stack?: StackDto, layer?: StackLayerDto): boolean {
  if (stack && layer && AUTO_RESOLVE_REASONS.includes(reason) && autoResolveActive(stack, layer)) return false;
  return AGENTS_CANNOT_CLEAR.includes(reason);
}

function failedInBatchSteps(stack: StackDto, layer: StackLayerDto, bounce: MergeQueueEntryDto | undefined): string | null {
  const detail = bounce?.bounceDetail;
  const batch = detail?.batch;
  if (!detail?.message || !batch?.failedUrl || !batch.passedUrl || !sameHead(detail.headSha, layer.headSha)) return null;
  const others = batch.withPrNumbers.map((prNumber) => ` and #${prNumber}`).join("");
  return `${detail.message}. The PR's own CI may be green, so read the merge queue's failed run (gh run view --repo ${stack.owner}/${stack.repo} --job ${batch.failedUrl.split("/").at(-1)} --log-failed), reproduce it on ${layer.branch} merged with the latest land target${others}, fix it on ${layer.branch} with the smallest patch, run that check locally, confirm the remote head is still ${layer.headSha ?? "the head you started from"}, then an ordinary git push. Do not retarget the PR base.`;
}

export function stackRepair(
  stack: StackDto,
  attention: ClassifiedStackBlocker | null,
  layer: StackLayerDto | undefined,
  bounce: MergeQueueEntryDto | undefined,
  queueWait: MergeQueueWait | null = null,
  nowMs: number = Date.now(),
): StackRepairHint | null {
  if (!attention || !layer || attention.prNumber !== layer.prNumber) return null;
  const reason = attention.reason;
  if (queueWait && reason === "queue_stalled") {
    return {
      kind: "queue_stalled",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: queueWait.since,
      waitReason: queueWait.waitReason,
      steps: queueStalledSteps(stack, layer, queueWait),
    };
  }
  const landPr = !!stack.unit?.branch && layer.prNumber === stack.unit.landPrNumber && layer.branch === stack.unit.branch;
  const restackConflict = reason === "restack_conflict" || attention.bounceKind === "restack_conflict";
  const mergeConflict = reason === "merge_conflict";
  if (restackConflict || mergeConflict) {
    const liveParent = landPr ? landPrLiveParent(stack, layer) : conflictLiveParent(stack, layer);
    const note = conflictHandoffNote(stack, layer);
    return {
      kind: restackConflict ? "restack_conflict" : "merge_conflict",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      liveParent,
      files: conflictFiles(layer, bounce),
      steps: conflictRepairSteps(layer.branch, liveParent),
      ...(note ? { note } : {}),
    };
  }
  if (reason === "restack_failed" && layer.restackError) {
    const liveParent = landPr ? landPrLiveParent(stack, layer) : conflictLiveParent(stack, layer);
    return {
      kind: "restack_failed",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      liveParent,
      restackKind: layer.restackError.kind,
      steps: restackFailedRepairSteps(layer.branch, liveParent, layer.restackError),
    };
  }
  if (reason === "unit_abandoned") {
    const openPrCount = stack.layers.filter((candidate) =>
      candidate.prNumber > 0 && !isTerminalLayer(candidate),
    ).length;
    return {
      kind: "unit_abandoned",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      steps: `The stack's review unit was abandoned when #${layer.prNumber}'s base on GitHub was changed off its mg-stack trunk, so Auto land cannot promote or land this stack. Ask the human whether to re-root it. ${openPrCount < 2 ? `With only one open PR, re-adopting #${layer.prNumber} will not create a review unit; close and resubmit it to create a fresh stack.` : `If yes, tell the human that mg stack adopt ${stack.owner}/${stack.repo}#${layer.prNumber} re-roots it on a new review unit.`} Do not retarget the PR base yourself.`,
    };
  }
  if (STUCK_SEAM_REASONS.includes(reason)) {
    const member = stack.unit?.members?.find((entry) => entry.prNumber === layer.prNumber);
    const seamState = member?.seamState?.trim().toLowerCase() || "unknown";
    const reviewed = member?.seamReviewedSha?.trim();
    const what = reason === "seam_verdict_stale"
      ? `The seam (integration) review verdict on #${layer.prNumber} (${seamState}) was made at ${reviewed ? reviewed.slice(0, 7) : "an older head"}, not the live head ${layer.headSha ?? "(unknown)"}, and no seam review is queued or running to replace it`
      : `The seam (integration) review of #${layer.prNumber} is ${seamState} but no seam review is queued or running at ${layer.headSha ?? "the live head"}`;
    return {
      kind: "seam_review_stuck",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      seamState,
      steps: `${what}, so Auto land cannot promote it. Do not patch or push for this. Re-queue the seam review at the live head of ${layer.branch} with stack_recover (action "resume_seam") or mg stack resume-seam ${stack.id} (or click Continue on the stack in the Mergestorm dashboard). Then keep watching.`,
    };
  }
  if (reason === "auto_land_off" && attention.bounceKind) {
    const nothingToFix = attention.bounceKind === "ci_timeout" && headChecksAllGreen(layer);
    return {
      kind: "auto_land_off",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      bounceKind: attention.bounceKind,
      steps: nothingToFix
        ? `The ci_timeout bounce turned Auto land off, so nothing will enqueue this stack. Every check on ${layer.branch} is green at this head now, so nothing needs a change: do not patch or push for it. Turn Auto land back on (mg stack set ${stack.id} --auto-land on) or enqueue the stack.`
        : `The ${attention.bounceKind} bounce turned Auto land off, so nothing will enqueue this stack. Fix the cause of the bounce on ${layer.branch}, then turn Auto land back on (mg stack set ${stack.id} --auto-land on) or enqueue the stack.`,
    };
  }
  const offReason = stack.autoLandOff?.reason;
  if (reason === "auto_land_switched_off" && offReason) {
    return {
      kind: "auto_land_switched_off",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      offReason,
      steps: `Auto land is off for this stack (autoLandOff reason ${offReason}: ${AUTO_LAND_SWITCHED_OFF_BY[offReason] ?? offReason}), so nothing will enqueue it and it will not land by itself. No bounce did this and nothing in the layers needs a change: do not patch or push for it. A person or another agent session may have switched it off on purpose, so do not turn Auto land back on yourself. Tell the human that Auto land is off and why, and turn it back on (mg stack set ${stack.id} --auto-land on) only when they say so.`,
    };
  }
  if (reason === "cyclone_stalled") {
    const run = stalledCycloneRun(layer, nowMs);
    return {
      kind: "cyclone_stalled",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      runSha: run?.sha ?? null,
      since: run?.startedAt ?? null,
      steps: `Cyclone has been patching #${layer.prNumber}${run?.sha ? ` (a run for ${run.sha.slice(0, 7)})` : ""} since ${run?.startedAt ?? "an unknown time"} without pushing or finishing, past the ${STACK_AGENT_PATCHING_STALE_MS / 60_000}-minute limit, so the watch no longer waits for it. Patch the open Vortex findings at ${layer.headSha ?? "the head"} yourself: verify each one against a checkout of ${layer.branch}, fix the real ones with the smallest patch and an ordinary push, and dismiss the ones you judge wrong with mg dismiss. If ${layer.branch} moves before you push, Cyclone pushed after all: re-read stack_status instead of pushing. Tell the human Cyclone stalled on this PR.`,
    };
  }
  if (reason === "vortex_failed") {
    return {
      kind: "vortex_failed",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      detail: null,
      steps: vortexNotConnectedSteps(stack, layer) ?? `Vortex's review of #${layer.prNumber} at ${layer.headSha ?? "its head"} failed and nothing will run it again by itself, so Auto land waits. There are no findings to fix. Run the review again with ${startReviewCommand(stack, layer)} (the MCP tool review_start_pr is the same start), which prints whether Vortex started; a new commit pushed to ${layer.branch} also queues one. If it fails again, tell the human.`,
    };
  }
  const vortexSkip = vortexIdleSkipBlocker(layer);
  if (vortexSkip && reason === "vortex_skipped") {
    return {
      kind: "vortex_skipped",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      skipReason: vortexSkip.skipReason,
      ...(vortexSkip.skipReason === "ignored_author" && stack.autoLandIgnoredBots !== undefined ? { autoLandIgnoredBots: stack.autoLandIgnoredBots } : {}),
      steps: vortexSkippedSteps(stack, layer, vortexSkip.skipReason),
    };
  }
  const wait = autoLandWaitOn(stack, layer);
  if (reason === "ci_needs_approval") {
    return {
      kind: "auto_land_waiting",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait?.since ?? bounce?.finishedAt ?? new Date(nowMs).toISOString(),
      reason,
      steps: workflowApprovalSteps(stack, layer, wait?.reason === reason ? wait.detail : null),
    };
  }
  if (wait?.reason === "members_remaining" && reason === "auto_land_members_remaining") {
    return {
      kind: "members_remaining",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      detail: wait.detail,
      steps: `Auto land will not send land PR #${layer.prNumber} to the merge queue while another PR is open on ${layer.branch} that is not a layer of this stack${wait.detail ? ` (${wait.detail})` : ""}. Nothing on ${layer.branch} needs a change: do not patch or push for this. Close that PR, retarget it to another base, or adopt it into the stack (mg stack adopt ${stack.owner}/${stack.repo}#<that PR>); a draft PR or a PR from a fork cannot be adopted, so close or retarget it. If the PR is not yours, tell the human. Auto land sends the land PR to the queue by itself once that PR is gone from ${layer.branch}.`,
    };
  }
  if (wait && reason === "auto_land_ci_pending") {
    return {
      kind: "ci_pending",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait.since,
      steps: wait.reason === "ci_cancelled" ? ciCancelledSteps(layer, wait) : noRunnerTakesTheJob(wait) ? noRunnerSteps(layer, wait) : `A check on ${layer.branch} at ${layer.headSha ?? "its head"} has been pending since ${wait.since}, and Auto land will not queue an unfinished head. List the head's checks (gh api repos/${stack.owner}/${stack.repo}/commits/${layer.headSha ?? "<sha>"}/check-runs, and gh run list --branch ${layer.branch}) and find the one that never finished. Re-run it (gh run rerun <run-id>) if it is stuck or was never picked up. If it is a required check that no workflow reports, or it fails again, tell the human. Push a fix only when the check is red for a reason in the code. Do not retarget the PR base.`,
    };
  }
  if (wait && reason === "auto_land_vortex_wait" && vortexApprovedAtHeadMs(layer) != null) {
    return {
      kind: "vortex_not_green",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait.since,
      steps: `Vortex approved ${layer.branch} at ${layer.headSha ?? "its head"}, and Auto land still holds it on its Vortex gate. Nothing on ${layer.branch} needs a change: do not patch or push for this. The gate also holds a head whose review deferred or could not review files, or whose review state Mergestorm cannot read. Run mg stack status ${stack.id} and read the PR's latest Vortex review (gh api repos/${stack.owner}/${stack.repo}/pulls/${layer.prNumber}/reviews) for a note on unreviewed files, then tell the human what holds it.`,
    };
  }
  if (wait && reason === "auto_land_vortex_wait") {
    return {
      kind: "vortex_not_green",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait.since,
      steps: vortexNotConnectedSteps(stack, layer) ?? `Auto land has waited since ${wait.since} for an approving Vortex review of ${layer.branch} at ${layer.headSha ?? "its head"}, and no Vortex run is working on it. Read the PR's latest Vortex review (gh api repos/${stack.owner}/${stack.repo}/pulls/${layer.prNumber}/reviews). If it has findings, verify and fix the real ones on ${layer.branch} with an ordinary push, or record a wrong one with mg dismiss as mergestorm-pr-loop describes. If no review exists at this head, or it failed or was skipped, tell the human: nothing re-reviews this head until they re-run the review or push a new head.`,
    };
  }
  if (wait && reason === "auto_land_ci_unreadable") {
    const what = ciUnreadableWhat(wait.reason);
    const permission = CI_UNREADABLE_PERMISSION[wait.reason] ?? "Checks: read and Commit statuses: read";
    return {
      kind: "ci_unreadable",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait.since,
      reason: wait.reason,
      steps: `GitHub has not let Mergestorm read ${what} for #${layer.prNumber} at ${layer.headSha ?? "its head"} since ${wait.since}${wait.detail ? ` (${wait.detail})` : ""}, so Auto land cannot tell whether CI passed and will not move this PR. Nothing on ${layer.branch} needs a change: do not patch or push for this. Tell the human: the Mergestorm GitHub App needs the permission ${permission} on ${stack.owner}/${stack.repo}. They open the app's installation on GitHub (Settings, then GitHub Apps or Installed GitHub Apps), accept the pending permission request, and check that ${stack.repo} is in the app's repository access. Auto land continues by itself once the read works. If GitHub itself is having an outage, the wait clears when it ends.`,
    };
  }
  if (reason === "auto_land_not_deciding" && stack.autoLandDecidedAt) {
    return {
      kind: "auto_land_waiting",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: stack.autoLandDecidedAt,
      reason,
      steps: `Auto land is on for this stack and has not finished deciding it since ${stack.autoLandDecidedAt}, so nothing will queue #${layer.prNumber} by itself until it does. GitHub or Mergestorm errors while Auto land reads the stack can cause this. Nothing on ${layer.branch} needs a change: do not patch or push for this. If it lasts, tell the human that Auto land has not finished a decision on this stack since ${stack.autoLandDecidedAt}. It ends by itself once a decision finishes. Do not toggle Auto land yourself, and do not retarget the PR base.`,
    };
  }
  if (wait && reason === "ci_billing_blocked") {
    return {
      kind: "auto_land_waiting",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait.since,
      reason: wait.reason,
      steps: `GitHub marked the checks on ${layer.branch} at ${layer.headSha ?? "its head"} as failed without starting them, because recent payments failed or the Actions spending limit is reached. Nothing on ${layer.branch} needs a change: do not patch or push for this. Tell the human: the GitHub billing owner of ${stack.owner} has to check payments and the Actions spending limit. After that the failed checks have to run again: gh run list --branch ${layer.branch}, then gh run rerun <run-id> --failed. Do not run them again before the billing problem is solved, and do not retarget the PR base.`,
    };
  }
  if (wait && reason === "auto_land_waited") {
    return {
      kind: "auto_land_waiting",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      since: wait.since,
      reason: wait.reason,
      steps: `Auto land has been waiting on this stack since ${wait.since} because ${autoLandWaitWords(wait.reason)} (reason ${wait.reason}${wait.detail ? `: ${wait.detail}` : ""}), and nothing has changed that in the meantime. Run mg stack status ${stack.id} and read what it shows for #${layer.prNumber}. If it names something on ${layer.branch} that a commit fixes, fix it there with an ordinary push. Otherwise do not patch or push: tell the human what Auto land is waiting for and since when. Do not retarget the PR base.`,
    };
  }
  if (wait && reason === "auto_land_promote_failed") {
    const attempts = wait.attempts ?? AUTO_LAND_PROMOTE_FAILED_ATTEMPTS;
    return {
      kind: "promote_failed",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      attempts,
      message: wait.detail,
      steps: `Auto land tried to promote #${layer.prNumber} at ${layer.headSha ?? "its head"} ${attempts} times and GitHub refused the merge each time${wait.detail ? ` (${wait.detail})` : ""}, so it stopped retrying this head. Read why: gh api repos/${stack.owner}/${stack.repo}/pulls/${layer.prNumber} --jq '{mergeable, mergeable_state, base: .base.ref}', and the branch protection on that base. If the cause is in ${layer.branch}, fix it and push with an ordinary push: a new head is retried. If it is outside the PR (branch protection, permissions, a required review), tell the human, and that once it is fixed they can retry the promote by turning Auto land off and on (mg stack set ${stack.id} --auto-land off, then --auto-land on). Do not toggle Auto land yourself, and do not retarget the PR base.`,
    };
  }
  if (reason === "vortex_findings_need_person") {
    const findings = `gh api repos/${stack.owner}/${stack.repo}/pulls/${layer.prNumber}/reviews`;
    const handoff = cycloneHandoffAtHead(stack, layer, nowMs);
    return {
      kind: "vortex_findings",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      handoff,
      findings,
      steps: `Vortex ${vortexImportantFindingsAtHead(layer) ? "left Important findings" : "requested changes"} on ${layer.branch} at ${layer.headSha ?? "its live head"} and Cyclone left them undone${handoff ? ` (${cycloneHandoffWords(handoff, cycloneHandoffDetailAtHead(layer))})` : ""}, so nothing will patch them and Auto land waits. You fix them: read the newest Vortex review and its inline comments (${findings}), verify each finding against ${layer.branch} at its live remote head, fix the real ones with the smallest patch, run the tests, confirm the remote head is still ${layer.headSha ?? "the head you started from"}, then an ordinary git push (no force). Dismiss a finding you verified is wrong yourself: mg dismiss ${stack.owner}/${stack.repo}#${layer.prNumber} --head <sha> --review <id> --finding <id> --reason <why> --evidence <link>. Ask the human only for a product or design decision. Do not retarget the PR base.`,
    };
  }
  if (reason === "ci_failed" || attention.bounceKind === "ci_failure") {
    const failingCheck = bounce?.bounceDetail?.failingCheck?.trim() || layer.checks?.failingName?.trim() || null;
    const failedInBatch = failedInBatchSteps(stack, layer, bounce);
    const note = ciHandoffNote(stack, layer);
    return {
      kind: "ci_failure",
      prNumber: layer.prNumber,
      headSha: layer.headSha ?? null,
      branch: layer.branch,
      failingCheck,
      steps: failedInBatch ?? (pendingCiLeftForPerson(stack, layer)
        ? `CI on ${layer.branch} at ${layer.headSha ?? "its live head"} has completed cancelled checks with no checks still running after Cyclone's handoff. Find the cancelled run (gh run list --branch ${layer.branch}), read why it stopped (gh run view <run-id>), and re-run it (gh run rerun <run-id>) if it was a runner or infrastructure stop. If the job itself cancels, fix that on ${layer.branch} and push. Do not retarget the PR base.`
        : `Read the failing ${failingCheck ? `check ${failingCheck}` : "checks"} on ${layer.branch} (gh run list --branch ${layer.branch}, then gh run view <run-id> --log-failed), fix it on ${layer.branch} with the smallest patch, run that check locally, confirm the remote head is still ${layer.headSha ?? "the head you started from"}, then an ordinary git push. Do not retarget the PR base.`),
      ...(note ? { note } : {}),
    };
  }
  return null;
}

const LAND_PR_MISSING_PREFIX = "No open land PR for ";

function landPrLeftClosed(stack: StackDto, landing: string | undefined): boolean {
  if (landing && LAND_PR_CLOSED_REASON.test(landing)) return true;
  return stack.unit?.landPr?.state === "closed" && stack.autoEnqueueWhenReady !== true && !landing;
}

function landPrMissing(
  stack: StackDto,
  candidate: StackLayerDto | undefined,
): { attention: StackBlocker; reason: StackBlockerReason; repair: StackRepairHint } | null {
  const unit = stack.unit;
  if (!unit || candidate || stack.archivedAt || unit.state === "landed" || unit.state === "abandoned") return null;
  if (stack.layers.some((layer) => !isTerminalLayer(layer))) return null;
  const landing = unit.landingBlockReason?.trim();
  const leftClosed = landPrLeftClosed(stack, landing);
  if (unit.landPr?.state === "merged") return null;
  if (!leftClosed && (!landing || landGateIsPending(landing))) return null;
  const closed = unit.landPr && unit.landPr.prNumber > 0 ? unit.landPr : null;
  const prNumber = unit.landPrNumber ?? closed?.prNumber ??
    stack.layers.filter((layer) => layer.prNumber > 0).sort((a, b) => b.position - a.position)[0]?.prNumber;
  if (prNumber == null || prNumber <= 0) return null;
  const headSha = closed?.headSha ?? null;
  const target = unit.landTarget?.trim() || stack.landTarget;
  const detail = landing?.replace(/^landing blocked:\s*/i, "").replace(/^land_pr_(?:unavailable|closed):\s*/i, "").trim() || null;
  const landPrRef = unit.landPrNumber ?? closed?.prNumber ?? null;
  if (leftClosed) {
    const landPr = landPrRef != null ? `land PR #${landPrRef}` : `the land PR of ${unit.branch}`;
    return {
      reason: "land_pr_closed",
      attention: {
        prNumber, headSha, bounceKind: null,
        blocker: `Closed without merging: ${landPr} — Mergestorm leaves it closed, so ${unit.branch} does not land in ${target}`,
      },
      repair: {
        kind: "land_pr_closed",
        prNumber,
        headSha,
        branch: unit.branch,
        detail,
        steps: `Someone closed ${landPr} without merging it, and ${unit.branch} has not moved since. Mergestorm does not open another one by itself. Do not open it again on your own: ask the human whether this work should still land. If yes, open a land PR again with mg stack ensure-land-pr ${stack.id} --reopen or stack_recover (action "ensure_land_pr", reopen true). If the work is no longer wanted, the human closes the stack from its menu on the Mergestorm dashboard. A new commit on ${unit.branch} also opens a land PR again when Auto land is on. Do not open a PR into ${target} yourself.`,
      },
    };
  }
  const restore = landPrRef != null
    ? `restore it from the closed land PR's head (gh pr view ${landPrRef} --repo ${stack.owner}/${stack.repo} --json headRefOid,state, then git push origin <that sha>:refs/heads/${unit.branch}) and reopen #${landPrRef}`
    : `restore it from the commit it pointed at (git push origin <sha>:refs/heads/${unit.branch})`;
  const trunkMissing = Boolean(detail && /head invalid|branch.*(missing|deleted|not found)|reference does not exist|no_branch/i.test(detail));
  const retryEnsure = trunkMissing
    ? "If the branch exists, tell the human that Mergestorm cannot open the land PR and give them the error above."
    : `If the branch exists, retry opening or finding the land PR with stack_recover (action "ensure_land_pr") or mg stack ensure-land-pr ${stack.id}; if that fails, tell the human and give them the error above.`;
  return {
    reason: "land_pr_missing",
    attention: {
      prNumber, headSha, bounceKind: null,
      blocker: `${LAND_PR_MISSING_PREFIX}${unit.branch} — every layer is merged into it, but it cannot land in ${target} without one`,
    },
    repair: {
      kind: "land_pr_unavailable",
      prNumber,
      headSha,
      branch: unit.branch,
      detail,
      steps: `Every layer of this stack is merged into ${unit.branch}, but there is no open land PR from ${unit.branch} into ${target} and Mergestorm cannot open one${detail ? ` (${detail})` : ""}, so the stack cannot land. Nothing in the layers needs a change: do not patch or push for this. Check whether the stack branch still exists: git ls-remote origin refs/heads/${unit.branch}. If it is gone (deleting it makes GitHub close the land PR), tell the human: ${restore}, or close the stack if the work is no longer wanted. ${retryEnsure} Do not open a PR into ${target} yourself.`,
    },
  };
}

type FoundBlocker = {
  issue: StackBlocker;
  reason: StackBlockerReason;
  layer: StackLayerDto | undefined;
  bounce: MergeQueueEntryDto | undefined;
  repair?: StackRepairHint | null;
};

function layerBusy(stack: StackDto, layer: StackLayerDto | undefined, nowMs: number): boolean {
  if (!layer) return false;
  const busy = layerAgentsBusy(layer);
  return busy.cyclone || busy.vortex || cycloneExpectedAtHead(stack, layer, nowMs);
}

function sameBlocker(a: Pick<StackBlocker, "prNumber" | "blocker">, b: Pick<StackBlocker, "prNumber" | "blocker">): boolean {
  return a.prNumber === b.prNumber && a.blocker === b.blocker;
}

/** Pair-gate attention plus live hard blocks on every other open layer. */
export function stackBlockers(stack: StackDto, entries: MergeQueueEntryDto[] = [],
  cursor: Pick<StackWatchCursor, "bounceId" | "afterFinishedAt" | "ciFailureSeen" | "ciPendingSeenAt" | "queueStalledSeenAt"> = {},
  nowMs: number = Date.now()) {
  const seen = decodeCiFailureSeen(cursor.ciFailureSeen);
  const ciPendingSeenAt = cursor.ciPendingSeenAt ?? null;
  const candidate = currentLayer(stack);
  const currentCandidate = candidate ? { prNumber: candidate.prNumber, headSha: candidate.headSha ?? null } : null;
  const queue = entries.filter((entry) => entry.stackId.trim().toLowerCase() === stack.id.trim().toLowerCase());
  const open = stack.layers.filter((layer) => layer.prNumber > 0 && !["merged", "closed"].includes(layer.state))
    .sort((a, b) => a.position - b.position);
  if (candidate && !open.some((layer) => layer.prNumber === candidate.prNumber)) open.push(candidate);
  const child = candidate && open.filter((layer) =>
    layer.position > candidate.position && layer.parentBranch === candidate.branch &&
    (boundDirty(layer) || layer.state === "conflict" ||
      (layer.state !== "restacking" && layer.restackError?.kind === "rebase_conflict")),
  ).sort((a, b) => a.position - b.position)[0];
  let attention: StackBlocker | null = null;
  let attentionReason: StackBlockerReason | null = null;
  let attentionLayer: StackLayerDto | undefined;
  let bounce: MergeQueueEntryDto | undefined;
  const issues: StackBlocker[] = [];
  const found: FoundBlocker[] = [];
  const mergeStateUnknownPrs = new Set<number>();
  const queueWait = stack.archivedAt ? null : mergeQueueWait(queue, nowMs);
  const queueStalled = !!queueWait?.stalled && !queueStalledSeen(queueWait, cursor.queueStalledSeenAt, nowMs);
  for (const layer of open) {
    const selected = layer.prNumber === candidate?.prNumber;
    const inScope = selected || !candidate || layer.position > candidate.position;
    let result = layerAttention(stack, layer, selected ? queue : [], cursor, nowMs, seen);
    let disarmed: MergeQueueEntryDto | undefined;
    if (!result.blocker && selected) {
      disarmed = disarmingBounce(stack, queue);
      if (disarmed) {
        const kind = disarmed.bounceDetail!.kind;
        result = { blocker: `${AUTO_LAND_OFF_BLOCKER_PREFIX}${kind} bounce`, reason: "auto_land_off", bounceKind: kind, bounce: disarmed };
      }
    }
    if (!result.blocker && selected) {
      const offReason = queue.some(staysInQueue) ? undefined : switchedOffByAnotherActor(stack);
      if (offReason) {
        result = { blocker: `${AUTO_LAND_SWITCHED_OFF_PREFIX}${AUTO_LAND_SWITCHED_OFF_BY[offReason]}`,
          reason: "auto_land_switched_off", bounceKind: null };
      }
    }
    if (!result.blocker && selected) {
      const late = autoLandNotDeciding(stack, queue, nowMs);
      if (late) result = { ...late, bounceKind: null };
    }
    let waitNamed = false;
    if (!result.blocker) {
      const waiting = autoLandWaitNamed(stack, layer, nowMs, seen, ciPendingSeenAt);
      if (waiting) {
        result = { ...waiting, bounceKind: null };
        waitNamed = true;
      }
    }
    if (!result.blocker && selected && queueWait && queueStalled) {
      result = { blocker: `${MERGE_QUEUE_STALLED_PREFIX}${queueWait.text}`, reason: "queue_stalled", bounceKind: null };
    }
    if (!result.blocker) {
      if (vortexRetryScheduled(layer) && inScope) {
        issues.push({ prNumber: layer.prNumber, headSha: layer.headSha ?? null, blocker: VORTEX_RETRY_SCHEDULED, bounceKind: null });
      }
      if (mergeabilityPending(layer) && inScope) {
        mergeStateUnknownPrs.add(layer.prNumber);
        issues.push({ prNumber: layer.prNumber, headSha: layer.headSha ?? null,
          blocker: `Merge state unknown${layer.parentBranch ? ` vs ${layer.parentBranch}` : ""}`, bounceKind: null });
      }
      continue;
    }
    const issue = { prNumber: layer.prNumber, headSha: layer.headSha ?? null,
      blocker: result.blocker, bounceKind: result.bounceKind };
    if (inScope || result.reason === "unit_abandoned" || layer === child || waitNamed) {
      found.push({ issue, reason: result.reason, layer, bounce: result.bounce });
    }
    if (
      selected ||
      result.reason === "unit_abandoned" ||
      (!attention && (layer === child || waitNamed))
    ) {
      attention = issue;
      attentionReason = result.reason;
      attentionLayer = layer;
      bounce = result.bounce;
      if (disarmed) issues.push({ prNumber: disarmed.bounceDetail?.prNumber ?? layer.prNumber,
        headSha: disarmed.bounceDetail?.headSha ?? null, blocker: mergeQueueBounceLabel(disarmed), bounceKind: result.bounceKind });
    } else if (inScope) issues.push(issue);
  }
  if (!attention) {
    const unlisted = autoLandWaitLayer(stack);
    const waiting = unlisted && !open.includes(unlisted) ? autoLandWaitNamed(stack, unlisted, nowMs, seen, ciPendingSeenAt) : null;
    if (unlisted && waiting) {
      attention = { prNumber: unlisted.prNumber, headSha: unlisted.headSha ?? null, blocker: waiting.blocker, bounceKind: null };
      attentionReason = waiting.reason;
      attentionLayer = unlisted;
      found.push({ issue: attention, reason: waiting.reason, layer: unlisted, bounce: undefined });
    }
  }
  const queued: StackQueueWait | null = queueWait && candidate && !queueStalled
    ? { prNumber: candidate.prNumber, headSha: candidate.headSha ?? null, text: queueWait.text,
      since: queueWait.since, waitReason: queueWait.waitReason }
    : null;
  const settleIssue = mergeabilitySettleIssue(stack, open, mergeStateUnknownPrs, attention);
  if (settleIssue) issues.push(settleIssue);
  const landMissing = landPrMissing(stack, candidate);
  if (landMissing) {
    attention = landMissing.attention;
    attentionReason = landMissing.reason;
    attentionLayer = undefined;
    found.unshift({ issue: landMissing.attention, reason: landMissing.reason, layer: undefined, bounce: undefined,
      repair: landMissing.repair });
  }
  const classified: ClassifiedStackBlocker | null = attention && attentionReason
    ? { ...attention, reason: attentionReason }
    : null;
  const focus = attentionLayer ?? candidate;
  let agents = focus ? layerAgents(focus) : null;
  let busy: StackAgentBusy[] = [];
  if (attention && agents) {
    const conflictWaitsOnPushesOnly = !!classified && AUTO_RESOLVE_REASONS.includes(classified.reason);
    for (const agent of conflictWaitsOnPushesOnly ? ["cyclone"] as const : ["cyclone", "vortex"] as const) {
      if (agents.busy[agent]) busy.push({ prNumber: attention.prNumber, headSha: attention.headSha, agent, blocker: attention.blocker });
    }
    if (!agents.busy.cyclone && focus && cycloneExpectedAtHead(stack, focus, nowMs)) {
      busy.unshift({ prNumber: attention.prNumber, headSha: attention.headSha, agent: "cyclone", blocker: attention.blocker });
    }
  }
  const landing = stack.unit?.landingBlockReason?.trim();
  const landLayer = stack.unit?.landPrNumber != null && !stack.archivedAt
    ? open.find((layer) => layer.prNumber === stack.unit?.landPrNumber)
    : undefined;
  const landGatePending: StackLandGatePending | null = landLayer && landing && landGateIsPending(landing)
    ? { prNumber: landLayer.prNumber, headSha: landLayer.headSha ?? null, reason: landing }
    : null;
  let held: StackHeldBlocker | null = null;
  let shownIssues = issues;
  let repair: StackRepairHint | null;
  if (busy.length && attention && classified && agentsCannotClear(classified.reason, stack, attentionLayer)) {
    held = { ...attention, actAfter: "agents_idle", waitingOn: busy.map((entry) => entry.agent) };
    shownIssues = [attention, ...issues];
    repair = stackRepair(stack, classified, attentionLayer, undefined, queueWait, nowMs);
    attention = null;
    bounce = undefined;
  } else if (busy.length) {
    repair = null;
    attention = null;
    bounce = undefined;
  } else {
    repair = landMissing?.repair ?? stackRepair(stack, classified, attentionLayer, bounce, queueWait, nowMs);
  }
  let shownReason: StackBlockerReason | null = attention ? attentionReason : null;
  let shownLayer = attention ? attentionLayer : undefined;
  if (!attention) {
    const next = found.find((item) => !layerBusy(stack, item.layer, nowMs));
    if (next) {
      attention = next.issue;
      shownReason = next.reason;
      shownLayer = next.layer;
      repair = next.repair !== undefined
        ? next.repair
        : stackRepair(stack, { ...next.issue, reason: next.reason }, next.layer, next.bounce, queueWait, nowMs);
      bounce = next.bounce;
      if (next.layer) agents = layerAgents(next.layer);
      busy = [];
      shownIssues = shownIssues.filter((issue) => !sameBlocker(issue, next.issue));
    }
  }
  const ciFailure = attention ? ciFailureShown(stack, shownLayer, shownReason, attention.blocker) : null;
  const reason: StackBlockerReason | null = attention ? shownReason : held ? classified?.reason ?? null : null;
  const cycloneDue = !!focus && !stack.archivedAt && cycloneDueAtHead(stack, focus);
  return { attention, held, reason, issues: shownIssues, currentCandidate, bounce, busy, agents, repair, landGatePending, cycloneDue,
    queueWait: queued, ciFailure, ciPendingReminder: !!attention && shownReason === "auto_land_ci_pending",
    queueStalledReported: !!attention && shownReason === "queue_stalled" };
}

export type StackBlockersResult = ReturnType<typeof stackBlockers>;

const ATTENTION_AGES_MS: readonly number[] = [...new Set([
  AUTO_RESOLVE_ENQUEUE_GRACE_MS,
  AUTO_LAND_CI_UNREADABLE_ATTENTION_MS,
  AUTO_LAND_CI_CANCELLED_ATTENTION_MS,
  AUTO_LAND_NO_RUNNER_ATTENTION_MS,
  MERGE_QUEUE_CI_OBSERVATION_FRESH_MS,
  STACK_AGENT_QUEUED_STALE_MS,
  MERGE_QUEUE_JOB_NOT_TAKEN_MS,
  CYCLONE_NOT_RUN_ATTENTION_MS,
  AUTO_LAND_VORTEX_WAIT_ATTENTION_MS,
  AUTO_LAND_CI_PENDING_ATTENTION_MS,
  AUTO_LAND_WAIT_ATTENTION_MS,
  AUTO_LAND_NOT_DECIDING_ATTENTION_MS,
  CYCLONE_EXPECTED_HOLD_MS,
  MERGE_QUEUE_STALL_ATTENTION_MS,
  CI_FAILURE_SEEN_REMINDER_MS,
  STACK_AGENT_PATCHING_STALE_MS,
  MERGE_QUEUE_CEILING_MS,
])];

export function stackBlockerClockStarts(stack: StackDto, entries: readonly MergeQueueEntryDto[] = [],
  cursor: Pick<StackWatchCursor, "ciFailureSeen" | "ciPendingSeenAt" | "queueStalledSeenAt"> = {}): number[] {
  const starts = new Set<number>();
  const add = (value: string | null | undefined) => {
    const ms = Date.parse(value ?? "");
    if (Number.isFinite(ms)) starts.add(ms);
  };
  add(stack.autoLandWait?.since);
  add(stack.autoLandDecidedAt);
  add(decodeCiFailureSeen(cursor.ciFailureSeen)?.seenAt);
  add(cursor.ciPendingSeenAt);
  add(cursor.queueStalledSeenAt);
  const land = stack.unit?.landPr;
  for (const layer of land ? [...stack.layers, land] : stack.layers) {
    add(layer.vortexReview?.settled_at);
    add(layer.vortexReview?.started_at);
    add(layer.cycloneConflictPendingSince);
    add(layer.cycloneCiPendingSince);
    for (const run of layer.agentRuns ?? []) add(run.startedAt);
  }
  const id = stack.id.trim().toLowerCase();
  for (const entry of entries) {
    if (entry.stackId.trim().toLowerCase() !== id) continue;
    add(entry.enqueuedAt);
    add(entry.claimedAt);
    add(entry.repoQueue?.progressAt);
    add(entry.pauseEndedAt);
    add(entry.aheadInRepo?.claimedAt);
    const ci = entry.batch?.ci ?? entry.ci;
    add(ci?.observedAt);
    const queuedAt = ci?.checks.flatMap((check) => check.state === "queued" && check.startedAt ? [check.startedAt] : []);
    add(queuedAt?.sort((a, b) => Date.parse(a) - Date.parse(b))[0]);
  }
  return [...starts];
}

export function stackBlockerClockEdges(stack: StackDto, entries: readonly MergeQueueEntryDto[] = [],
  cursor: Pick<StackWatchCursor, "ciFailureSeen" | "ciPendingSeenAt" | "queueStalledSeenAt"> = {},
  afterMs: number = Date.now()): number[] {
  const edges = new Set<number>();
  for (const start of stackBlockerClockStarts(stack, entries, cursor)) {
    for (const age of ATTENTION_AGES_MS) {
      if (start + age > afterMs) edges.add(start + age);
    }
  }
  return [...edges].sort((a, b) => a - b);
}

export function armedAutoLandWaitOnLayer(
  stack: StackDto,
): { reason: string; since: string; prNumber: number; deciderBehindApproval: boolean } | null {
  const layer = autoLandWaitLayer(stack);
  const wait = armedAutoLandWait(stack);
  if (!layer || !wait) return null;
  return { reason: wait.reason, since: wait.since, prNumber: layer.prNumber,
    deciderBehindApproval: wait.reason === "vortex_not_green" && deciderBehindApproval(stack, layer) };
}

function deciderBehindApproval(stack: StackDto, layer: StackLayerDto): boolean {
  const approvedMs = vortexApprovedAtHeadMs(layer);
  const decidedMs = Date.parse(stack.autoLandDecidedAt ?? "");
  return approvedMs != null && Number.isFinite(decidedMs) && decidedMs < approvedMs;
}

function mergeabilitySettleIssue(
  stack: StackDto,
  open: readonly StackLayerDto[],
  mergeStateUnknownPrs: ReadonlySet<number>,
  attention: StackBlocker | null,
): StackBlocker | null {
  const settle = stack.autoEnqueueSettle;
  if (stack.archivedAt || settle?.action !== "mergeability") return null;
  if (attention?.prNumber === settle.prNumber) return null;
  if (mergeStateUnknownPrs.has(settle.prNumber)) return null;
  const layer = open.find((candidate) => candidate.prNumber === settle.prNumber);
  if (layer && !sameHead(layer.headSha, settle.headSha)) return null;
  const vs = layer?.parentBranch ? ` vs ${layer.parentBranch}` : "";
  return { prNumber: settle.prNumber, headSha: settle.headSha,
    blocker: `Merge state unknown${vs}; Auto land is waiting for a mergeability verdict`, bounceKind: null };
}

/** Compact contract text shared by status and wait summaries. */
export function stackBlockersSummary(attention: Pick<StackBlocker, "prNumber" | "blocker"> | null,
  issues: StackBlocker[], busy: readonly StackAgentBusy[] = [],
  landGatePending: Pick<StackLandGatePending, "prNumber" | "reason"> | null = null,
  actAfter: StackHeldBlocker["actAfter"] | null = null,
  queueWait: Pick<StackQueueWait, "prNumber" | "text"> | null = null): string {
  const agentWork = (entry: StackAgentBusy) => entry.agent === "cyclone" ? "Cyclone patches" : "Vortex reviews";
  const blocked = attention && actAfter && busy.length
    ? ` · blocked after the agents: #${attention.prNumber} ${attention.blocker} (plan the fix; act once ${busy.map(agentWork).join(" and ")} finish and the watch returns attention)`
    : attention ? ` · blocked: #${attention.prNumber} ${attention.blocker}` : "";
  const working = busy.length && !actAfter
    ? ` · held: #${busy[0]!.prNumber} ${busy[0]!.blocker} while ${busy.map(agentWork).join(" and ")}`
    : "";
  const listed = actAfter && attention ? issues.filter((issue) => issue.prNumber !== attention.prNumber || issue.blocker !== attention.blocker) : issues;
  const labels = listed.slice(0, 3).map(issue => `#${issue.prNumber} ${issue.blocker}`).join("; ");
  const gate = landGatePending && !attention
    ? ` · land gate: #${landGatePending.prNumber} ${landGatePending.reason} (${landGateToken(landGatePending.reason) === "ci_cancelled" ? "start the cancelled checks again on GitHub" : "nothing to fix; wait"})`
    : "";
  const queue = queueWait && !attention ? ` · queue: #${queueWait.prNumber} ${queueWait.text}` : "";
  return blocked + working + gate + queue + (listed.length ? ` · issues: ${labels}${listed.length > 3 ? `; +${listed.length - 3} more` : ""}` : "");
}
