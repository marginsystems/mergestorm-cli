/**
 * Stable machine codes for CommandError control flow.
 * UX copy in `message` may change freely; match on `code`, never on message text.
 */
export type CommandErrorCode =
  | "auth_invalid"
  | "api_timeout"
  | "not_a_repo"
  | "not_found"
  | "missing_api_key"
  | "registered_parent"
  | "implicit_stack"
  | "usage"
  | "review_quota"
  | "review_failed"
  | "review_timeout"
  | "issue_review_stalled"
  | "rate_limited"
  | "cyclone_not_installed"
  | "pr_merged"
  | "pr_closed"
  | "not_stacked"
  | "draft"
  | "reserved_branch"
  | "supabase_unconfigured"
  | "cyclone_not_connected"
  | "account_limit"
  | "surge_other_account"
  | "cyclone_permission_missing"
  | "busy"
  | "adopt_failed"
  | "github_unreadable"
  | "stack_attention"
  | "head_changed"
  | "base_changed"
  | "tree_mismatch"
  | "protected_branch"
  | "payload_too_large"
  | "unsupported_publication"
  | "publication_failed"
  | "git_failed"
  | "unknown_label"
  | "invalid_input"
  | "memory_off"
  | "memory_full"
  | "memory_similar"
  | "memory_unavailable"
  | "web_unavailable"
  | "issue_not_approved"
  | "issue_review_unavailable"
  | "stack_not_found"
  | "unit_not_found"
  | "unit_terminal"
  | "members_remaining"
  | "entry_not_found"
  | "already_finished"
  | "already_testing"
  | "forbidden"
  | "conflict_unchanged"
  | "ci_failed"
  | "ci_needs_approval"
  | "vortex_not_green"
  | "ensure_land_pr_failed"
  | "land_pr_closed"
  | "resume_seam_failed"
  | "stack_closed"
  | "stack_close_failed"
  | "agents_busy"
  | "team_choice_required"
  | "not_team_member"
  | "team_mfa_required"
  | "team_sso_required"
  | "team_sign_in_required"
  | "team_unknown"
  | "team_ambiguous"
  | "teams_unavailable"
  | "workspace_mismatch";

/** Stable one-shot exit codes for machine callers of `mergestorm review`. */
export const REVIEW_EXIT = {
  success: 0,
  usage: 2,
  quota: 3,
  failed: 4,
  timeout: 5,
  auth: 6,
  rate_limited: 7,
  stalled: 8,
} as const;

export const NO_BOX_RESULT_EXIT = 75;

export type CommandErrorExtras = {
  retryAfterSeconds?: number;
  reason?: string;
  alreadyPrinted?: boolean;
  teams?: { id: string; name: string }[];
};

/** Thrown by command handlers; one-shot mode maps `exitCode` onto process.exitCode. */
export class CommandError extends Error {
  readonly exitCode: number;
  readonly code?: CommandErrorCode;
  readonly retryAfterSeconds?: number;
  readonly reason?: string;
  readonly alreadyPrinted?: boolean;
  readonly teams?: { id: string; name: string }[];

  constructor(
    message: string,
    exitCode = 1,
    code?: CommandErrorCode,
    extras?: CommandErrorExtras,
  ) {
    super(message);
    this.name = "CommandError";
    this.exitCode = exitCode;
    this.code = code;
    if (extras?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = extras.retryAfterSeconds;
    }
    if (extras?.reason !== undefined) {
      this.reason = extras.reason;
    }
    if (extras?.alreadyPrinted) {
      this.alreadyPrinted = true;
    }
    if (extras?.teams) this.teams = extras.teams;
  }
}

const ANSI_SEQUENCE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function plainServerText(text: string): string {
  return text.replace(ANSI_SEQUENCE, "").replace(CONTROL_CHARACTER, "");
}

export const RATE_LIMITED_HINT =
  "Rate limited. Wait for a running review or mergestorm jobs.";

export function rateLimitedMessage(retryAfterSeconds?: number): string {
  if (retryAfterSeconds == null || !Number.isFinite(retryAfterSeconds)) {
    return RATE_LIMITED_HINT;
  }
  return `${RATE_LIMITED_HINT} Retry after ${Math.ceil(retryAfterSeconds)}s.`;
}

export function isCommandErrorCode(
  err: unknown,
  code: CommandErrorCode,
): err is CommandError {
  return err instanceof CommandError && err.code === code;
}

/** Review/status poll aborted by Ctrl+C — shell returns to the prompt. */
export class DetachedError extends Error {
  readonly jobId: string;

  constructor(jobId: string) {
    super(`detached — check later with: status ${jobId}`);
    this.name = "DetachedError";
    this.jobId = jobId;
  }
}

export function missingKeyError(): CommandError {
  return new CommandError(
    "No API key. Run `mergestorm login` (agents: `mergestorm login --start`, then `--finish`) or set MERGESTORM_API_KEY.",
    1,
    "missing_api_key",
  );
}

export function invalidKeyError(): CommandError {
  return new CommandError(
    "API key invalid or revoked. Run `mergestorm login` (agents: `mergestorm login --start`, then `--finish`).",
    1,
    "auth_invalid",
  );
}
