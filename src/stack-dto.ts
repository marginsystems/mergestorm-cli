export type RestackError = {
  kind: "rebase_conflict" | "checkout_failed" | "head_unresolved" | "push_failed" | "retarget_failed";
  detail: string;
  headSha: string;
  attemptedAt: string;
  attempts: number;
  backupRef: string | null;
  from?: { branch: string; oldSha: string };
  droppedMergeCommit?: boolean;
};

const RESTACK_ATTEMPT_CAP = 3;

export function restackAttemptsExhausted(error: Pick<RestackError, "attempts">): boolean {
  return error.attempts >= RESTACK_ATTEMPT_CAP;
}

export function pushRejectionIsRetryable(message: string): boolean {
  if (/stale info|fetch first/i.test(message)) return false;
  return /commit_refs|remote rejected[^\n]*\(failure\)|HTTP 5\d\d|returned error: 5\d\d|RPC failed|could not resolve host|failed to connect|connection (?:reset|refused|timed out)|operation timed out|early EOF|unexpected disconnect|remote end hung up|SSL_|gnutls/i.test(message);
}

export function restackRetryPending(
  error: { kind: string; attempts: number; detail?: string | null; headSha?: string | null },
  layer?: { state: string; headSha?: string | null },
): boolean {
  if (error.kind !== "push_failed" || restackAttemptsExhausted(error)) return false;
  if (layer && (layer.state !== "needs_restack" && layer.state !== "restacking" || layer.headSha !== error.headSha)) return false;
  if (error.detail == null) return false;
  return !/\(origin\/\S+ moved to /.test(error.detail) && pushRejectionIsRetryable(error.detail);
}

/**
 * Wire types returned by the stack list/enrich HTTP endpoints.
 *
 * `api/src/stacks.ts#loadStackDtos` is the producer. Keep this file
 * dependency-free and byte-for-byte aligned with the canonical wire contract.
 */

export const AUTO_LAND_OFF_REASONS = ["user", "archive", "watcher", "cancelled", "landed", "bounced"] as const;

export type AutoLandOffReason = (typeof AUTO_LAND_OFF_REASONS)[number];

export type StackBranchState =
  | "clean"
  | "needs_restack"
  | "restacking"
  | "conflict"
  | "merged"
  | "closed";

export type StackCiStatus =
  | "success"
  | "pending"
  | "failure"
  | "neutral"
  | "none"
  | "unknown";

export type StackReviewStatus =
  | "approved"
  | "changes_requested"
  | "reviewed"
  | "failed"
  | "none"
  | "unknown";

/**
 * `failed` is the newest Vortex `pr_reviews` row. Work paints Review failed.
 * `incomplete` is a posted verdict whose head still has unreviewed files
 * (#1947): Work paints Incomplete, never Reviewed or all clear.
 */
export type StackVortexStatus =
  | "queued"
  | "skipped"
  | "reviewing"
  | "seam_pending"
  | "all_clear"
  | "findings"
  | "throttled"
  | "failed"
  | "incomplete";

/**
 * MS-14 viewer: the one lifecycle status of the Vortex review on a PR head.
 * `pr_reviews` is the authority when a row exists for the SHA; a leftover
 * `github_webhook_jobs` row paints `queued` / `reviewing` only when no pass row
 * exists yet. `none` = never dispatched. `done` = a pass posted; the finer
 * verdict detail lives on `vortexStatus` / `agentRuns`.
 */
export type StackVortexReviewViewStatus =
  | "none"
  | "queued"
  | "reviewing"
  | "skipped"
  | "done"
  | "failed";

export type StackVortexReviewView = {
  status: StackVortexReviewViewStatus;
  /** `pr_reviews.skip_reason` for `skipped`; null when the writer recorded none. */
  skip_reason: string | null;
  /** SHA + pass identity of the attempt (#2027); null before a pass row exists. */
  pass: number | null;
  /** Head the status speaks for; null when neither table named one. */
  head_sha: string | null;
  /** In-flight sub-state while `reviewing` (fanout / synthesizing). */
  phase: string | null;
  /** Earliest live job start while `reviewing`; null when lease-only. */
  started_at: string | null;
  settled_at?: string | null;
  /** Stop control visibility: true only while a pass can actually be cancelled. */
  stoppable: boolean;
  /** Which table spoke: the authority row, a live job, a lease, or nothing. */
  source: "pr_reviews" | "github_webhook_jobs" | "lease" | "none";
};

export type StackCycloneStatus = "patching" | "awaiting_fix" | "held" | "failed";

export const CYCLONE_FIX_HELD_REASON = "fix_held";

export const CYCLONE_CI_FIX_HELD_REASON = "ci_fix_held";

export type StackCycloneHandoff = {
  headSha: string;
  reason: string;
  at: string | null;
  detail?: string | null;
};

export type StackAgentName = "vortex" | "cyclone";

/**
 * One live-or-resting agent run for a PR (#1119): a dumb projection of one
 * ledger row (webhook job / lease / review-state / pr_reviews). Two live
 * Vortex jobs on two SHAs → two runs → two chips. Carries only safe facts —
 * never job ids, holders, or error strings.
 */
export type StackAgentRun = {
  agent: StackAgentName;
  /** Agent-specific status, e.g. "reviewing" / "patching" / "all_clear". */
  status: string;
  /** Full SHA when known. UI shortens to 7. */
  sha: string | null;
  pass?: number | null;
  skipReason?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  /**
   * Vortex in-flight sub-state from pr_reviews.phase (#1189): "fanout" while
   * Core + specialists run in parallel, "synthesizing" during consolidation.
   * Only on live `reviewing` runs; unknown values fall back to plain Reviewing.
   */
  phase?: string | null;
  /**
   * Actionable finding count from the latest `pr_reviews.findings` payload
   * (#1248). Info-only notes (Continue, Decision required) are excluded.
   * Only on resting Vortex `findings` runs.
   */
  findingCount?: number | null;
  /**
   * File coverage at the posted head from `vortex_pr_review_state.file_states`
   * (#1947): files reviewed at this head over all changed files. Only on
   * resting Vortex `incomplete` runs, so the chip tooltip can say 21/32.
   */
  coverage?: { reviewed: number; total: number; unreadable?: number; unread?: string[] } | null;
  detail?: string | null;
};

export type StackAgentsBusy = {
  vortex: boolean;
  cyclone: boolean;
  headSha: string | null;
};

export const STACK_AGENT_QUEUED_STALE_MS = 15 * 60 * 1000;

export const STACK_AGENT_PATCHING_STALE_MS = 60 * 60 * 1000;

export const AUTO_RESOLVE_ENQUEUE_GRACE_MS = 2 * 60_000;

function agentShaMayBeHead(sha: string | null | undefined, head: string | null | undefined): boolean {
  const left = sha?.trim().toLowerCase();
  const right = head?.trim().toLowerCase();
  if (!left || !right) return false;
  return left.startsWith(right) || right.startsWith(left);
}

export function stalledCycloneRun(
  layer: Pick<StackLayerDto, "agentRuns">,
  nowMs: number = Date.now(),
): StackAgentRun | null {
  const patching = (layer.agentRuns ?? [])
    .filter((run) => !run.finishedAt && run.agent === "cyclone" && run.status === "patching")
    .map((run) => ({ run, startedMs: Date.parse(run.startedAt ?? "") }));
  if (!patching.length) return null;
  if (!patching.every(({ startedMs }) => Number.isFinite(startedMs) && nowMs - startedMs > STACK_AGENT_PATCHING_STALE_MS)) {
    return null;
  }
  return patching.reduce((newest, entry) => (entry.startedMs > newest.startedMs ? entry : newest)).run;
}

export function deriveStackAgentsBusy(
  layer: Pick<StackLayerDto, "headSha" | "vortexStatus" | "cycloneStatus" | "agentRuns" | "vortexReview" | "cycloneConflictPendingSince" | "cycloneCiPendingSince">,
  opts: { cycloneClaimed?: boolean; nowMs?: number } = {},
): StackAgentsBusy {
  const headSha = layer.headSha?.trim() || null;
  const nowMs = opts.nowMs ?? Date.now();
  const runs = (layer.agentRuns ?? []).filter((run) => !run.finishedAt);
  const vortexRuns = runs.filter((run) => run.agent === "vortex" && agentShaMayBeHead(run.sha, headSha));
  const queuedFresh = (run: StackAgentRun) => {
    const queuedAt = Date.parse(run.startedAt ?? "");
    return run.status === "queued" && Number.isFinite(queuedAt) && nowMs - queuedAt <= STACK_AGENT_QUEUED_STALE_MS;
  };
  const freshQueued = vortexRuns.some(queuedFresh);
  const review = layer.vortexReview;
  const reviewOnHead = !!review && agentShaMayBeHead(review.head_sha, headSha);
  const vortex = (reviewOnHead && review.status === "reviewing") ||
    vortexRuns.some((run) => run.status === "reviewing") ||
    freshQueued ||
    (layer.agentRuns === undefined && review === undefined && layer.vortexStatus === "reviewing");
  const withinGrace = (since: string | null | undefined) => {
    const sinceMs = Date.parse(since ?? "");
    return Number.isFinite(sinceMs) && nowMs - sinceMs <= AUTO_RESOLVE_ENQUEUE_GRACE_MS;
  };
  const stalled = stalledCycloneRun(layer, nowMs) !== null;
  const cyclone = (!stalled && (opts.cycloneClaimed === true || layer.cycloneStatus === "patching" ||
    runs.some((run) => run.agent === "cyclone" && run.status === "patching"))) ||
    runs.some((run) => run.agent === "cyclone" && agentShaMayBeHead(run.sha, headSha) && queuedFresh(run)) ||
    withinGrace(layer.cycloneConflictPendingSince) ||
    withinGrace(layer.cycloneCiPendingSince);
  return { vortex, cyclone, headSha };
}

export type StackLayerChecks = {
  total: number;
  success: number;
  pending: number;
  failure: number;
  failingName: string | null;
  selfHosted?: number;
  /**
   * True when the persisted `ci_checks` carries a `namedRuns` seed (enrich
   * writes it so CI webhook deliveries fold into the snapshot). Pre-seeding
   * rows are false — the webhook cannot fold into them, so the interval poll
   * must keep enriching until the first enrich seeds one (#1602). Status-only
   * layers (empty `namedRuns` over a non-empty rollup) are also false — the
   * webhook refuses to fold into an empty map, so the poll keeps enriching
   * them (#1602).
   */
  namedRunsSeeded?: boolean;
  cancelledOnly?: boolean;
  namedRunsCompleteHeadSha?: string;
  requiredChecks?: string[];
  /**
   * True when the persisted `namedRuns` carries the reserved synthetic
   * "commit status" run at a pending/failure verdict. Webhook deliveries
   * re-key by check/context name and can never advance that seed, so the
   * interval poll must keep enriching until the next enrich re-seeds it green
   * (or drops it). Absent (false) when the seed is green — folds keep that
   * layer fresh (#1602).
   */
  combinedStatusSeeded?: boolean;
};

/** Closing / Development-sidebar issue. Cap 3 on the wire. */
export type StackLinkedIssue = {
  number: number;
  title: string | null;
};

/** Cyclone merge-conflict specialist resolution for this PR (#973). */
export type StackLayerConflictResolution = {
  resolvedAt: string;
  /** Branch the conflicts were resolved against (stacks parent or GitHub base). */
  baseBranch: string | null;
  /** Conflicted paths the specialist resolved; the writer caps the list. */
  files: string[];
  /** Head commit of the pushed resolution, when known. */
  headSha: string | null;
  /**
   * Chat dispatch that triggered the run (#973). Traces a mark to the job that
   * pushed it; null when the row predates dispatch tracing (or had no job).
   */
  dispatchId: string | null;
};

export type StackLayerCiFixStatus = "verified" | "unverified" | "no_changes" | "held" | "failed";

export type StackLayerCiFixCheck = "passed" | "failed" | "did_not_run" | "pending";

export type StackLayerCiFix = {
  status: StackLayerCiFixStatus;
  failingCheck: string | null;
  resultSha: string | null;
  reason: string | null;
  at: string;
  checkOnResult?: StackLayerCiFixCheck;
};

export type StackLayerDto = {
  branch: string;
  parentBranch: string | null;
  prNumber: number;
  /** Persisted PR timing and diff snapshots from pr_stats. */
  openedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number | null;
  deletions: number | null;
  openAdditions: number | null;
  openDeletions: number | null;
  position: number;
  state: StackBranchState;
  title: string | null;
  htmlUrl: string | null;
  ciStatus: StackCiStatus;
  reviewStatus: StackReviewStatus;
  checks: StackLayerChecks | null;
  /** null on the fast list or when no Vortex/seam signal exists. */
  vortexStatus: StackVortexStatus | null;
  /** null on the fast list or when no Cyclone signal exists. */
  cycloneStatus: StackCycloneStatus | null;
  /**
   * Ledger-backed agent runs, one per live row (#1119). Fast list and enrich
   * both paint this from our tables only — never GitHub. The per-agent status
   * fields above stay as a rollup of the newest run for older clients.
   * Undefined = producer predates runs (clients fall back to the rollup).
   */
  agentRuns?: StackAgentRun[];
  /**
   * MS-14 viewer output for this layer's head. Every surface renders the
   * lifecycle status from here; `vortexStatus` / `agentRuns` only add verdict
   * detail once it says `done`. Undefined = producer predates the viewer.
   */
  vortexReview?: StackVortexReviewView;
  agentsBusy?: StackAgentsBusy | null;
  cycloneHandoff?: StackCycloneHandoff | null;
  cycloneConflictHandoff?: StackCycloneHandoff | null;
  cycloneConflictPendingSince?: string | null;
  cycloneCiHandoff?: StackCycloneHandoff | null;
  cycloneCiPendingSince?: string | null;
  cycloneFindingsTakenAtHead?: boolean;
  conflictDetail: string | null;
  restackError?: RestackError | null;
  lastRestackedSha: string | null;
  /** GitHub PR mergeability from enrich; null when unknown. */
  mergeable: boolean | null;
  /** GitHub REST mergeable_state; null when unknown. */
  mergeableState: string | null;
  /** Most recently observed PR head SHA. */
  headSha?: string | null;
  /** Head SHA that produced mergeable / mergeableState. */
  mergeableHeadSha?: string | null;
  mergeabilityError?: string | null;
  staleBaseMergeable?: boolean;
  /** GitHub PR draft flag from enrich; the auto-land watcher never enqueues a draft. */
  draft?: boolean | null;
  /**
   * Vortex-style linked issues (keywords + Development sidebar), cap 3.
   * null until first enrich finds any; kept on merged unit members (unlike CI).
   */
  linkedIssues?: StackLinkedIssue[] | null;
  /**
   * Specialist lanes Vortex launched on this PR (smart router / Manual).
   * Fast list and enrich both fill from vortex_pr_review_state (#896 / #915).
   * Durable after merge — terminal layers keep the last run so Work can grey
   * the marks on a done-growing unit member instead of dropping them (#1021).
   */
  specialistsRun?: string[] | null;
  /** Published invocation count per specialist lane. Frontend paint follows separately. */
  specialistRunCounts?: Record<string, number> | null;
  /** Number of published reviews Core participated in for this PR. */
  coreRuns?: number | null;
  /**
   * Cyclone's merge-conflict specialist resolved this PR (#973). Fast list and
   * enrich both paint from cyclone_conflict_resolutions; null on terminal
   * layers and when the specialist never ran.
   */
  conflictResolution?: StackLayerConflictResolution | null;
  ciFix?: StackLayerCiFix | null;
};

export type StackUnitMemberDto = {
  prNumber: number;
  /** Persisted PR timing and diff snapshots from pr_stats. */
  openedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number | null;
  deletions: number | null;
  openAdditions: number | null;
  openDeletions: number | null;
  branch: string;
  position: number;
  seamState: string;
  seamReviewedSha: string | null;
  promotedHeadSha: string | null;
  promotedAt: string;
  /**
   * GitHub PR title snapshotted at promote / enrich (#965).
   * Survives stack_branches dropping the open-chain row. null until first write.
   */
  title?: string | null;
  /**
   * Linked issues snapshotted onto the member at promote / enrich (#936).
   * Survives stack_branches dropping the open-chain row. null until first write.
   */
  linkedIssues?: StackLinkedIssue[] | null;
  /**
   * Vortex specialist lanes that ran on this PR (#1021). Painted from
   * vortex_pr_review_state on the fast list — the open layer is gone after
   * promote, so the member must carry the marks for the greyed-out row.
   */
  specialistsRun?: string[] | null;
  /** Published invocation count per specialist lane. */
  specialistRunCounts?: Record<string, number> | null;
  /** Number of published reviews Core participated in for this PR. */
  coreRuns?: number | null;
};

export type StackUnitDto = {
  id: string;
  uNumber: number;
  state: string;
  branch: string;
  landTarget: string;
  members: StackUnitMemberDto[];
  landPrNumber: number | null;
  landingBlockReason: string | null;
  /**
   * Land-PR chrome. Fast list hydrates last-known CI/title/mergeable/issues from
   * `review_units` (#878 / #892). Enrich
   * refreshes GitHub and writes back. Null when the land PR is an open stack
   * layer (chips live on `layers`) or the unit has no land PR.
   */
  landPr: StackLayerDto | null;
};

export type CycloneOwnerMatch = "same" | "different" | "none" | "lookup_failed";

export type CyclonePatchOffReason =
  | "stack_auto_patch_off"
  | "repo_auto_patch_off"
  | "repo_setting_unavailable"
  | "account_auto_patch_off"
  | "cyclone_not_connected";

export type VortexReviewOffReason = "stack_auto_review_off" | "repo_auto_review_off" | "account_auto_review_off";

export type CycloneConflictOffReason = "stack_auto_resolve_off" | "account_auto_resolve_off" | "cyclone_not_connected";

export type CycloneCiOffReason = "stack_auto_fix_ci_off" | "account_auto_fix_ci_off" | "cyclone_not_connected";

export type StackDto = {
  id: string;
  owner: string;
  repo: string;
  trunkBranch: string;
  /** Real trunk the review unit eventually lands into. */
  landTarget: string;
  /**
   * Dashboard-only archive (#963): set hides the stack from the active Work
   * list; GitHub PRs stay open. Only PATCH /stacks/:id toggles it.
   */
  archivedAt: string | null;
  /**
   * Auto land (#1511): enqueue this unit-less single-PR stack when eligible.
   * Missing on older payloads is off.
   */
  autoEnqueueWhenReady?: boolean;
  autoLandOff?: { reason: AutoLandOffReason; entryId: string | null; at: string } | null;
  /**
   * Auto land Settling certificate. The stacks watcher publishes the identity
   * of the settle clock it actually started (action, exact PR and head, server
   * start time) and clears it when that clock is consumed or invalidated.
   * Absent (older payloads) or `null` means no certified settle: paint nothing.
   * Remaining time derives from `startedAt`; a refresh never restarts it.
   * Partial or invalid server rows map to `null`, never to a guessed value.
   */
  autoEnqueueSettle?: {
    action: "ready" | "promote" | "mergeability";
    prNumber: number;
    headSha: string;
    /** ISO timestamp of the watcher's clock start. */
    startedAt: string;
    windowSeconds?: number;
  } | null;
  autoLandWait?: {
    reason: string;
    prNumber: number | null;
    headSha: string | null;
    since: string;
    attempts: number | null;
    detail: string | null;
  } | null;
  /**
   * Per-stack Vortex auto-review override. `null` (or missing) follows the
   * repository setting and then the account `auto_review_enabled` flag; a
   * boolean wins in both directions.
   */
  autoReviewOverride?: boolean | null;
  /**
   * Per-stack Cyclone auto-patch override. `null` (or missing) follows the
   * repository setting and then the account `auto_patch_enabled` flag; a
   * boolean wins in both directions.
   */
  autoPatchOverride?: boolean | null;
  autoResolveConflictsOverride?: boolean | null;
  autoFixCiOverride?: boolean | null;
  /**
   * Bearer / stack-row user. Cyclone apply follows this user's auto-patch
   * policy and credits for an adopted stack (HOUSE-1), even when
   * `cycloneInstallUserId` is a different Mergestorm account on a shared repo
   * (LOOP-5).
   */
  keyUserId?: string;
  /**
   * Cyclone GitHub App install user for this owner/repo, when resolved. Its
   * installation clones and pushes; it does not decide auto-patch for another
   * user's stack.
   */
  cycloneInstallUserId?: string | null;
  /**
   * `same`: the only Cyclone install user is the key user.
   * `different`: a Cyclone install user is not the key user (or more than one).
   * `none`: no Cyclone install monitors this repo.
   * `lookup_failed`: the comparison could not be loaded. Fail closed.
   */
  cycloneOwnerMatch?: CycloneOwnerMatch;
  cyclonePatchOff?: CyclonePatchOffReason;
  /**
   * Which level turned Auto review off for this stack: its own override, the
   * repository setting, or the account. Absent while Auto review is on.
   */
  vortexReviewOff?: VortexReviewOffReason;
  cycloneConflictOff?: CycloneConflictOffReason;
  cycloneCiOff?: CycloneCiOffReason;
  infrastructureInstallUserId?: string | null;
  infrastructureOwnerMatch?: CycloneOwnerMatch;
  layers: StackLayerDto[];
  /** Present when a review-unit row exists for this stack. */
  unit?: StackUnitDto;
};

export type MergeQueueEntryState =
  | "queued"
  | "running"
  | "waiting"
  | "landed"
  | "bounced"
  | "cancelled";

export type MergeQueueEnqueuedBy = "human" | "agent";

export type MergeQueueEnqueuedVia = "dashboard" | "cli" | "chat" | "api" | "mcp";

export type MergeQueueBounceKind =
  | "ci_failure"
  | "ci_timeout"
  | "head_moved"
  | "seam_findings"
  | "restack_conflict"
  | "pr_draft"
  | "must_consolidate"
  | "merge_failed"
  | "gh_error"
  | "vortex_review";

/** Every bounce kind understood by the shared contract. */
export const MERGE_QUEUE_BOUNCE_KINDS = [
  "ci_failure",
  "ci_timeout",
  "head_moved",
  "seam_findings",
  "restack_conflict",
  "pr_draft",
  "must_consolidate",
  "merge_failed",
  "gh_error",
  "vortex_review",
] as const satisfies readonly MergeQueueBounceKind[];

export const BOUNCE_KIND_LABELS: Readonly<Record<MergeQueueBounceKind, string>> = {
  ci_failure: "CI failed",
  ci_timeout: "CI timed out",
  head_moved: "head moved",
  seam_findings: "seam review findings",
  restack_conflict: "restack conflict",
  pr_draft: "draft PR",
  must_consolidate: "needs promote",
  merge_failed: "merge failed",
  gh_error: "GitHub error",
  vortex_review: "Vortex review",
};

export const AUTO_LAND_WAIT_WORDS: Readonly<Record<string, string>> = {
  mergeability_unknown: "GitHub has not said whether this PR can merge into its base",
  members_remaining: "a PR that is not a layer of this stack is still open on the stack branch",
  stack_dirty: "this layer is not clean (it has a conflict or needs a restack)",
  must_consolidate: "this PR's base is not the stack's land target, and the stack has no review unit to promote it into",
  missing_head: "GitHub returned no head commit for this PR",
  pr_draft: "this PR is a draft",
  trunk_in_land_target_without_land_pr: "the stack's commits are already in the land target, but no merged land PR was found",
  land_pr_push_unreviewed: "someone other than Stacks pushed to the stack trunk, and the land PR has no clean Vortex review at that push or at its head",
  land_pr_head_unexplained: "GitHub's activity list for the stack trunk does not show the push that made the land PR head",
  conflict_unchanged: "the merge queue bounced this PR for a conflict, and neither the PR nor its base has changed since",
  land_pr_unavailable: "the land PR cannot be opened or found",
  github_unreadable: "Mergestorm cannot read this PR from GitHub",
  land_gate_failed: "the check before landing keeps failing with an error",
  readiness_check_failed: "the readiness check for this PR keeps failing with an error",
  layer_without_pr: "a layer of this stack has no pull request",
  parked_base: "this PR's base is a parked branch (mg-park-*) and has not been moved back",
  pr_not_open: "GitHub shows this PR merged or closed, but the stack still lists it as open",
  stack_without_unit: "the stack has more than one open layer but no review unit to promote them into",
  ci_error: "CI reported an error on this head",
  ci_unknown: "CI on this head is in a state Mergestorm cannot read",
  ci_missing: "no CI run exists for this head",
  cyclone_running: "Mergestorm counts a Cyclone run as still open on this head (a lease or an unfinished Cyclone check)",
  pr_not_mergeable: "GitHub or Mergestorm's merge check says this PR does not merge cleanly into its base",
  layer_conflict: "this layer is marked as conflicting with its base",
  retarget_failed: "moving this PR onto the stack branch failed at this head",
  members_unreadable: "Mergestorm cannot read the review unit's promoted layers",
  land_pr_head_moved: "the land PR's head moved after the land check passed",
  missing_base: "GitHub returned no base commit for this PR",
  unit_not_live: "the stack's review unit has landed or been abandoned, but a layer is still open",
  layer_closed: "a layer was closed without merging, and Auto land waits for it to be reopened",
  not_ready: "the readiness check says this PR is not ready and gives no reason",
  seam_pending: "the integration review of this layer on the stack branch has not started",
  seam_reviewing: "the integration review of this layer on the stack branch is running",
  seam_pending_rereview: "the integration review of this layer on the stack branch waits for a re-review",
  seam_findings: "the integration review of this layer on the stack branch left findings that a patch or a dismiss must clear",
  seam_failed: "the integration review of this layer on the stack branch failed",
};

export function autoLandWaitWords(reason: string): string {
  return AUTO_LAND_WAIT_WORDS[reason] ?? reason.replaceAll("_", " ");
}

export function mergeQueueBounceLabel(entry: MergeQueueEntryDto): string {
  const detail = entry.bounceDetail;
  const kindLabel = detail ? BOUNCE_KIND_LABELS[detail.kind] : undefined;
  if (kindLabel) {
    const specifics =
      detail?.failingCheck ??
      detail?.conflictBranch ??
      (detail?.conflictPaths?.length ? detail.conflictPaths.join(", ") : null) ??
      detail?.message ??
      (detail?.prNumber != null ? `PR #${detail.prNumber}` : null);
    const withPrNumbers = detail?.batch?.withPrNumbers ?? [];
    const batch = withPrNumbers.length
      ? ` in a red batch with ${withPrNumbers.map((prNumber) => `#${prNumber}`).join(", ")}`
      : "";
    return specifics ? `${kindLabel} — ${specifics}${batch}` : `${kindLabel}${batch}`;
  }
  return entry.bounceReason?.trim() || "bounced";
}

/** Structured bounce handoff — enough for the bar chip and the chat quote. */
export type MergeQueueBounceDetail = {
  kind: MergeQueueBounceKind;
  prNumber?: number;
  headSha?: string;
  failingCheck?: string;
  conflictBranch?: string;
  conflictDetail?: string;
  conflictPaths?: string[];
  baseBranch?: string;
  baseSha?: string;
  message?: string;
  warning?: string;
  batch?: MergeQueueBounceBatch;
};

export type MergeQueueBounceBatch = {
  id: string;
  withPrNumbers: number[];
};

export type MergeQueueBatchState =
  | "verifying"
  | "landing"
  | "landed"
  | "stopped"
  | "bounced"
  | "abandoned";

export type MergeQueueBatchCiCheckState = "passed" | "skipped" | "cancelled" | "failed" | "running" | "queued";

export type MergeQueueBatchCiCheckDto = {
  name: string;
  state: MergeQueueBatchCiCheckState;
  startedAt: string | null;
  completedAt: string | null;
};

export type MergeQueueBatchCiDto = {
  sha: string;
  observedAt: string;
  checks: MergeQueueBatchCiCheckDto[];
};

export type MergeQueueEntryBatchDto = {
  id: string;
  position: number;
  size: number;
  state: MergeQueueBatchState;
  landedCount: number;
  ci?: MergeQueueBatchCiDto | null;
};

export type MergeQueueAheadDto = {
  stackId: string | null;
  state: "running" | "waiting";
  claimedAt: string | null;
  waitReason: string | null;
};

export type MergeQueueRepoQueueDto = {
  queuedAhead: number;
  progressAt: string | null;
};

export type MergeQueueEntryDto = {
  id: string;
  stackId: string;
  owner: string;
  repo: string;
  state: MergeQueueEntryState;
  /** 1-based FIFO among this user's live entries; `0` on bounced history rows (MQ-7). */
  position: number;
  waitReason: string | null;
  bounceReason: string | null;
  bounceDetail: MergeQueueBounceDetail | null;
  enqueuedBy: MergeQueueEnqueuedBy;
  enqueuedVia: MergeQueueEnqueuedVia;
  enqueuedAt: string;
  attempts: number;
  landedPrNumbers: number[];
  /** Combined PR head the queue verified. Null until the worker records it. */
  verifyHeadSha: string | null;
  /** Target tip included in the verified PR head. Null until recorded. */
  verifyBaseSha: string | null;
  cancelRequestedAt?: string | null;
  batch?: MergeQueueEntryBatchDto | null;
  ci?: MergeQueueBatchCiDto | null;
  finishedAt: string | null;
  claimedAt?: string | null;
  aheadInRepo?: MergeQueueAheadDto | null;
  repoQueue?: MergeQueueRepoQueueDto | null;
};
