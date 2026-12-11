import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.js";
import { API_TIMEOUT_PREFIX, DEFAULT_API_TIMEOUT_MS, LandedQueueReadError, readLandedQueueEntry } from "./api.js";
import { isTransientReviewPollError } from "./commands/review-client.js";
import type { MergeQueueEntryDto } from "./stack-dto.js";
import { stackWatchBackgroundCommand } from "./stack-watch-obligation.js";
import {
  pollStackWatch,
  StackWatchError,
  StackWatchTimeoutError,
  type StackWatchCursor,
  type StackWatchEnvelope,
} from "./stack-watch.js";

const STACK_WATCH_MARKER = "MS-WATCH";
export const STACK_WATCH_EXIT = { landed: 0, attention: 3, timeout: 5 } as const;
export const STACK_WATCH_SLICE_MS = 300_000;
const STACK_WATCH_RECHECK_MS = 30_000;
const STACK_WATCH_FAILED_RETRY_MS = 15_000;
const STACK_WATCH_RATE_LIMIT_WAIT_MS = 30_000;
const STACK_WATCH_TRANSIENT_WINDOW_MS = 15 * 60_000;
const STACK_WATCH_TRANSIENT_MAX_WAIT_MS = 60_000;

const TRANSIENT_WATCH_FAILURE = /HTTP (?:408|429|5\d\d)|snapshot missing|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|connection/i;

function isTransientWatchFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof LandedQueueReadError) return err.status === 408 || err.status === 429 || (err.status >= 500 && err.status <= 599);
  if (isTransientReviewPollError(err)) return true;
  if (err.cause !== undefined && isTransientReviewPollError(err.cause)) return true;
  return err.message.startsWith(API_TIMEOUT_PREFIX) || TRANSIENT_WATCH_FAILURE.test(err.message);
}

export type StackWatchUntil = "attention" | "landed";

export type StackWatchOutcome = "attention" | "landed" | "failed" | "timeout" | "aborted";

export type RunStackWatchOptions = {
  until?: StackWatchUntil;
  ignore?: readonly string[];
  maxMs?: number;
  json?: boolean;
  cursor?: StackWatchCursor;
  signal?: AbortSignal;
  write?: (line: string) => void;
  writeMarker?: (line: string) => void;
  writeNote?: (line: string) => void;
  poll?: typeof pollStackWatch;
  readLanded?: typeof readLandedQueueEntry;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
};

export type StackWatchLoopResult = {
  outcome: StackWatchOutcome;
  exitCode: number;
  envelope: StackWatchEnvelope | null;
  closingPrinted?: boolean;
};

export function stackWatchClosingSentence(
  stackId: string,
  outcome: Exclude<StackWatchOutcome, "landed">,
  envelope: StackWatchEnvelope | null,
): string {
  if (outcome === "timeout") return `Stopped watching stack ${stackId} after --max; it is not landed.`;
  if (outcome === "aborted") return `Stopped watching stack ${stackId}; it is not landed.`;
  if (outcome === "failed") return `Stopped watching stack ${stackId}: reads kept failing; it is not landed.`;
  if (envelope?.watch.reason === "not_found") {
    return `Stack ${stackId} was not found; landing is unconfirmed. Verify each PR before reporting it landed.`;
  }
  if (envelope?.watch.reason === "landing_unconfirmed") {
    return `Stack ${stackId} is gone, but landing is unconfirmed. Verify each PR before reporting it landed.`;
  }
  return `Stack ${stackId} needs attention; it is not landed.`;
}

const ELAPSED_MINUTES = /\b\d+m\b/g;

function blockerWithoutElapsedMinutes(blocker: string | null | undefined): string {
  return (blocker ?? "").replace(ELAPSED_MINUTES, "Nm");
}

function stackWatchAttentionKey(envelope: Pick<StackWatchEnvelope, "prNumber" | "headSha" | "blocker">): string {
  return `${envelope.prNumber ?? ""}|${envelope.headSha ?? ""}|${blockerWithoutElapsedMinutes(envelope.blocker)}`;
}

function stackWatchAttentionLine(envelope: StackWatchEnvelope): string {
  const restart = envelope.cursor.bounceId || envelope.cursor.ciFailureSeen || envelope.cursor.ciPendingSeenAt ||
    envelope.cursor.queueStalledSeenAt
    ? ` restart=${JSON.stringify(stackWatchBackgroundCommand(envelope.stackId, envelope.cursor))}` : "";
  return `${STACK_WATCH_MARKER} ATTENTION pr=${envelope.prNumber ?? "none"} head=${envelope.headSha ?? "none"} blocker=${JSON.stringify(envelope.blocker ?? "")} repair=${envelope.repair?.kind ?? "none"}${restart}`;
}

function stackWatchLandedLine(envelope: StackWatchEnvelope): string {
  return `${STACK_WATCH_MARKER} LANDED stack=${envelope.stackId} reason=${envelope.watch.reason}`;
}

export function stackWatchFailedLine(stackId: string, message: string): string {
  return `${STACK_WATCH_MARKER} ATTENTION failed stack=${stackId} error=${JSON.stringify(message)}`;
}

function stackWatchTimeoutLine(stackId: string, maxMs: number): string {
  return `${STACK_WATCH_MARKER} TIMEOUT stack=${stackId} after=${Math.round(maxMs / 60_000)}m`;
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof Error && err.name === "AbortError");
}

export async function runStackWatch(
  cfg: Config,
  stackId: string,
  opts: RunStackWatchOptions = {},
): Promise<StackWatchLoopResult> {
  const id = stackId.trim().toLowerCase();
  const until = opts.until ?? "attention";
  const ignore = opts.ignore ?? [];
  const write = opts.write ?? ((line: string) => console.log(line));
  const writeMarker = opts.json ? opts.writeMarker ?? ((line: string) => console.error(line)) : write;
  const poll = opts.poll ?? pollStackWatch;
  const readLanded = opts.readLanded ?? readLandedQueueEntry;
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  const deadline = opts.maxMs !== undefined ? now() + opts.maxMs : Number.POSITIVE_INFINITY;
  const writeNote = opts.writeNote ?? ((line: string) => console.error(line));
  const closingPrinted = !opts.json;
  const emit = (line: string, envelope: StackWatchEnvelope | null, outcome: StackWatchOutcome | null) => {
    if (closingPrinted && outcome && outcome !== "landed") writeNote(stackWatchClosingSentence(id, outcome, envelope));
    writeMarker(line);
    if (opts.json && outcome) write(JSON.stringify(envelope ?? { stackId: id, outcome }));
  };
  const pause = async (ms: number) => {
    const remaining = Math.min(ms, Math.max(0, deadline - now()));
    if (remaining > 0) await wait(remaining, opts.signal);
  };

  let cursor = opts.cursor;
  let failures = 0;
  let permanentFailures = 0;
  const seenPrs = new Set<number>();
  const notePrs = (envelope: StackWatchEnvelope) => {
    if (envelope.prNumber) seenPrs.add(envelope.prNumber);
    if (envelope.currentCandidate?.prNumber) seenPrs.add(envelope.currentCandidate.prNumber);
  };
  let transientSince: number | null = null;
  const ignoredKeys = new Map<string, string>();
  let reportedKey: string | null = null;

  const confirmedLanding = async (envelope: StackWatchEnvelope): Promise<StackWatchEnvelope> => {
    if (envelope.watch.reason !== "not_found") return envelope;
    failures = 0;
    permanentFailures = 0;
    transientSince = null;
    const unconfirmed = (failureMessage: string): StackWatchEnvelope => ({
      ...envelope,
      watch: {
        ...envelope.watch,
        reason: "landing_unconfirmed",
        message: `The stack is gone, but its landed merge queue entry could not be read: ${failureMessage}. Landing is unconfirmed. Confirm a matching landed merge queue entry or that the actual land PR merged into its land target before reporting it landed. A layer PR merged into the owned trunk does not confirm landing. The watch is done; do not report it landed.`,
      },
    });
    let entry: MergeQueueEntryDto | null = null;
    while (true) {
      if (now() >= deadline) return unconfirmed("The watch deadline was reached before landing confirmation");
      if (opts.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
      try {
        entry = await readLanded(cfg, id, {
          signal: opts.signal,
          timeoutMs: Math.min(DEFAULT_API_TIMEOUT_MS, deadline - now(),
            transientSince === null ? STACK_WATCH_TRANSIENT_WINDOW_MS : Math.max(1, STACK_WATCH_TRANSIENT_WINDOW_MS - (now() - transientSince))),
        });
        if (opts.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
        break;
      } catch (err) {
        if (isAbort(err, opts.signal)) throw err;
        let failureMessage = err instanceof Error ? err.message : String(err);
        if (isTransientWatchFailure(err)) {
          failures += 1;
          permanentFailures = 0;
          transientSince ??= now();
          const remaining = STACK_WATCH_TRANSIENT_WINDOW_MS - (now() - transientSince);
          if (remaining > 0) {
            const retryAfterSeconds = err instanceof LandedQueueReadError ? err.retryAfterSeconds : undefined;
            await pause(Math.min(remaining, retryAfterSeconds !== undefined
              ? Math.max(1_000, retryAfterSeconds * 1_000)
              : Math.min(STACK_WATCH_TRANSIENT_MAX_WAIT_MS, STACK_WATCH_FAILED_RETRY_MS * 2 ** Math.min(failures - 1, 4))));
            if (now() < deadline && now() - transientSince < STACK_WATCH_TRANSIENT_WINDOW_MS) continue;
            if (now() >= deadline) return unconfirmed(`The watch deadline was reached while retrying landing confirmation: ${failureMessage}`);
          }
          failureMessage = `Transient landing confirmation retry budget exhausted: ${failureMessage}`;
        }
        return unconfirmed(failureMessage);
      }
    }
    const enrolledHead = envelope.cursor?.enrolledHeadSha ?? null;
    const ours = Boolean(entry) && (
      entry!.landedPrNumbers.some((pr) => seenPrs.has(pr)) ||
      (enrolledHead !== null && entry!.verifyHeadSha === enrolledHead)
    );
    if (!entry || !ours) return envelope;
    return { ...envelope, watch: { ...envelope.watch, reason: "landed", message: `This stack is landed (merge queue landed #${entry.landedPrNumbers.join(", #")}). The watch is done; stop calling stack_wait for it.` } };
  };
  const finished = async (seen: StackWatchEnvelope): Promise<StackWatchLoopResult> => {
    const envelope = await confirmedLanding(seen);
    const landed = envelope.watch.reason === "landed";
    const outcome = landed ? "landed" : "attention";
    if (!opts.json) write(envelope.watch.message);
    emit(landed ? stackWatchLandedLine(envelope)
      : `${STACK_WATCH_MARKER} ATTENTION stack=${envelope.stackId} reason=${envelope.watch.reason}`, envelope, outcome);
    return { outcome, exitCode: landed ? STACK_WATCH_EXIT.landed : STACK_WATCH_EXIT.attention, envelope, closingPrinted };
  };
  const failed = async (
    message: string,
    envelope: StackWatchEnvelope | null,
    transient: boolean,
  ): Promise<StackWatchLoopResult | null> => {
    failures += 1;
    if (transient) {
      permanentFailures = 0;
      transientSince ??= now();
      if (now() - transientSince < STACK_WATCH_TRANSIENT_WINDOW_MS) {
        await pause(Math.min(STACK_WATCH_TRANSIENT_MAX_WAIT_MS, STACK_WATCH_FAILED_RETRY_MS * 2 ** Math.min(failures - 1, 4)));
        return null;
      }
    } else {
      permanentFailures += 1;
    }
    if (permanentFailures >= 2 || transient) {
      emit(stackWatchFailedLine(id, message), envelope, "failed");
      return { outcome: "failed", exitCode: STACK_WATCH_EXIT.attention, envelope, closingPrinted };
    }
    await pause(STACK_WATCH_FAILED_RETRY_MS);
    return null;
  };

  const unreadTooLong = (message: string, envelope: StackWatchEnvelope, since: number): StackWatchLoopResult | null => {
    transientSince ??= since;
    if (now() - transientSince < STACK_WATCH_TRANSIENT_WINDOW_MS) return null;
    emit(stackWatchFailedLine(id, `No stack read for 15 minutes: ${message}`), envelope, "failed");
    return { outcome: "failed", exitCode: STACK_WATCH_EXIT.attention, envelope, closingPrinted };
  };

  try {
    while (now() < deadline) {
      let envelope: StackWatchEnvelope;
      const sliceStartedAt = now();
      try {
        envelope = await poll(cfg, id, {
          timeoutMs: Math.min(STACK_WATCH_SLICE_MS, Math.max(0, deadline - now())),
          ...(cursor ? { cursor } : {}),
          signal: opts.signal,
        });
      } catch (err) {
        if (isAbort(err, opts.signal)) throw err;
        if (err instanceof StackWatchTimeoutError) {
          notePrs(err.lastEnvelope);
          cursor = err.lastEnvelope.cursor;
          failures = 0;
          permanentFailures = 0;
          if (err.lastEnvelope.status !== "failed") transientSince = null;
          else {
            const unread = unreadTooLong("No stack snapshot was read in a whole watch slice", err.lastEnvelope, sliceStartedAt);
            if (unread) return unread;
          }
          continue;
        }
        if (err instanceof StackWatchError && err.lastEnvelope.watch.done) {
          notePrs(err.lastEnvelope);
          return await finished(err.lastEnvelope);
        }
        if (err instanceof StackWatchError && err.lastEnvelope.status === "rate_limited") {
          if (err.readSnapshot) transientSince = now();
          else {
            const unread = unreadTooLong(err.message, err.lastEnvelope, sliceStartedAt);
            if (unread) return unread;
          }
          const retryAfterMs = err.retryAfterSeconds !== undefined ? Math.max(1_000, err.retryAfterSeconds * 1000) : STACK_WATCH_RATE_LIMIT_WAIT_MS;
          await pause(Math.min(retryAfterMs, Math.max(1_000, transientSince! + STACK_WATCH_TRANSIENT_WINDOW_MS - now())));
          continue;
        }
        const result = await failed(err instanceof Error ? err.message : String(err),
          err instanceof StackWatchError ? err.lastEnvelope : null, isTransientWatchFailure(err));
        if (result) return result;
        continue;
      }
      cursor = envelope.cursor;
      notePrs(envelope);
      if (envelope.watch.done) {
        return await finished(envelope);
      }
      failures = 0;
      permanentFailures = 0;
      transientSince = null;
      if (envelope.status === "attention") {
        const key = stackWatchAttentionKey(envelope);
        const blocker = (envelope.blocker ?? "").toLowerCase();
        for (const needle of ignore) {
          const normalizedNeedle = needle.trim().toLowerCase();
          if (normalizedNeedle && blocker.includes(normalizedNeedle) && !ignoredKeys.has(normalizedNeedle)) {
            ignoredKeys.set(normalizedNeedle, key);
          }
        }
        const silent = [...ignoredKeys.values()].includes(key) || key === reportedKey;
        if (!silent) {
          emit(stackWatchAttentionLine(envelope), envelope, until === "attention" ? "attention" : null);
          if (until === "attention") return { outcome: "attention", exitCode: STACK_WATCH_EXIT.attention, envelope, closingPrinted };
          reportedKey = key;
        }
      }
      await pause(STACK_WATCH_RECHECK_MS);
    }
  } catch (err) {
    if (isAbort(err, opts.signal)) {
      if (opts.json) write(JSON.stringify({ stackId: id, outcome: "aborted" }));
      return { outcome: "aborted", exitCode: 130, envelope: null };
    }
    throw err;
  }
  emit(stackWatchTimeoutLine(id, opts.maxMs ?? 0), null, "timeout");
  return { outcome: "timeout", exitCode: STACK_WATCH_EXIT.timeout, envelope: null, closingPrinted };
}
