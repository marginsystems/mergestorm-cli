export const BEARER_SETTINGS = [
  { key: "auto_review_enabled", flag: "--auto-review", label: "Auto review" },
  { key: "auto_patch_enabled", flag: "--auto-patch", label: "Auto patch" },
  { key: "auto_resolve_conflicts_enabled", flag: "--auto-resolve-conflicts", label: "Auto-resolve merge conflicts (alpha)" },
  { key: "auto_fix_ci_enabled", flag: "--auto-fix-ci", label: "Auto-fix failing CI (alpha)" },
  { key: "vortex_show_thinking_traces", flag: "--vortex-thinking", label: "Vortex thinking traces" },
  { key: "repo_overview_enabled", flag: "--repo-overview", label: "Repo overview" },
  { key: "cyclone_skip_ci_enabled", flag: "--cyclone-skip-ci", label: "Skip CI on Cyclone commits" },
  { key: "cyclone_patch_unverified_languages", flag: "--cyclone-patch-unverified", label: "Patch languages we cannot typecheck" },
  { key: "cyclone_patch_human_reviews", flag: "--patch-human-reviews", label: "Fix reviews written by people" },
  { key: "vortex_skip_all_clear_comments", flag: "--vortex-skip-all-clear", label: "Vortex skip All-clear comments" },
  { key: "vortex_show_secondary_findings", flag: "--vortex-secondary-findings", label: "Vortex secondary findings on the PR" },
  { key: "vortex_seam_specialist_enabled", flag: "--vortex-seam", label: "Vortex seam specialist" },
  { key: "vortex_governance_specialist_enabled", flag: "--vortex-governance", label: "Vortex governance specialist" },
  { key: "vortex_swarm_mode", flag: "--swarm", label: "Swarm mode", kind: "enum", values: ["off", "on"] },
  { key: "vortex_swarm_max_enabled", flag: "--swarm-max", label: "Swarm Max" },
  { key: "vortex_swarm_trials_enabled", flag: "--swarm-trials", label: "Automatic Swarm trials" },
  { key: "issue_review_enabled", flag: "--issue-review", label: "Vortex issue reviews" },
  { key: "issue_auto_review_enabled", flag: "--issue-auto-review", label: "Vortex issue auto review" },
  { key: "comment_requests_from_writers", flag: "--comment-requests", label: "Requests from teammates" },
  { key: "auto_land_default", flag: "--auto-land", label: "Auto land (new stacks)" },
  { key: "auto_land_ignored_bots", flag: "--auto-land-bots", label: "Auto land ignored bots without a review" },
  { key: "auto_land_settle_seconds", flag: "--auto-land-settle", label: "Auto land settle (seconds)", kind: "seconds", min: 15, max: 300 },
  { key: "merge_queue_batch_enabled", flag: "--merge-queue-batch", label: "Merge queue batching" },
  { key: "merge_queue_batch_size", flag: "--merge-queue-batch-size", label: "Merge queue batch size (pull requests)", kind: "count", min: 2, max: 10 },
  { key: "merge_queue_lands_alone_paths", flag: "--merge-queue-lands-alone", label: "Merge queue lands-alone paths", kind: "paths", defaults: ["**/migrations/**", "db/migrate/**", ".github/workflows/**"] },
  { key: "merge_queue_overdrive", flag: "--merge-queue-overdrive", label: "Merge queue overdrive (up to 20 per batch)" },
  { key: "merge_queue_stewardess", flag: "--merge-queue-stewardess", label: "Merge queue stewardess (uses credits)" },
  { key: "merge_queue_merge_commits", flag: "--merge-queue-merge-commits", label: "Merge queue lands merge commits (off: squash)" },
  { key: "ignored_bot_logins", flag: "--ignore-bot", label: "Ignored bot logins", kind: "logins" },
  { key: "cyclone_patch_bot_logins", flag: "--cyclone-patch-bot", label: "Bots Cyclone patches", kind: "logins" },
  { key: "vortex_bot_skip_check", flag: "--vortex-skip-check", label: "Vortex bot skip check", kind: "enum", values: ["none", "neutral"] },
  { key: "vortex_findings_check", flag: "--vortex-findings", label: "Vortex findings check", kind: "enum", values: ["failure", "neutral", "success"] },
  { key: "vortex_review_language", flag: "--review-language", label: "Review language", kind: "enum", values: ["en", "ar", "bn", "bg", "ca", "zh-Hans", "zh-Hant", "hr", "cs", "da", "nl", "et", "fil", "fi", "fr", "de", "el", "he", "hi", "hu", "id", "it", "ja", "ko", "lv", "lt", "ms", "nb", "fa", "pl", "pt-BR", "pt-PT", "ro", "ru", "sr", "sk", "sl", "es", "sv", "th", "tr", "uk", "ur", "vi"] },
  { key: "cyclone_patch_failure_check", flag: "--cyclone-fail-check", label: "Cyclone patch failure check", kind: "enum", values: ["failure", "neutral"] },
] as const;

export type BearerSettingsKey = (typeof BEARER_SETTINGS)[number]["key"];

export const BEARER_SETTINGS_KEYS = BEARER_SETTINGS.map((r) => r.key) as unknown as readonly BearerSettingsKey[];

export const BEARER_SETTINGS_FLAGS: Record<string, BearerSettingsKey> = Object.fromEntries(
  BEARER_SETTINGS.map((r) => [r.flag, r.key]),
) as Record<string, BearerSettingsKey>;

export const BEARER_SETTINGS_LABELS: Record<BearerSettingsKey, string> = Object.fromEntries(
  BEARER_SETTINGS.map((r) => [r.key, r.label]),
) as Record<BearerSettingsKey, string>;

/** Omitted kind means boolean for the original toggle rows. */
export type BearerSettingsValues = {
  [Row in (typeof BEARER_SETTINGS)[number] as Row["key"]]:
    Row extends { kind: "logins" | "paths" } ? string[] :
    Row extends { kind: "seconds" | "count" } ? number :
    Row extends { values: readonly (infer Value)[] } ? Value : boolean;
};

export const BEARER_BOOLEAN_SETTINGS_KEYS = BEARER_SETTINGS
  .filter((row) => !("kind" in row))
  .map((row) => row.key);
