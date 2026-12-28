import { getPrVortexReview, startPrVortexReview, type PrReviewStartResult, type PrVortexReview } from "../api.js";
import { loadConfig } from "../config.js";
import { CommandError, REVIEW_EXIT, rateLimitedMessage } from "../errors.js";
import { autoReviewSkipText } from "../skip-reason.js";
import { ansi } from "../ui/ansi.js";
import { renderFindings, type ReviewFindings } from "../ui/findings.js";
import { humanSummary } from "../ui/human-summary.js";
import {
  PrReviewPollTimeoutError,
  REVIEW_POLL_DEFAULT_TIMEOUT_MS,
  pollPrVortexReview,
  type PollPrVortexReviewOptions,
} from "./review-client.js";
import { parseAdoptTarget } from "./stack.js";

const PR_USAGE =
  "usage: mergestorm pr <owner/repo>#<n> [--json] [--wait] [--after-sha <sha>] [--pass <n>] [--after-pass <n>] [--timeout <s>]\n" +
  "       mergestorm pr <owner/repo>#<n> --start [--head <sha>] [--json]";

export type ParsedPrArgs = {
  owner: string;
  repo: string;
  prNumber: number;
  format: "json" | "pretty";
  wait: boolean;
  start: boolean;
  head?: string;
  afterSha?: string;
  /** Exact pass on the head (#2027). */
  pass?: number;
  /** Only a pass later than this one on the head (#2027). */
  afterPass?: number;
  timeoutMs: number;
};

function parseShaFlag(flag: "--after-sha" | "--head", value: string | undefined): string {
  const sha = value?.trim() ?? "";
  if (!sha) throw usageError(`${flag} requires a non-empty SHA`);
  if (sha.length < 7) throw usageError(`${flag} must be at least 7 characters`);
  if (!/^[0-9a-f]+$/i.test(sha)) throw usageError(`${flag} must contain only hexadecimal characters`);
  return sha;
}

function parsePassFlag(flag: "--pass" | "--after-pass", value: string | undefined): number {
  const parsed = Number(value);
  if (!value?.trim() || !/^[0-9]+$/.test(value.trim()) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw usageError(`${flag} requires a positive integer`);
  }
  return parsed;
}

export type PrOptions = {
  defaultFormat?: "json" | "pretty";
  signal?: AbortSignal;
  pollIntervalMs?: number;
  /** Test seams for deterministic polling. */
  poll?: Pick<PollPrVortexReviewOptions, "sleep" | "now" | "random">;
  mode?: "oneshot" | "shell";
};

function usageError(message = PR_USAGE): CommandError {
  return new CommandError(message, REVIEW_EXIT.usage, "usage");
}

export function parsePrArgs(
  args: string[],
  defaults: { format: "json" | "pretty" } = { format: "json" },
): ParsedPrArgs {
  const target: string[] = [];
  let format = defaults.format;
  let wait = false;
  let start = false;
  let head: string | undefined;
  let afterSha: string | undefined;
  let pass: number | undefined;
  let afterPass: number | undefined;
  let timeoutMs = REVIEW_POLL_DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      format = "json";
      continue;
    }
    if (arg === "--pretty") {
      format = "pretty";
      continue;
    }
    if (arg === "--wait") {
      wait = true;
      continue;
    }
    if (arg === "--start") {
      start = true;
      continue;
    }
    if (arg === "--head" || arg.startsWith("--head=")) {
      head = parseShaFlag("--head", arg === "--head" ? args[++i] : arg.slice("--head=".length)).toLowerCase();
      continue;
    }
    if (arg === "--after-sha" || arg.startsWith("--after-sha=")) {
      afterSha = parseShaFlag("--after-sha", arg === "--after-sha" ? args[++i] : arg.slice("--after-sha=".length));
      continue;
    }
    if (arg === "--pass" || arg.startsWith("--pass=")) {
      pass = parsePassFlag("--pass", arg === "--pass" ? args[++i] : arg.slice("--pass=".length));
      continue;
    }
    if (arg === "--after-pass" || arg.startsWith("--after-pass=")) {
      afterPass = parsePassFlag(
        "--after-pass",
        arg === "--after-pass" ? args[++i] : arg.slice("--after-pass=".length),
      );
      continue;
    }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const value = arg === "--timeout" ? args[++i] : arg.slice("--timeout=".length);
      const seconds = Number(value);
      if (!value || !Number.isFinite(seconds) || seconds <= 0) {
        throw usageError("--timeout must be a positive number of seconds");
      }
      timeoutMs = Math.round(seconds * 1_000);
      wait = true;
      continue;
    }
    if (arg.startsWith("-")) throw usageError(`unknown flag: ${arg}`);
    target.push(arg);
  }

  if (start && (wait || afterSha || pass !== undefined || afterPass !== undefined)) {
    throw usageError("--start starts a review and reads nothing: drop --wait, --after-sha, --pass, --after-pass and --timeout");
  }
  if (head && !start) throw usageError("--head requires --start");
  if (afterSha && !wait) throw usageError("--after-sha requires --wait");
  if (pass !== undefined && afterPass !== undefined) {
    throw usageError("--pass and --after-pass are exclusive");
  }
  if ((pass !== undefined || afterPass !== undefined) && (!wait || !afterSha)) {
    throw usageError("--pass and --after-pass require --wait --after-sha");
  }
  if (target.length < 1 || target.length > 2) throw usageError();
  let parsed: ReturnType<typeof parseAdoptTarget>;
  try {
    parsed = parseAdoptTarget(target);
  } catch {
    throw usageError();
  }
  return { ...parsed, format, wait, start, ...(head ? { head } : {}), afterSha, pass, afterPass, timeoutMs };
}

function printPretty(envelope: PrVortexReview): void {
  console.log(`Status:        ${envelope.status}`);
  if (envelope.verdict) console.log(`Verdict:       ${ansi.bold(envelope.verdict)}`);
  if (envelope.head_sha) console.log(`Head:          ${envelope.head_sha}`);
  if (envelope.newer_head_sha) console.log(`Newer head:    ${envelope.newer_head_sha} (this review does not cover it)`);
  console.log(`Finding count: ${envelope.finding_count}`);
  if (envelope.skip_reason) console.log(`Skip reason:   ${autoReviewSkipText(envelope) ?? envelope.skip_reason}`);
  const summary = envelope.summary ? humanSummary(envelope.summary) : null;
  if (summary) console.log(summary);
  renderFindings(envelope.findings as ReviewFindings | null, {
    emptyMessage: envelope.status === "completed",
  });
}

export function reviewStartOutcome(result: PrReviewStartResult): { message: string; error: CommandError | null } {
  const { status, body } = result;
  const message = typeof body.message === "string" && body.message.trim()
    ? body.message.trim()
    : status === 404 && body.error === undefined
      ? "This Mergestorm server cannot start a PR review yet."
      : `Mergestorm answered ${status} and did not say whether a review started.`;
  if (status === 429) {
    return {
      message,
      error: new CommandError(rateLimitedMessage(result.retryAfterSeconds), REVIEW_EXIT.rate_limited, "rate_limited", {
        retryAfterSeconds: result.retryAfterSeconds,
      }),
    };
  }
  if (status === 402) return { message, error: new CommandError(message, REVIEW_EXIT.quota, "review_quota") };
  if (status >= 400 || (body.started !== true && body.already_running !== true)) {
    return { message, error: new CommandError(message, REVIEW_EXIT.failed, "review_failed") };
  }
  return { message, error: null };
}

async function cmdPrStart(parsed: ParsedPrArgs, opts: PrOptions): Promise<void> {
  const result = await startPrVortexReview(parsed.owner, parsed.repo, parsed.prNumber, await loadConfig(), {
    headSha: parsed.head,
    signal: opts.signal,
  });
  const outcome = reviewStartOutcome(result);
  if (parsed.format === "json") {
    console.log(JSON.stringify({ status: result.status, ...result.body }, null, opts.mode === "shell" ? 2 : undefined));
  } else if (!outcome.error) {
    console.log(outcome.message);
  }
  if (outcome.error) throw outcome.error;
}

export async function cmdPr(args: string[], opts: PrOptions = {}): Promise<void> {
  const parsed = parsePrArgs(args, {
    format: opts.defaultFormat ?? "json",
  });
  if (parsed.start) return cmdPrStart(parsed, opts);
  const cfg = await loadConfig();
  let envelope: PrVortexReview;
  if (parsed.wait) {
    try {
      envelope = await pollPrVortexReview(
        cfg,
        parsed.owner,
        parsed.repo,
        parsed.prNumber,
        {
          timeoutMs: parsed.timeoutMs,
          intervalMs: opts.pollIntervalMs,
          afterSha: parsed.afterSha,
          pass: parsed.pass,
          afterPass: parsed.afterPass,
          signal: opts.signal,
          ...opts.poll,
          onTick(kind) {
            if (parsed.format === "json") console.error(kind === "retry" ? "?" : ".");
            else process.stdout.write(kind === "retry" ? "?" : ".");
          },
        },
      );
    } catch (err) {
      if (err instanceof PrReviewPollTimeoutError) {
        throw new CommandError(err.message, REVIEW_EXIT.timeout, "review_timeout");
      }
      throw err;
    }
    if (parsed.format === "pretty") console.log("");
  } else {
    envelope = await getPrVortexReview(
      parsed.owner,
      parsed.repo,
      parsed.prNumber,
      cfg,
      { signal: opts.signal, pass: parsed.pass, afterPass: parsed.afterPass },
    );
  }

  if (parsed.format === "json") {
    console.log(JSON.stringify(envelope, null, opts.mode === "shell" ? 2 : undefined));
  } else {
    printPretty(envelope);
  }
}
