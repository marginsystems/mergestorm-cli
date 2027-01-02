import { getMe } from "../api.js";
import { loadConfig } from "../config.js";
import {
  CommandError,
  DetachedError,
  REVIEW_EXIT,
  isCommandErrorCode,
  rateLimitedMessage,
} from "../errors.js";
import { discoverTrunk } from "../git-stack.js";
import { pinAnswered, workspaceInUse, workspaceLabel } from "../teams.js";
import { ansi } from "../ui/ansi.js";
import { formatFindingsLines, type ReviewFindings } from "../ui/findings.js";
import { humanSummary } from "../ui/human-summary.js";
import { present } from "../ui/present.js";
import {
  coverageLabel,
  swarmLabel,
  toReviewJobEnvelope,
  type ReviewEnvelopeFallbacks,
  type ReviewJobRow,
} from "../ui/job-envelope.js";
import {
  MAX_IDEMPOTENCY_KEY_CHARS,
  REVIEW_POLL_DEFAULT_TIMEOUT_MS,
  REVIEW_POLL_MAX_TRANSIENT_RETRIES,
  REVIEW_THREAD_SLUG_RE,
  ReviewPollTimeoutError,
  collectReviewInput,
  isTransientReviewPollError,
  isTransientReviewPollStatus,
  loadReviewContext,
  pollReview,
  type PollReviewOptions,
  formatReviewSubmitError,
  reviewRefusalMessage,
  submitReview,
  type ReviewContextPayload,
  type SubmittedReview,
} from "./review-client.js";
import { SWARM_MAX_POLL_TIMEOUT_MS, collectSwarmMaxInput, submitSwarmMaxReview } from "./swarm-max-client.js";

export {
  REVIEW_POLL_MAX_TRANSIENT_RETRIES,
  isTransientReviewPollError,
  isTransientReviewPollStatus,
};

type VortexSwarmMode = "off" | "max";

export const SWARM_FLAG_MODES: Readonly<Record<string, VortexSwarmMode>> = { off: "off", on: "max", normal: "max", max: "max" };

function swarmFlagMode(value: string): VortexSwarmMode | undefined {
  return Object.hasOwn(SWARM_FLAG_MODES, value) ? SWARM_FLAG_MODES[value] : undefined;
}

export const RETIRED_FLEET_FLAGS_NOTICE =
  "--router and --specialists are no longer used: Vortex specialists were replaced by swarm mode (--swarm on|off).";

/**
 * Diff base when the user omits args[0]. Prefers origin/HEAD / main / master
 * via discoverTrunk (same as stack create) instead of hardcoding "main".
 */
export type ParsedReviewArgs = {
  base?: string;
  head?: string;
  swarm?: VortexSwarmMode;
  swarmMax: boolean;
  retiredFleetFlags: boolean;
  format: "pretty" | "json";
  wait: boolean;
  timeoutMs: number;
  context?: string;
  contextFiles: string[];
  idempotencyKey?: string;
  webhookUrl?: string;
  thread?: string;
};

const REVIEW_USAGE =
  "usage: mergestorm review [base] [head] [--json] [--wait|--no-wait] [--timeout seconds] [--swarm on|off] [--swarm-max] [--context text] [--context-file path] [--idempotency-key k] [--webhook-url https://…] [--thread slug]\n" +
  "Uploads over 1 MB / 1_000_000 are rejected with HTTP 413 and do not create a job.\n" +
  "--swarm-max uploads the committed repository (up to 100 MB compressed) and searches all of it for what the change breaks.";

function usageError(message = REVIEW_USAGE): CommandError {
  return new CommandError(message, REVIEW_EXIT.usage, "usage");
}

function takeFlagValue(
  args: string[],
  i: number,
  name: string,
): { value: string; i: number } {
  const a = args[i]!;
  const prefix = `--${name}=`;
  const value = a === `--${name}` ? args[i + 1] : a.slice(prefix.length);
  if (value === undefined || (a === `--${name}` && value.startsWith("--"))) {
    throw usageError(`--${name} requires a value`);
  }
  return { value, i: a === `--${name}` ? i + 1 : i };
}

/** Parse the human and machine-safe `review` flags. */
export function parseReviewArgs(args: string[]): ParsedReviewArgs {
  const positional: string[] = [];
  let swarm: VortexSwarmMode | undefined;
  let retiredFleetFlags = false;
  let format: "pretty" | "json" = "pretty";
  let wait = true;
  let waitFlag: "--wait" | "--no-wait" | null = null;
  let timeoutMs: number | undefined;
  let swarmMax = false;
  let context: string | undefined;
  const contextFiles: string[] = [];
  let idempotencyKey: string | undefined;
  let webhookUrl: string | undefined;
  let thread: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--json") {
      format = "json";
      continue;
    }
    if (a === "--wait" || a === "--no-wait") {
      if (waitFlag && waitFlag !== a) throw usageError("--wait and --no-wait cannot be combined");
      waitFlag = a;
      wait = a === "--wait";
      continue;
    }
    if (a === "--timeout" || a.startsWith("--timeout=")) {
      const value = a === "--timeout" ? args[++i] : a.slice("--timeout=".length);
      const seconds = Number(value);
      if (!value || !Number.isFinite(seconds) || seconds <= 0) {
        throw usageError("--timeout must be a positive number of seconds");
      }
      timeoutMs = Math.round(seconds * 1_000);
      continue;
    }
    if (a === "--swarm" || a.startsWith("--swarm=")) {
      const taken = takeFlagValue(args, i, "swarm");
      i = taken.i;
      const mode = swarmFlagMode(taken.value);
      if (!mode) {
        throw usageError("--swarm must be on or off");
      }
      swarm = mode;
      continue;
    }
    if (a === "--swarm-max" || a.startsWith("--swarm-max=")) {
      if (a !== "--swarm-max" || ["on", "off"].includes(args[i + 1] ?? "")) {
        throw usageError("--swarm-max takes no value: pass it to run Swarm Max, leave it out to not run it");
      }
      swarmMax = true;
      continue;
    }
    if (a === "--router" || a === "--specialists") {
      retiredFleetFlags = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) i += 1;
      continue;
    }
    if (a.startsWith("--router=") || a.startsWith("--specialists=")) {
      retiredFleetFlags = true;
      continue;
    }
    if (a === "--context-file" || a.startsWith("--context-file=")) {
      const taken = takeFlagValue(args, i, "context-file");
      i = taken.i;
      if (!taken.value.trim()) throw usageError("--context-file requires a path");
      contextFiles.push(taken.value);
      continue;
    }
    if (a === "--context" || a.startsWith("--context=")) {
      const taken = takeFlagValue(args, i, "context");
      i = taken.i;
      context = taken.value;
      continue;
    }
    if (a === "--idempotency-key" || a.startsWith("--idempotency-key=")) {
      const taken = takeFlagValue(args, i, "idempotency-key");
      i = taken.i;
      const key = taken.value.trim();
      if (!key) throw usageError("--idempotency-key requires a value");
      if (key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
        throw usageError(`--idempotency-key is ${key.length} chars; max is ${MAX_IDEMPOTENCY_KEY_CHARS}`);
      }
      idempotencyKey = key;
      continue;
    }
    if (a === "--webhook-url" || a.startsWith("--webhook-url=")) {
      const taken = takeFlagValue(args, i, "webhook-url");
      i = taken.i;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(taken.value);
      } catch {
        throw usageError("--webhook-url must be an https URL");
      }
      if (parsedUrl.protocol !== "https:") {
        throw usageError("--webhook-url must be an https URL");
      }
      webhookUrl = parsedUrl.toString();
      continue;
    }
    if (a === "--thread" || a.startsWith("--thread=")) {
      const taken = takeFlagValue(args, i, "thread");
      i = taken.i;
      const slug = taken.value.trim();
      if (!REVIEW_THREAD_SLUG_RE.test(slug)) {
        throw usageError("--thread must be 1–120 chars [A-Za-z0-9._/-]");
      }
      thread = slug;
      continue;
    }
    if (a === "-h" || a === "--help") {
      throw usageError();
    }
    if (a.startsWith("-")) {
      throw usageError(`unknown flag: ${a}`);
    }
    positional.push(a);
  }
  if (positional.length > 2) throw usageError();
  if (swarmMax && swarm === "off") throw usageError("--swarm-max and --swarm off cannot be combined");
  return {
    base: positional[0],
    head: positional[1],
    swarm,
    swarmMax,
    retiredFleetFlags,
    format,
    wait,
    timeoutMs: timeoutMs ?? (swarmMax ? SWARM_MAX_POLL_TIMEOUT_MS : REVIEW_POLL_DEFAULT_TIMEOUT_MS),
    context,
    contextFiles,
    idempotencyKey,
    webhookUrl,
    thread,
  };
}

export function resolveReviewBase(explicit: string | undefined, cwd = process.cwd()): string {
  if (explicit) return explicit;
  try {
    return discoverTrunk(cwd);
  } catch {
    throw new CommandError(
      "Could not discover trunk branch. Pass an explicit base: mergestorm review <base> [head]",
      REVIEW_EXIT.usage,
      "usage",
    );
  }
}

export type ReviewOptions = {
  signal?: AbortSignal;
  /** When true, show Ctrl+C detach hint during poll. */
  interactive?: boolean;
  /** Test seam; production uses the two-second poll interval. */
  pollIntervalMs?: number;
  pollClock?: Pick<PollReviewOptions, "sleep" | "now" | "random">;
};

export function reviewStatusHint(jobId: string): string {
  return `Check: mergestorm status ${jobId}`;
}

/** Append recovery hint once a job id exists (idempotent). */
export function withReviewJobRecovery(message: string, jobId: string): string {
  const hint = reviewStatusHint(jobId);
  if (message.includes(`mergestorm status ${jobId}`)) return message;
  return `${message.replace(/\s+$/, "")}\n${hint}`;
}

function asPollCommandError(err: unknown, jobId: string): CommandError {
  if (err instanceof CommandError) {
    return new CommandError(
      withReviewJobRecovery(err.message, jobId),
      err.exitCode,
      err.code,
      err.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : undefined,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new CommandError(withReviewJobRecovery(`Poll failed: ${detail}`, jobId));
}

export async function cmdReview(args: string[], opts: ReviewOptions = {}): Promise<void> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(REVIEW_USAGE);
    return;
  }
  const parsed = parseReviewArgs(args);
  if (parsed.retiredFleetFlags) console.error(RETIRED_FLEET_FLAGS_NOTICE);
  const base = resolveReviewBase(parsed.base);
  const head = parsed.head || "HEAD";
  const json = parsed.format === "json";
  const interactive = Boolean(opts.interactive && !json);
  const fallback: ReviewEnvelopeFallbacks = {
    baseLabel: base,
    headLabel: head,
    swarmMode: parsed.swarmMax ? "max" : (parsed.swarm ?? null),
    swarmMax: parsed.swarmMax,
  };
  let jsonPrinted = false;
  let webhookSecret: string | null = null;
  const printJson = (row: ReviewJobRow | null, extra: ReviewEnvelopeFallbacks = {}) => {
    const rowWithSecret = {
      ...(row ?? {}),
      ...(webhookSecret ? { webhook_secret: webhookSecret } : {}),
    };
    console.log(JSON.stringify(toReviewJobEnvelope(rowWithSecret, { ...fallback, ...extra })));
    jsonPrinted = true;
  };
  const progress = (message: string) => {
    if (json) console.error(message);
    else console.log(message);
  };

  try {
    let cfg = await loadConfig();
    progress(`Collecting diff ${base}...${head} …`);
    const collected = parsed.swarmMax
      ? { swarmMax: true as const, input: await collectSwarmMaxInput(base, head) }
      : { swarmMax: false as const, input: await collectReviewInput(base, head) };
    if (!collected.input) {
      if (json) printJson(null, { status: "no_changes" });
      else console.log("No changes to review.");
      return;
    }
    if (parsed.thread) collected.input.thread = parsed.thread;
    fallback.threadSlug = collected.input.thread;
    const extras: ReviewContextPayload = await loadReviewContext({
      context: parsed.context,
      contextFiles: parsed.contextFiles,
    });

    const submission = {
      context: extras.context,
      contextFiles: extras.contextFiles,
      idempotencyKey: parsed.idempotencyKey,
      webhookUrl: parsed.webhookUrl,
      signal: opts.signal,
    };
    let submitted: SubmittedReview;
    try {
      if (collected.swarmMax) {
        progress("Swarm: max");
        submitted = await submitSwarmMaxReview(cfg, collected.input, { ...submission, onProgress: progress });
      } else {
        const { input } = collected;
        progress(
          `Submitting review (${Buffer.byteLength(input.diff, "utf8")} byte diff, ${input.files.length} file(s))…`,
        );
        if (parsed.swarm) progress(`Swarm: ${parsed.swarm === "off" ? "off" : "on"}`);
        submitted = await submitReview(cfg, input, { swarm: parsed.swarm, ...submission });
      }
    } catch (err) {
      if (!isTransientReviewPollError(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (json) printJson(null, { status: "in_progress", error: message });
      throw new CommandError(message, REVIEW_EXIT.timeout, "review_timeout");
    }
    const jobId = submitted.row.job_id ?? submitted.row.id ?? null;
    fallback.jobId = jobId;
    webhookSecret = submitted.row.webhook_secret ?? null;

    if (submitted.status === 402) {
      const message = reviewRefusalMessage(submitted) ??
        "Review limit reached for this period. Add credits or upgrade at https://mergestorm.ai/billing";
      if (json) printJson(submitted.row, { status: "quota_exceeded", error: message });
      throw new CommandError(message, REVIEW_EXIT.quota, "review_quota");
    }
    if (submitted.status === 429) {
      const retryAfterSeconds = submitted.retryAfterSeconds;
      const message = reviewRefusalMessage(submitted) ?? rateLimitedMessage(retryAfterSeconds);
      if (json) {
        printJson(submitted.row, {
          status: "rate_limited",
          error: message,
          retryAfterSeconds,
        });
      }
      throw new CommandError(message, REVIEW_EXIT.rate_limited, "rate_limited", {
        retryAfterSeconds,
      });
    }
    if (submitted.status !== 202 && submitted.status !== 200) {
      const message = formatReviewSubmitError(submitted.status, submitted.row);
      if (json) printJson(submitted.row, { status: "failed", error: message });
      throw new CommandError(message, REVIEW_EXIT.failed, "review_failed");
    }
    if (!jobId) {
      const message = "Review API returned no job_id";
      if (json) printJson(submitted.row, { status: "failed", error: message });
      throw new CommandError(message, REVIEW_EXIT.failed, "review_failed");
    }

    const payer = await workspaceInUse(cfg);
    if (payer?.type === "team") progress(`Team  ${workspaceLabel(payer)}`);
    cfg = pinAnswered(cfg);

    if (!parsed.wait) {
      if (json) printJson(submitted.row, { jobId });
      else console.log(`Job ${jobId} (${submitted.row.status ?? "queued"}).`);
      return;
    }

    if (!json) {
      const waitHint = interactive
        ? ` Waiting… (${ansi.dim("ctrl+c to detach — job keeps running")})`
        : " Waiting…";
      console.log(`Job ${jobId} (${submitted.row.status ?? "queued"}).${waitHint}`);
    }

    let row: ReviewJobRow;
    try {
      row = await pollReview(cfg, jobId, {
        timeoutMs: parsed.timeoutMs,
        intervalMs: opts.pollIntervalMs,
        ...opts.pollClock,
        signal: opts.signal,
        propagateTimeout: interactive,
        onTick(kind) {
          if (json) console.error(kind === "retry" ? "?" : ".");
          else process.stdout.write(kind === "retry" ? "?" : ".");
        },
      });
    } catch (err) {
      if (opts.interactive && err instanceof Error && err.name === "AbortError") {
        throw new DetachedError(jobId);
      }
      if (interactive && isCommandErrorCode(err, "api_timeout")) {
        throw new DetachedError(jobId);
      }
      if (err instanceof ReviewPollTimeoutError) {
        const message = withReviewJobRecovery(err.detail, jobId);
        if (json) {
          printJson(err.lastRow, {
            jobId,
            status: err.lastRow.status ?? "in_progress",
            error: err.detail,
          });
        }
        throw new CommandError(message, REVIEW_EXIT.timeout, "review_timeout");
      }
      if (isCommandErrorCode(err, "rate_limited")) {
        if (json) {
          printJson(null, {
            status: "rate_limited",
            error: err.message,
            retryAfterSeconds: err.retryAfterSeconds,
          });
        }
        throw asPollCommandError(err, jobId);
      }
      throw asPollCommandError(err, jobId);
    }

    if (!json) console.log("");
    if (row.status === "failed" || row.status === "quota_exceeded") {
      const message = withReviewJobRecovery(
        `Review ${row.status}: ${row.error ?? ""}`,
        jobId,
      );
      if (json) printJson(row, { jobId });
      throw new CommandError(
        message,
        row.status === "quota_exceeded" ? REVIEW_EXIT.quota : REVIEW_EXIT.failed,
        row.status === "quota_exceeded" ? "review_quota" : "review_failed",
      );
    }

    if (json) {
      printJson(row, { jobId });
      return;
    }

    const ran = row.specialists_run ?? row.findings?.specialists_run ?? [];
    const result: string[] = [
      `Verdict: ${ansi.bold(row.verdict ?? "comment")}`,
    ];
    const files = coverageLabel(row);
    if (files) result.push(ansi.yellow(`Files: ${files}`));
    const swarm = swarmLabel(toReviewJobEnvelope(row, fallback));
    if (swarm) result.push(ansi.dim(`Swarm: ${swarm}`));
    if (ran.length > 0) result.push(ansi.dim(`Specialists: ${ran.join(", ")}`));
    const summary = row.summary ? humanSummary(row.summary) : null;
    if (summary) result.push(summary);
    result.push(
      ...formatFindingsLines(row.findings as ReviewFindings | null | undefined, {
        emptyMessage: true,
      }),
    );
    if (interactive) {
      const me = await getMe(cfg);
      const used = row.credits?.standard;
      const remaining = me?.usage.standard.remaining;
      const credits: string[] = [];
      if (used != null) {
        credits.push(`${used} credit${used === 1 ? "" : "s"} used`);
      }
      if (remaining != null) credits.push(`${remaining} remaining`);
      if (credits.length > 0) result.push(ansi.dim(credits.join(" · ")));
    }
    await present("Review", result);
  } catch (err) {
    if (err instanceof DetachedError) throw err;
    if (
      json &&
      !jsonPrinted &&
      !(err instanceof Error && err.name === "AbortError")
    ) {
      const message = err instanceof Error ? err.message : String(err);
      printJson(null, { status: "failed", error: message });
    }
    if (
      err instanceof CommandError &&
      (err.code === "auth_invalid" || err.code === "missing_api_key")
    ) {
      throw new CommandError(err.message, REVIEW_EXIT.auth, err.code);
    }
    throw err;
  }
}
