import { CommandError } from "./errors.js";

/** Default per-request timeout so a hung API cannot stall the shell/CI forever. */
export const DEFAULT_API_TIMEOUT_MS = 30_000;

const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Message prefix of the CommandError thrown when a request exceeds its timeout. */
export const API_TIMEOUT_PREFIX = "Request timed out after";

function isAbortLike(err: unknown): err is Error {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

/**
 * Combine an optional caller signal with a ref'd timeout.
 * (Built-in `AbortSignal.timeout` unrefs its timer, which can leave hung
 * fetches without a live timer in edge cases / tests.)
 */
function withRequestSignal(
  userSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): { signal: AbortSignal; dispose: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => {
    ac.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, Math.min(timeoutMs, MAX_TIMER_DELAY_MS));

  const onUserAbort = () => {
    ac.abort(userSignal!.reason);
  };
  if (userSignal) {
    if (userSignal.aborted) onUserAbort();
    else userSignal.addEventListener("abort", onUserAbort, { once: true });
  }

  return {
    signal: ac.signal,
    dispose: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    },
  };
}

/** Map hung-request aborts to CommandError; preserve caller cancel (Ctrl+C detach). */
function rethrowFetchAbort(err: unknown, timeoutMs: number): never {
  if (isAbortLike(err)) {
    if (err.name === "AbortError") throw err;
    throw new CommandError(
      `${API_TIMEOUT_PREFIX} ${Math.round(timeoutMs / 1000)}s. Check network connectivity and API status.`,
      1,
      "api_timeout",
    );
  }
  throw err;
}

export function rejectOnAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const settled = () => signal.removeEventListener("abort", abort);
    work.then(resolve, reject).finally(settled);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export async function fetchText(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ res: Response; text: string }> {
  const { signal, dispose } = withRequestSignal(init.signal, timeoutMs);
  const read = async () => {
    const res = await fetch(url, { ...init, signal });
    return { res, text: await res.text() };
  };
  try {
    return await rejectOnAbort(signal, read());
  } catch (err) {
    rethrowFetchAbort(err, timeoutMs);
  } finally {
    dispose();
  }
}
