import type { Writable } from "node:stream";
import type { BoxApi } from "./box-api.js";
import { STATUS_FRAME, STDERR_FRAME, STDOUT_FRAME, outputBytes, type Frame } from "./frames.js";
import { GIVE_UP_MS, isRetryable, pauseBeforeRetry, type Clock } from "./retry.js";

export const TIMEOUT_EXIT = 124;

const TIMEOUT_STATES = new Set(["timeout", "timed_out", "timedout"]);
const ENDED_STATES = new Set([...TIMEOUT_STATES, "exited", "ended", "finished", "completed", "done", "failed", "error", "killed", "stopped", "canceled", "cancelled", "lost"]);
const LINUX_SIGNALS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10,
  SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGXCPU: 24, SIGXFSZ: 25, SIGSYS: 31,
};

export type RunStatus = {
  state: string;
  exit_code: number | null;
  signal: string | number | null;
  next: number;
};

export class LostRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LostRunError";
  }
}

export class OutputClosedError extends Error {
  constructor() {
    super("The output was closed");
    this.name = "OutputClosedError";
  }
}

export function runHasEnded(status: RunStatus): boolean {
  return typeof status.exit_code === "number" || (status.signal ?? null) !== null || ENDED_STATES.has(status.state);
}

export function runTimedOut(status: RunStatus): boolean {
  return TIMEOUT_STATES.has(status.state);
}

export function exitCodeOf(status: RunStatus): number {
  if (runTimedOut(status)) return TIMEOUT_EXIT;
  if (typeof status.exit_code === "number") return status.exit_code;
  const signal = typeof status.signal === "string" ? LINUX_SIGNALS[status.signal] : status.signal;
  if (typeof signal === "number") return 128 + signal;
  throw new LostRunError(`The box did not say how the command ended (${status.state}).`);
}

function write(stream: Writable, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(data, (error) => (error ? reject(new OutputClosedError()) : resolve()));
  });
}

function readStatus(frame: Frame): RunStatus {
  try {
    return JSON.parse(frame.data.toString("utf8")) as RunStatus;
  } catch {
    throw new LostRunError("The box sent a status this CLI cannot read.");
  }
}

export type FollowOptions = {
  api: BoxApi;
  boxId: string;
  runId: string;
  stdout: Writable;
  stderr: Writable;
  clock: Clock;
  signal?: AbortSignal;
  giveUpMs?: number;
};

export async function followRun(options: FollowOptions): Promise<RunStatus> {
  const { api, clock, signal } = options;
  const giveUpMs = options.giveUpMs ?? GIVE_UP_MS;
  let offset = 0;
  let lastGoodAt = clock.now();
  let failures = 0;
  for (;;) {
    const askedAt = clock.now();
    const askedFrom = offset;
    try {
      for await (const frame of api.readRun(options.boxId, options.runId, offset, signal)) {
        failures = 0;
        if (frame.type === STDOUT_FRAME) await write(options.stdout, frame.data);
        if (frame.type === STDERR_FRAME) await write(options.stderr, frame.data);
        offset += outputBytes(frame);
        lastGoodAt = clock.now();
        if (frame.type !== STATUS_FRAME) continue;
        const status = readStatus(frame);
        if (Number.isSafeInteger(status.next) && status.next >= 0) offset = status.next;
        if (runHasEnded(status)) return status;
      }
      if (offset === askedFrom && clock.now() - askedAt < 1000) await clock.sleep(500, signal);
    } catch (error) {
      if (signal?.aborted || !isRetryable(error)) throw error;
      const pause = pauseBeforeRetry(failures, error);
      failures += 1;
      if (clock.now() + pause - lastGoodAt > giveUpMs) {
        throw new LostRunError(`No answer from the box for ${Math.round(giveUpMs / 1000)} seconds.`);
      }
      await clock.sleep(pause, signal);
    }
  }
}
