import { BoxApiError, type BoxApi } from "./box-api.js";
import { backgroundClock, pauseBeforeRetry, type Clock } from "./retry.js";

const SHORTEST_ROUND_MS = 10_000;
const GAP_MS = 1000;
const REFUSALS = new Set([401, 403, 404, 410]);

export async function keepInUse(api: Pick<BoxApi, "inUse">, boxId: string, signal: AbortSignal, clock: Clock = backgroundClock): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    const askedAt = clock.now();
    let pause: number;
    try {
      const { state } = await api.inUse(boxId, signal);
      if (state === "ended") return;
      failures = 0;
      pause = Math.max(GAP_MS, askedAt + SHORTEST_ROUND_MS - clock.now());
    } catch (error) {
      if (!(error instanceof BoxApiError) || REFUSALS.has(error.status)) return;
      pause = pauseBeforeRetry(failures, error);
      failures += 1;
    }
    await clock.sleep(pause, signal).catch(() => {});
  }
}
