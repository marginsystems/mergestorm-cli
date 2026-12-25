import { LONG_POLL_SECONDS, type Box, type BoxApi, type BoxRequest } from "./box-api.js";
import { withRetry, type Clock } from "./retry.js";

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

function endedText(reason: string | null): string {
  if (reason === "balance") return "No Surge minutes left. Buy minutes in Usage & Billing on mergestorm.ai.";
  if (reason === "cap") return "The Surge spend cap is reached. Raise it in Settings → CI runners on mergestorm.ai.";
  return `The box ended before it was ready${reason ? ` (${reason})` : ""}.`;
}

export async function getBox(options: GetBoxOptions): Promise<Box> {
  const { api, clock, signal } = options;
  const deadline = clock.now() + options.waitSeconds * 1000;
  const secondsLeft = (): number => {
    const left = deadline - clock.now();
    if (left <= 0) throw new NoBoxError(`No machine was free within ${options.waitSeconds} seconds.`);
    return Math.ceil(left / 1000);
  };
  let box = await withRetry(() => api.request(options.workspace, signal), { clock, signal, giveUpMs: FIRST_ANSWER_LIMIT_MS });
  options.onBox?.(box);
  if (options.workspace.machine === "nvidia" && box.machine !== "nvidia") {
    await api.stop(box.id, signal).catch(() => {});
    throw new NoBoxError("The server has no NVIDIA machines yet");
  }
  let lastLine = "";
  while (box.state === "waiting") {
    secondsLeft();
    const line = waitingLine(box);
    if (line !== lastLine) options.say(line);
    lastLine = line;
    const askedAt = clock.now();
    const id = box.id;
    box = await withRetry(() => api.get(id, Math.min(LONG_POLL_SECONDS, secondsLeft()), signal), { clock, signal });
    options.onBox?.(box);
    if (box.state === "waiting" && clock.now() - askedAt < 1000) await clock.sleep(1000, signal);
  }
  if (box.state === "ended") {
    throw new NoBoxError(endedText(box.end_reason));
  }
  return box;
}
