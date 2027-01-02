import {
  getMe,
  getReview,
  getSettings,
  listJobs,
  patchSettings,
  type JobListItem,
  type MeResponse,
  type SettingsPatch,
  type SettingsResponse,
} from "../api.js";
import { BEARER_SETTINGS, BEARER_SETTINGS_LABELS } from "../automation-catalog.js";
import { apiBase, keyDisplay, loadConfig, resolveApiKey, settleAccountName } from "../config.js";
import { CommandError } from "../errors.js";
import { workspaceInUse, workspaceLabel, type Workspace } from "../teams.js";
import { ansi } from "../ui/ansi.js";
import { MORE_FINDINGS_LINE, placeFindings, type PlacedFinding } from "../ui/findings.js";
import { humanSummary } from "../ui/human-summary.js";
import {
  coverageLabel,
  swarmLabel,
  toReviewJobEnvelope,
  type ReviewJobRow,
} from "../ui/job-envelope.js";
import {
  runTabsBrowser,
  type TabId,
  type TabsConfigRow,
  type TabsData,
  type TabsJob,
} from "../ui/tabs.js";
import { formatDaysLeft, formatResetLabel, type UsagePanelJob } from "../ui/usage.js";
import { relativeWhen } from "./jobs.js";

/** The tabbed browser needs a real terminal on both ends. */
export function canBrowse(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Shared job row mapper for the Usage tab and the static `credits` panel. */
export function toPanelJob(job: JobListItem): UsagePanelJob {
  return {
    job: job.job_id.slice(0, 8),
    verdict: job.verdict ?? job.status ?? "-",
    thread: job.thread_slug ?? "-",
    credits: job.credits ? String(job.credits.standard) : "-",
    when: relativeWhen(job.created_at),
  };
}

export type StatusTabInput = {
  account?: string | null;
  workspace?: Workspace | null;
  keyPrefix: string;
  keyName: string | null;
  plan: string | null;
  apiBase: string;
  reachable: boolean;
  /** getMe surfaced a 401: the key is invalid/revoked, not the API down. */
  keyInvalid: boolean;
  used?: number;
  limit?: number | null;
  remaining?: number | null;
  resetsAt?: string | null;
  now?: Date;
};

/** Short chrome note — lives on the hint row, not in the Status body. */
function statusReachabilityNote(
  input: Pick<StatusTabInput, "reachable" | "keyInvalid">,
): string {
  if (input.keyInvalid) return "key revoked";
  if (!input.reachable) return "API offline";
  return "API reachable";
}

function field(label: string, value: string): string {
  return `  ${label.padEnd(8)}${value}`;
}

function creditsValue(input: StatusTabInput): string {
  if (input.keyInvalid) return "unavailable (invalid or revoked key)";
  if (!input.reachable) return "unavailable";
  if (input.limit == null && input.used == null) return "unavailable";
  if (input.limit == null) return "unlimited";
  if (input.limit === 0) return "not included";
  const used = input.used ?? 0;
  const left =
    input.remaining != null ? input.remaining : Math.max(0, input.limit - used);
  return `${used} / ${input.limit} used · ${left} left`;
}

/** Status tab body: whoami + credits from `/me`. Reachability is the footer. */
export function buildStatusTabLines(input: StatusTabInput): string[] {
  const lines: string[] = [];
  if (input.account) lines.push(field("Account", ansi.bold(input.account)));
  if (input.workspace) lines.push(field("Team", workspaceLabel(input.workspace)));
  lines.push(field("Key", `${ansi.bold(input.keyPrefix)}${input.keyName ? ` (${input.keyName})` : ""}`));
  if (input.plan) lines.push(field("Plan", input.plan));
  lines.push(field("API", input.apiBase));
  lines.push(field("Credits", creditsValue(input)));
  if (input.reachable && !input.keyInvalid && (input.resetsAt || input.limit != null)) {
    const when = formatResetLabel(input.resetsAt, input.now);
    const left = formatDaysLeft(input.resetsAt, input.now);
    lines.push(field("Resets", left ? `${when} · ${left}` : when));
  }
  if (input.keyInvalid) {
    lines.push(`  ${ansi.dim("run")} ${ansi.brightGreen("login")} ${ansi.dim("to sign in again")}`);
  }
  return lines;
}

/** In-place job detail for the Jobs tab (same envelope as `status <id>`). */
export function formatJobDetailLines(row: ReviewJobRow): string[] {
  const e = toReviewJobEnvelope(row);
  const lines: string[] = [];
  lines.push(`  Job      ${e.job_id ?? "?"}`);
  lines.push(`  Status   ${e.status}`);
  if (e.verdict) lines.push(`  Verdict  ${ansi.bold(e.verdict)}`);
  const files = coverageLabel(e);
  if (files) lines.push(ansi.yellow(`  Files    ${files}`));
  if (e.thread) {
    const n = e.thread.job_number != null ? ` · #${e.thread.job_number}` : "";
    lines.push(`  Thread   ${e.thread.slug}${n}`);
  }
  const swarm = swarmLabel(e);
  if (swarm) lines.push(`  Swarm    ${swarm}`);
  if (e.specialists_run.length > 0) {
    lines.push(`  Specialists ${e.specialists_run.join(", ")}`);
  }
  if (e.credits) lines.push(`  Credits  ${e.credits.standard} standard`);
  if (e.error) lines.push(ansi.red(`  Error    ${e.error}`));
  const summary = e.summary ? humanSummary(e.summary) : null;
  if (summary) {
    lines.push("");
    for (const l of summary.split("\n")) lines.push(`  ${l}`);
  }
  const { ordinary, listed } = placeFindings(e.findings, " · ");
  const show = (findings: PlacedFinding[]) => {
    for (const { place, body } of findings) lines.push("", `  ${place}`, ...body.split("\n").map((l) => `  ${l}`));
  };
  show(ordinary);
  if (listed.length > 0) lines.push("", `  ${MORE_FINDINGS_LINE}`);
  show(listed);
  if (ordinary.length + listed.length === 0 && e.status === "completed") lines.push("", "  No findings.");
  return lines;
}

/** Human labels for the Config tab and the static `settings` printout. */
const SETTINGS_LABELS = BEARER_SETTINGS_LABELS;

const STACKS_READY_LABEL = "Stacks, merge queue, Auto land";
const STACKS_READY_WORDS = {
  on: "ready",
  off: "not ready (install Mergestorm Surge)",
} as const;

export const SWARM_MODE_KEY = "vortex_swarm_mode";
export const SWARM_MAX_KEY = "vortex_swarm_max_enabled";
export const SWARM_NOT_ALLOWED_NOTE = "needs a paid plan, or pack credits that remain";

export function configTogglePatch(key: string, value: boolean): SettingsPatch {
  return (key === SWARM_MODE_KEY ? { [SWARM_MODE_KEY]: value ? "on" : "off" } : { [key]: value }) as SettingsPatch;
}

/** Config rows in a stable order: writable toggles, then connected flags. */
export function buildConfigRows(settings: SettingsResponse): TabsConfigRow[] {
  const stacksReadyKnown = typeof settings.stacks_ready === "boolean";
  return [
    ...BEARER_SETTINGS.filter((row) => !("kind" in row) || row.key === SWARM_MODE_KEY).map((row) =>
      row.key === SWARM_MODE_KEY
        ? {
            key: row.key,
            label: SETTINGS_LABELS[row.key],
            value: settings.vortex_swarm_mode !== undefined && settings.vortex_swarm_mode !== "off",
            writable: true,
            ...(settings.vortex_swarm_allowed === false ? { note: SWARM_NOT_ALLOWED_NOTE } : {}),
          }
        : {
            key: row.key,
            label: SETTINGS_LABELS[row.key],
            value: settings[row.key] === true,
            writable: true,
            ...(row.key === SWARM_MAX_KEY && settings.vortex_swarm_allowed === false ? { note: SWARM_NOT_ALLOWED_NOTE } : {}),
          },
    ),
    ...(stacksReadyKnown
      ? [
          {
            key: "stacks_ready",
            label: STACKS_READY_LABEL,
            value: settings.stacks_ready === true,
            writable: false,
            readOnlyWords: STACKS_READY_WORDS,
          },
        ]
      : []),
    {
      key: "cyclone_connected",
      label: stacksReadyKnown ? "Cyclone (auto patch)" : "Cyclone",
      value: settings.cyclone_connected === true,
      writable: false,
    },
    {
      key: "github_connected",
      label: "GitHub",
      value: settings.github_connected === true,
      writable: false,
    },
  ];
}

function toTabsJob(job: JobListItem): TabsJob {
  return {
    id: job.job_id,
    cells: {
      job: job.job_id.slice(0, 8),
      status: job.status,
      verdict: job.verdict ?? "-",
      thread: (job.thread_slug ?? "-").slice(0, 24),
      when: relativeWhen(job.created_at),
    },
  };
}

/**
 * Data + entry for the tabbed Status / Usage / Jobs / Config browser (F-9).
 * Degrades honestly: a null `/me` marks the API unreachable and the Usage
 * tab says so, and a failed settings GET leaves the Config tab reporting
 * itself unavailable instead of drawing toggles we do not have.
 */
export async function openTabsBrowser(initial: TabId): Promise<void> {
  const cfg = await loadConfig();
  const key = resolveApiKey(cfg);
  if (!key) {
    throw new CommandError("Not logged in. Run `mergestorm login` (agents: `mergestorm login --start`, then `--finish`).");
  }
  let me: MeResponse | null = null;
  let keyInvalid = false;
  try {
    me = await getMe(cfg, { timeoutMs: 8_000 });
  } catch (err) {
    if (err instanceof CommandError) {
      keyInvalid = true;
    } else {
      throw err;
    }
  }
  let jobs: JobListItem[] = [];
  let jobsError: string | null = null;
  try {
    jobs = await listJobs(10, cfg, { timeoutMs: 8_000 });
  } catch (err) {
    jobsError = err instanceof Error ? err.message : String(err);
  }
  // Bearer /api/v1/settings for the Config tab. A revoked key already threw
  // above; anything else degrades to an honest "unavailable" body.
  let settings: SettingsResponse | null = null;
  if (!keyInvalid) {
    try {
      settings = await getSettings(cfg, { timeoutMs: 8_000 });
    } catch {
      settings = null;
    }
  }

  const workspace = keyInvalid ? null : (me?.workspace ?? (await workspaceInUse(cfg)));
  const reachability = statusReachabilityNote({ reachable: me !== null, keyInvalid });
  const data: TabsData = {
    statusLines: buildStatusTabLines({
      account: me ? await settleAccountName(cfg, me) : cfg.account,
      workspace,
      keyPrefix: me?.key.prefix ?? keyDisplay(key) ?? "msk_live_…",
      keyName: me?.key.name ?? null,
      plan: me ? (me.plan_label_key ?? me.plan_key) : null,
      apiBase: apiBase(cfg),
      reachable: me !== null,
      keyInvalid,
      used: me?.usage.standard.used,
      limit: me?.usage.standard.limit,
      remaining: me?.usage.standard.remaining,
      resetsAt: me?.resets_at,
    }),
    footerNote: workspace?.type === "team" ? `${workspaceLabel(workspace)} · ${reachability}` : reachability,
    usage: me
      ? {
          keyPrefix: me.key.prefix,
          plan: me.plan_label_key ?? me.plan_key,
          used: me.usage.standard.used,
          limit: me.usage.standard.limit,
          bonusRemaining: me.usage.bonus?.remaining,
          surge: me.usage.surge,
          resetsAt: me.resets_at,
          jobs: jobs.slice(0, 5).map(toPanelJob),
          jobsError: jobsError ?? undefined,
        }
      : null,
    ...(keyInvalid
      ? { usageEmptyText: "Usage unavailable (invalid or revoked key)." }
      : {}),
    jobs: jobs.map(toTabsJob),
    ...(jobsError ? { jobsEmptyText: `Jobs unavailable: ${jobsError}` } : {}),
    config: settings ? buildConfigRows(settings) : null,
    ...(keyInvalid
      ? { configEmptyText: "Settings unavailable (invalid or revoked key)." }
      : {}),
    color: ansi.enabled,
  };

  await runTabsBrowser({
    initial,
    data,
    toggleSetting: async (key, value) => {
      const next = await patchSettings(
        configTogglePatch(key, value),
        cfg,
        { timeoutMs: 8_000 },
      );
      return buildConfigRows(next);
    },
    loadJobDetail: async (jobId) => {
      const body = await getReview(jobId, cfg, { timeoutMs: 8_000 });
      const row =
        body && typeof body === "object"
          ? { ...(body as ReviewJobRow), job_id: (body as ReviewJobRow).job_id ?? jobId }
          : { job_id: jobId, status: "failed", error: "Invalid review response" };
      return formatJobDetailLines(row);
    },
  });
}
