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
  queueHead?: StackQueueHead | null;
};

export type StackQueueHeadHold = "verifying" | "building" | "landing";

export type StackQueueHead = {
  headSha: string;
  hold: StackQueueHeadHold;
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

export type VortexReviewOffReason =
  | "vortex_not_connected"
  | "stack_auto_review_off"
  | "repo_auto_review_off"
  | "account_auto_review_off";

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
  autoLandDecidedAt?: string | null;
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
  queueTakesUnreviewed?: true;
  autoLandIgnoredBots?: boolean;
  cycloneConflictOff?: CycloneConflictOffReason;
  cycloneCiOff?: CycloneCiOffReason;
  infrastructureInstallUserId?: string | null;
  infrastructureOwnerMatch?: CycloneOwnerMatch;
  layers: StackLayerDto[];
  /** Present when a review-unit row exists for this stack. */
  unit?: StackUnitDto;
  verdict?: StackVerdict | null;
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

const WORKFLOW_APPROVAL_WORDS = "GitHub waits for an approval before it runs";
export const saysWorkflowApproval = (text: string | null | undefined): boolean => text?.startsWith(WORKFLOW_APPROVAL_WORDS) === true;

export type AutoLandWaitEscalation = "now" | "ci_pending" | "ci_cancelled" | "vortex" | "attempts" | "ci_unreadable" | "aged";

export type AutoLandWaitRow = { words: string; mover: StackVerdictMover; escalation: AutoLandWaitEscalation };

export const AUTO_LAND_WAITS = {
  mergeability_unknown: { words: "GitHub has not said whether this PR can merge into its base", mover: "github", escalation: "aged" },
  members_remaining: { words: "a PR that is not a layer of this stack is still open on the stack branch", mover: "person", escalation: "now" },
  stack_dirty: { words: "this layer is not clean (it has a conflict or needs a restack)", mover: "person", escalation: "aged" },
  must_consolidate: { words: "this PR's base is not the stack's land target, and the stack has no review unit to promote it into", mover: "person", escalation: "aged" },
  missing_head: { words: "GitHub returned no head commit for this PR", mover: "github", escalation: "aged" },
  pr_draft: { words: "this PR is a draft", mover: "person", escalation: "aged" },
  trunk_in_land_target_without_land_pr: { words: "the stack's commits are already in the land target, but no merged land PR was found", mover: "person", escalation: "aged" },
  land_pr_push_unreviewed: { words: "someone other than Stacks pushed to the stack trunk, and the land PR has no clean Vortex review at that push or at its head", mover: "vortex", escalation: "aged" },
  land_pr_head_unexplained: { words: "GitHub's activity list for the stack trunk does not show the push that made the land PR head", mover: "github", escalation: "aged" },
  conflict_unchanged: { words: "the merge queue bounced this PR for a conflict, and neither the PR nor its base has changed since", mover: "person", escalation: "aged" },
  land_pr_closed: { words: "the land PR was closed without merging, and Auto land waits for someone to open it again or for a push to the stack branch", mover: "person", escalation: "aged" },
  bot_pr_untested: { words: "no check has passed on this head, and Vortex does not review this bot's pull requests", mover: "ci", escalation: "aged" },
  bot_pr_push_unreviewed: { words: "someone other than the bot pushed to this PR's branch, and Vortex has not reviewed it", mover: "person", escalation: "aged" },
  github_approval_missing: { words: "GitHub requires an approving review before this PR can merge into its base", mover: "person", escalation: "aged" },
  github_changes_requested: { words: "a reviewer asked for changes on GitHub, and the PR's base requires an approving review", mover: "person", escalation: "aged" },
  land_pr_unavailable: { words: "the land PR cannot be opened or found", mover: "person", escalation: "aged" },
  github_unreadable: { words: "Mergestorm cannot read this PR from GitHub", mover: "github", escalation: "aged" },
  land_gate_failed: { words: "the check before landing keeps failing with an error", mover: "auto_land", escalation: "aged" },
  readiness_check_failed: { words: "the readiness check for this PR keeps failing with an error", mover: "auto_land", escalation: "aged" },
  layer_without_pr: { words: "a layer of this stack has no pull request", mover: "person", escalation: "aged" },
  parked_base: { words: "this PR's base is a parked branch (mg-park-*) and has not been moved back", mover: "auto_land", escalation: "aged" },
  pr_not_open: { words: "GitHub shows this PR merged or closed, but the stack still lists it as open", mover: "auto_land", escalation: "aged" },
  stack_without_unit: { words: "the stack has more than one open layer but no review unit to promote them into", mover: "person", escalation: "aged" },
  ci_error: { words: "CI reported an error on this head", mover: "person", escalation: "aged" },
  ci_unknown: { words: "CI on this head is in a state Mergestorm cannot read", mover: "ci", escalation: "aged" },
  ci_missing: { words: "no CI run exists for this head", mover: "ci", escalation: "aged" },
  ci_needs_approval: { words: `${WORKFLOW_APPROVAL_WORDS} the workflows of this pull request: somebody with write access has to press "Approve workflows to run" on it, and no commit helps`, mover: "person", escalation: "now" },
  ci_none: { words: "no CI check has reported on this head", mover: "ci", escalation: "aged" },
  ci_neutral: { words: "CI on this head finished without a passing check", mover: "ci", escalation: "aged" },
  cyclone_running: { words: "Mergestorm counts a Cyclone run as still open on this head (a lease or an unfinished Cyclone check)", mover: "cyclone", escalation: "aged" },
  pr_not_mergeable: { words: "GitHub or Mergestorm's merge check says this PR does not merge cleanly into its base", mover: "person", escalation: "aged" },
  layer_conflict: { words: "this layer is marked as conflicting with its base", mover: "person", escalation: "aged" },
  retarget_failed: { words: "moving this PR onto the stack branch failed at this head", mover: "auto_land", escalation: "aged" },
  members_unreadable: { words: "Mergestorm cannot read the review unit's promoted layers", mover: "auto_land", escalation: "aged" },
  land_pr_head_moved: { words: "the land PR's head moved after the land check passed", mover: "auto_land", escalation: "aged" },
  missing_base: { words: "GitHub returned no base commit for this PR", mover: "github", escalation: "aged" },
  unit_not_live: { words: "the stack's review unit has landed or been abandoned, but a layer is still open", mover: "person", escalation: "aged" },
  layer_closed: { words: "a layer was closed without merging, and Auto land waits for it to be reopened", mover: "person", escalation: "aged" },
  not_ready: { words: "the readiness check says this PR is not ready and gives no reason", mover: "auto_land", escalation: "aged" },
  seam_pending: { words: "the integration review of this layer on the stack branch has not started", mover: "vortex", escalation: "aged" },
  seam_reviewing: { words: "the integration review of this layer on the stack branch is running", mover: "vortex", escalation: "aged" },
  seam_pending_rereview: { words: "the integration review of this layer on the stack branch waits for a re-review", mover: "vortex", escalation: "aged" },
  seam_findings: { words: "the integration review of this layer on the stack branch left findings that a patch or a dismiss must clear", mover: "cyclone", escalation: "aged" },
  seam_failed: { words: "the integration review of this layer on the stack branch failed", mover: "person", escalation: "aged" },
  ci_failure: { words: "a check on this head failed", mover: "person", escalation: "now" },
  ci_billing_blocked: { words: "GitHub did not start the checks on this head because of a billing problem: the GitHub billing owner has to check payments and the Actions spending limit, and then the failed checks have to run again", mover: "person", escalation: "now" },
  ci_pending: { words: "a check on this head has not finished", mover: "ci", escalation: "ci_pending" },
  ci_cancelled: { words: "a check on this head was cancelled and has not run again", mover: "person", escalation: "ci_cancelled" },
  vortex_not_green: { words: "this head has no approving Vortex review", mover: "vortex", escalation: "vortex" },
  promote_merge_failed: { words: "merging this layer into the stack branch failed", mover: "auto_land", escalation: "attempts" },
  check_runs_unreadable: { words: "Mergestorm cannot read the check runs on this head", mover: "github", escalation: "ci_unreadable" },
  commit_statuses_unreadable: { words: "Mergestorm cannot read the commit statuses on this head", mover: "github", escalation: "ci_unreadable" },
  ci_unreadable: { words: "Mergestorm cannot read the check runs and commit statuses on this head", mover: "github", escalation: "ci_unreadable" },
  unit_abandoned: { words: "the stack's review unit was abandoned and a layer is still open", mover: "person", escalation: "aged" },
  db_write_failed: { words: "Mergestorm could not save the result of the check before landing", mover: "auto_land", escalation: "aged" },
  no_commits_between: { words: "the stack branch has no commits the land target lacks, and its head cannot be read", mover: "auto_land", escalation: "aged" },
  undeclared: { words: "Auto land waits for a reason this version does not name", mover: "auto_land", escalation: "aged" },
} as const satisfies Record<string, AutoLandWaitRow>;

export type AutoLandWaitReason = keyof typeof AUTO_LAND_WAITS;

export type AutoLandWaitReasonOf<E extends AutoLandWaitEscalation> = {
  [K in AutoLandWaitReason]: (typeof AUTO_LAND_WAITS)[K]["escalation"] extends E ? K : never;
}[AutoLandWaitReason];

export function isAutoLandWaitReason(reason: string): reason is AutoLandWaitReason {
  return Object.hasOwn(AUTO_LAND_WAITS, reason);
}

export function autoLandWaitRow(reason: string): AutoLandWaitRow {
  return isAutoLandWaitReason(reason)
    ? AUTO_LAND_WAITS[reason]
    : { ...AUTO_LAND_WAITS.undeclared, words: reason.replaceAll("_", " ") };
}

function autoLandWaitColumn<K extends keyof AutoLandWaitRow>(column: K): Readonly<Record<string, AutoLandWaitRow[K]>> {
  return Object.fromEntries(
    Object.entries(AUTO_LAND_WAITS as Record<string, AutoLandWaitRow>).map(([reason, row]) => [reason, row[column]]),
  );
}

export const AUTO_LAND_WAIT_WORDS: Readonly<Record<string, string>> = autoLandWaitColumn("words");

export const AUTO_LAND_WAIT_MOVERS: Readonly<Record<string, StackVerdictMover>> = autoLandWaitColumn("mover");

export function autoLandWaitMover(reason: string): StackVerdictMover {
  return autoLandWaitRow(reason).mover;
}

export function autoLandWaitWords(reason: string): string {
  return autoLandWaitRow(reason).words;
}

export const MERGE_QUEUE_NEXT_BATCH_NOTE = "waits for the next batch: ";

function utcMinute(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function mergeQueuePauseNote(pause: MergeQueuePauseDto): string {
  const by = pause.pausedBy ? ` by ${pause.pausedBy}` : "";
  const until = pause.resumesAt ? utcMinute(pause.resumesAt) : "someone resumes it";
  return `Merge queue paused${by} since ${utcMinute(pause.pausedAt)}, until ${until}${pause.reason ? `: ${pause.reason}` : ""}`;
}

export function mergeQueueWaitNote(entry: Pick<MergeQueueEntryDto, "waitReason" | "alone" | "pause">): string | null {
  if (entry.pause) return mergeQueuePauseNote(entry.pause);
  const note = entry.waitReason?.trim() || null;
  return entry.alone && note?.startsWith("held out of batches:") ? null : note;
}

function bounceBatchWords(batch: MergeQueueBounceBatch | undefined): string {
  const others = (batch?.withPrNumbers ?? []).map((prNumber) => `#${prNumber}`).join(", ");
  const withOthers = others ? ` with ${others}` : "";
  if (batch?.passedUrl) return ` in a merge queue batch${withOthers}, passed without this PR`;
  return others ? ` in a red batch${withOthers}` : "";
}

export function mergeQueueBounceLabel(entry: MergeQueueEntryDto): string {
  const detail = entry.bounceDetail;
  if (detail?.message && saysWorkflowApproval(detail.message)) return detail.message;
  const kindLabel = detail ? BOUNCE_KIND_LABELS[detail.kind] : undefined;
  if (kindLabel) {
    const specifics =
      detail?.failingCheck ??
      detail?.conflictBranch ??
      (detail?.conflictPaths?.length ? detail.conflictPaths.join(", ") : null) ??
      detail?.message ??
      (detail?.prNumber != null ? `PR #${detail.prNumber}` : null);
    const batch = bounceBatchWords(detail?.batch);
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
  failedUrl?: string;
  passedUrl?: string;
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

export type MergeQueueStewardessDto = {
  text: string;
  at: string;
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

export type MergeQueueLandingTimeDto = {
  medianSeconds: number;
  p90Seconds: number;
  landings: number;
};

export type MergeQueueAloneDto = {
  kind: string;
  text: string;
};

export type MergeQueuePauseDto = {
  pausedAt: string;
  resumesAt: string | null;
  reason: string | null;
  pausedBy: string | null;
};

export type MergeQueueRepoPauseDto = MergeQueuePauseDto & { owner: string; repo: string };

export type MergeQueueEntryDto = {
  id: string;
  stackId: string;
  owner: string;
  repo: string;
  state: MergeQueueEntryState;
  /** 1-based place in the queue of the entry's repository, `1` for every entry being tested or landed; `0` once it is finished. */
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
  stewardess?: MergeQueueStewardessDto | null;
  aheadInRepo?: MergeQueueAheadDto | null;
  repoQueue?: MergeQueueRepoQueueDto | null;
  landingTime?: MergeQueueLandingTimeDto | null;
  alone?: MergeQueueAloneDto | null;
  movedToFront?: boolean;
  pause?: MergeQueuePauseDto | null;
  pauseEndedAt?: string | null;
};

export type StackBlocker = {
  prNumber: number;
  headSha: string | null;
  blocker: string;
  bounceKind: string | null;
};

export type StackAgentBusy = {
  prNumber: number;
  headSha: string | null;
  agent: "vortex" | "cyclone";
  blocker: string;
};

export type StackBusyAgent = StackAgentBusy["agent"];

export type StackHeldBlocker = StackBlocker & {
  actAfter: "agents_idle";
  waitingOn: StackBusyAgent[];
};

export type StackLayerAgents = {
  prNumber: number;
  headSha: string | null;
  vortexStatus: StackLayerDto["vortexStatus"];
  cycloneStatus: StackLayerDto["cycloneStatus"];
  vortexReview: { status: string; headSha: string | null; pass: number | null } | null;
  busy: { vortex: boolean; cyclone: boolean };
};

export type StackRepairHint =
  | {
    kind: "restack_conflict" | "merge_conflict";
    prNumber: number;
    headSha: string | null;
    branch: string;
    liveParent: string | null;
    files: string[];
    steps: string;
    note?: string;
  }
  | {
    kind: "ci_failure";
    prNumber: number;
    headSha: string | null;
    branch: string;
    failingCheck: string | null;
    steps: string;
    note?: string;
  }
  | {
    kind: "vortex_findings";
    prNumber: number;
    headSha: string | null;
    branch: string;
    handoff: string | null;
    findings: string;
    steps: string;
  }
  | {
    kind: "unit_abandoned";
    prNumber: number;
    headSha: string | null;
    branch: string;
    steps: string;
  }
  | {
    kind: "restack_failed";
    prNumber: number;
    headSha: string | null;
    branch: string;
    liveParent: string | null;
    restackKind: string;
    steps: string;
  }
  | {
    kind: "seam_review_stuck";
    prNumber: number;
    headSha: string | null;
    branch: string;
    seamState: string;
    steps: string;
  }
  | {
    kind: "auto_land_off";
    prNumber: number;
    headSha: string | null;
    branch: string;
    bounceKind: string;
    steps: string;
  }
  | {
    kind: "auto_land_switched_off";
    prNumber: number;
    headSha: string | null;
    branch: string;
    offReason: AutoLandOffReason;
    steps: string;
  }
  | {
    kind: "ci_pending" | "vortex_not_green";
    prNumber: number;
    headSha: string | null;
    branch: string;
    since: string;
    steps: string;
  }
  | {
    kind: "ci_unreadable" | "auto_land_waiting";
    prNumber: number;
    headSha: string | null;
    branch: string;
    since: string;
    reason: string;
    steps: string;
  }
  | {
    kind: "cyclone_stalled";
    prNumber: number;
    headSha: string | null;
    branch: string;
    runSha: string | null;
    since: string | null;
    steps: string;
  }
  | {
    kind: "queue_stalled";
    prNumber: number;
    headSha: string | null;
    branch: string;
    since: string | null;
    waitReason: string | null;
    steps: string;
  }
  | {
    kind: "members_remaining" | "vortex_failed";
    prNumber: number;
    headSha: string | null;
    branch: string;
    detail: string | null;
    steps: string;
  }
  | {
    kind: "land_pr_unavailable" | "land_pr_closed";
    prNumber: number;
    headSha: string | null;
    branch: string;
    detail: string | null;
    steps: string;
  }
  | {
    kind: "vortex_skipped";
    prNumber: number;
    headSha: string | null;
    branch: string;
    skipReason: string;
    autoLandIgnoredBots?: boolean;
    steps: string;
  }
  | {
    kind: "promote_failed";
    prNumber: number;
    headSha: string | null;
    branch: string;
    attempts: number;
    message: string | null;
    steps: string;
  };

export type StackLandGatePending = {
  prNumber: number;
  headSha: string | null;
  reason: string;
};

export type StackQueueWait = {
  prNumber: number;
  headSha: string | null;
  text: string;
  since: string | null;
  waitReason: string | null;
};

export const STACK_VERDICT_SCHEMA = "mergestorm.stack_verdict/v1" as const;

export type StackVerdictState = "progressing" | "waiting" | "attention" | "landed" | "gone";

export type StackVerdictMover = "vortex" | "cyclone" | "auto_land" | "queue" | "ci" | "github" | "person";

export type StackVerdictCursor = {
  bounceId?: string | null;
  afterFinishedAt?: string | null;
  ciFailureSeen?: string | null;
  ciPendingSeenAt?: string | null;
  queueStalledSeenAt?: string | null;
};

export type StackVerdictDetail = {
  issues: StackBlocker[];
  currentCandidate: { prNumber: number; headSha: string | null } | null;
  busy: StackAgentBusy[];
  waitingOn: StackBusyAgent[];
  agents: StackLayerAgents | null;
  landGatePending: StackLandGatePending | null;
  queueWait: StackQueueWait | null;
};

export type StackVerdict = {
  schema: typeof STACK_VERDICT_SCHEMA;
  decidedAt: string;
  state: StackVerdictState;
  reason: string | null;
  nextMover: StackVerdictMover | null;
  escalatesAt: string | null;
  actAfter: StackHeldBlocker["actAfter"] | null;
  key: string;
  prNumber: number | null;
  headSha: string | null;
  blocker: string | null;
  bounceKind: string | null;
  repair: StackRepairHint | null;
  detail: StackVerdictDetail;
  cursor: StackVerdictCursor;
};
