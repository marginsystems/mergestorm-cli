import { BoxApiError, LONG_POLL_SECONDS, type Box, type BoxApi, type BoxRequest, type GpuLeft } from "./box-api.js";
import { END_REASONS } from "./end-reasons.js";
import { pauseBeforeRetry, withRetry, type Clock } from "./retry.js";

const FIRST_ANSWER_LIMIT_MS = 30_000;

export class NoBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoBoxError";
  }
}

export type GetBoxOptions = {
  api: BoxApi;
  workspace: BoxRequest;
  waitSeconds: number;
  clock: Clock;
  signal?: AbortSignal;
  say: (line: string) => void;
  onBox?: (box: Box) => void;
};

function waitingLine(box: Box): string {
  if (box.waiting_for === "nvidia") return "waiting for an NVIDIA machine; when AWS has none free this can take a while";
  return box.waiting_for === "server" ? "a new machine is starting (about a minute)" : "waiting for a free machine";
}

function timeLeftLine({ remaining_minutes, limit_minutes, shared }: GpuLeft): string {
  return `${remaining_minutes} of ${limit_minutes} GPU minutes left today${shared ? " for all accounts together" : ""}; the machine stops when they run out`;
}

function endedText(reason: string | null): string {
  if (reason === "balance") return "No Surge minutes left. Buy minutes in Usage & Billing on mergestorm.ai.";
  if (reason === "cap") return "The Surge spend limit is reached. Raise it on the Cloud page: https://mergestorm.ai/dashboard?view=cloud";
  const known = END_REASONS.get(reason);
  if (known) return `The box ended before it was ready: ${known}.`;
  return `The box ended before it was ready${reason ? ` (${reason})` : ""}.`;
}

async function requestBox(options: GetBoxOptions, remainingMs: () => number): Promise<Box> {
  const { api, clock, signal } = options;
  for (let failures = 0; ; failures += 1) {
    signal?.throwIfAborted();
    const giveUpMs = options.waitSeconds === 0 ? 0 : Math.min(FIRST_ANSWER_LIMIT_MS, remainingMs());
    try {
      return await withRetry(() => api.request(options.workspace, signal), { clock, signal, giveUpMs });
    } catch (error) {
      if (!(error instanceof BoxApiError && error.queueFull)) throw error;
      const pause = Math.min(remainingMs(), pauseBeforeRetry(failures, error));
      if (failures === 0) options.say("waiting for space in the machine queue");
      await clock.sleep(pause, signal);
    }
  }
}

async function waitForBox(options: GetBoxOptions, remainingMs: () => number): Promise<Box> {
  const { api, clock, signal } = options;
  let box = await requestBox(options, remainingMs);
  options.onBox?.(box);
  if (options.workspace.machine === "nvidia" && box.machine !== "nvidia") {
    await api.stop(box.id, signal).catch(() => {});
    throw new NoBoxError("The server has no NVIDIA machines yet");
  }
  if (box.gpu) options.say(timeLeftLine(box.gpu));
  let lastLine = "";
  while (box.state === "waiting") {
    remainingMs();
    const line = waitingLine(box);
    if (line !== lastLine) options.say(line);
    lastLine = line;
    const askedAt = clock.now();
    const id = box.id;
    box = await withRetry(() => api.get(id, Math.min(LONG_POLL_SECONDS, Math.ceil(remainingMs() / 1000)), signal), { clock, signal });
    options.onBox?.(box);
    if (box.state === "waiting" && clock.now() - askedAt < 1000) await clock.sleep(Math.min(1000, remainingMs()), signal);
  }
  if (box.state === "ended") {
    throw new NoBoxError(endedText(box.end_reason));
  }
  return box;
}

export async function getBox(options: GetBoxOptions): Promise<Box> {
  const waitMs = options.waitSeconds * 1000;
  const deadline = options.clock.now() + waitMs;
  const expired = () => new NoBoxError(`No machine was free within ${options.waitSeconds} seconds.`);
  const remainingMs = () => {
    const left = deadline - options.clock.now();
    if (left <= 0) throw expired();
    return left;
  };
  if (waitMs === 0 || waitMs > 2_147_483_647) return waitForBox(options, remainingMs);
  const timeout = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(expired()), waitMs).unref();
  try {
    return await waitForBox({ ...options, signal }, remainingMs);
  } finally {
    clearTimeout(timer);
  }
}
