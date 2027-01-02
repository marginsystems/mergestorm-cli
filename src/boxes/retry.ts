import { setTimeout as delay } from "node:timers/promises";
import { BoxApiError } from "./box-api.js";

export type Clock = {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

export const backgroundClock: Clock = {
  now: systemClock.now,
  sleep: (ms, signal) => delay(ms, undefined, { ref: false, signal }),
};

export const GIVE_UP_MS = 180_000;
const LONGEST_PAUSE_MS = 15_000;

export function pauseBeforeRetry(failures: number, error: unknown): number {
  const asked = error instanceof BoxApiError ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
  return Math.min(Math.max(asked, 500 * 2 ** Math.min(failures, 10)), LONGEST_PAUSE_MS);
}

export function isRetryable(error: unknown): boolean {
  return error instanceof BoxApiError && error.retryable;
}

export async function withRetry<T>(
  attempt: () => Promise<T>,
  options: { clock: Clock; signal?: AbortSignal; giveUpMs?: number },
): Promise<T> {
  const giveUpMs = options.giveUpMs ?? GIVE_UP_MS;
  let firstFailureAt: number | null = null;
  for (let failures = 0; ; failures += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (options.signal?.aborted || !isRetryable(error)) throw error;
      firstFailureAt ??= options.clock.now();
      const pause = pauseBeforeRetry(failures, error);
      if (options.clock.now() + pause - firstFailureAt > giveUpMs) throw error;
      await options.clock.sleep(pause, options.signal);
    }
  }
}
