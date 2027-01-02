import { ReadableStream } from "node:stream/web";
import { MERGESTORM_CLIENT_HEADER, apiFetch, parseRetryAfterSeconds, resolveClientHeader } from "../api.js";
import { apiBase, resolveApiKey, resolveChatId, type Config } from "../config.js";
import { invalidKeyError, isCommandErrorCode, plainServerText } from "../errors.js";
import { rejectOnAbort } from "../limited-fetch.js";
import { readBrowserQueue, type BrowserQueueStatus, type BrowserTurn } from "./browser-queue.js";
import { FrameDecoder, STATUS_FRAME, type Frame } from "./frames.js";

export type BoxSlots = 2 | 4;
export type BoxMachine = "linux" | "nvidia";
export type BoxRequest = { workspace_key: string; label: string; size: BoxSlots; machine?: BoxMachine };

export type GpuLeft = { remaining_minutes: number; limit_minutes: number; shared: boolean; resets_at: string };

export type Box = {
  id: string;
  workspace_key: string;
  label: string;
  size: number;
  machine?: BoxMachine;
  state: "waiting" | "running" | "ended";
  waiting_for: "server" | "slot" | "nvidia" | null;
  requested_at: string;
  end_reason: string | null;
  surge_minutes?: number | null;
  billing_hold?: "balance" | "cap" | null;
  gpu?: GpuLeft;
};

export type BoxSnapshot = { commit: string; tree: string };
export type BoxState = { snapshots: BoxSnapshot[]; runs: string[]; card?: string | null };
export type BoxRun = { id: string; state: string };
export type BoxFile = { path: string; size: number; mode: number | string };

export type SetupChoice = string | false | null;

export type RunRequest = {
  operation_id: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  setup: SetupChoice;
  timeout_seconds: number;
  snapshot?: string;
  fetch?: boolean;
};

export const LONG_POLL_SECONDS = 25;
export const MAX_TRANSFER_BYTES = 510 * 1024 ** 2;
const ROUTE = "/api/v1/boxes";
const BROWSER_QUEUE = `${ROUTE}/browser-queue`;
const CALL_TIMEOUT_MS = 30_000;
const IN_USE_TIMEOUT_MS = 10_000;
const SILENCE_LIMIT_MS = (LONG_POLL_SECONDS + 20) * 1000;
const UNPACK_LIMIT_MS = 300_000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MACHINE_ERROR = "box_error";

export class BoxApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly missingObjects: boolean;
  readonly retryAfterSeconds?: number;

  constructor(message: string, fields: { status: number; code?: string | null; missingObjects?: boolean; retryAfterSeconds?: number }) {
    super(message);
    this.name = "BoxApiError";
    this.status = fields.status;
    this.code = fields.code ?? null;
    this.missingObjects = fields.missingObjects ?? false;
    if (fields.retryAfterSeconds !== undefined) this.retryAfterSeconds = fields.retryAfterSeconds;
  }

  get queueFull(): boolean {
    return this.status === 429 && (this.code === "box_queue_full" || this.code === "too_many_boxes");
  }

  get retryable(): boolean {
    if (this.status === 500) return this.code !== MACHINE_ERROR;
    return !this.queueFull && (this.status === 0 || RETRYABLE_STATUSES.has(this.status));
  }
}

function connectionError(error: unknown): BoxApiError {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : null;
  const detail = cause || (error instanceof Error ? error.message : String(error));
  return new BoxApiError(`Lost the connection to Mergestorm: ${detail}`, { status: 0 });
}

function answerError(status: number, body: unknown, retryAfterSeconds?: number): BoxApiError {
  const row = (body && typeof body === "object" ? body : {}) as { error?: unknown; message?: unknown; missing?: unknown };
  const code = typeof row.error === "string" ? row.error : null;
  const message = typeof row.message === "string" && row.message ? row.message : code;
  return new BoxApiError(message ? plainServerText(message) : `Mergestorm answered HTTP ${status}`, {
    status,
    code,
    missingObjects: status === 409 && row.missing === true,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function silenceGuard(signal: AbortSignal | undefined, limitMs: number) {
  const silent = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  return {
    signal: signal ? AbortSignal.any([signal, silent.signal]) : silent.signal,
    listen(ms = limitMs) {
      clearTimeout(timer);
      timer = setTimeout(() => silent.abort(new Error("no answer in time")), ms);
    },
    pause() {
      clearTimeout(timer);
    },
  };
}

export type BoxApi = ReturnType<typeof createBoxApi>;

export function createBoxApi(cfg: Config, options: { silenceLimitMs?: number; unpackLimitMs?: number } = {}) {
  const silenceLimitMs = options.silenceLimitMs ?? SILENCE_LIMIT_MS;
  const unpackLimitMs = options.unpackLimitMs ?? UNPACK_LIMIT_MS;
  const boxRoute = (id: string) => `${ROUTE}/${encodeURIComponent(id)}`;
  const sharedRoute = (id: string) => `${boxRoute(id)}/http/browser/shared`;
  const runRoute = (id: string, run: string) => `${boxRoute(id)}/http/runs/${encodeURIComponent(run)}`;

  async function call<T>(method: "GET" | "POST", route: string, signal?: AbortSignal, json?: unknown, waitSeconds = 0, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    let answer;
    try {
      answer = await apiFetch(cfg, route, { method, signal, timeoutMs: timeoutMs + waitSeconds * 1000, ...(json !== undefined ? { json } : {}) });
    } catch (error) {
      if (signal?.aborted || isCommandErrorCode(error, "auth_invalid") || isCommandErrorCode(error, "missing_api_key")) throw error;
      throw connectionError(error);
    }
    if (answer.status !== 200) throw answerError(answer.status, answer.body, answer.retryAfterSeconds);
    return answer.body as T;
  }

  async function open(route: string, init: RequestInit & { duplex?: "half" }, signal: AbortSignal): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${resolveApiKey(cfg) ?? ""}`);
    headers.set(MERGESTORM_CLIENT_HEADER, resolveClientHeader(cfg));
    const chatId = resolveChatId(cfg);
    if (chatId) headers.set("x-mergestorm-chat-id", chatId);
    let response: Response;
    try {
      response = await rejectOnAbort(signal, fetch(`${apiBase(cfg)}${route}`, { ...init, headers, signal }));
      if (response.status === 200) return response;
      if (response.status === 401) throw invalidKeyError();
      const body = parsed(await rejectOnAbort(signal, response.text()));
      throw answerError(response.status, body, parseRetryAfterSeconds({ header: response.headers.get("retry-after"), body }));
    } catch (error) {
      if (error instanceof BoxApiError || isCommandErrorCode(error, "auth_invalid")) throw error;
      throw connectionError(error);
    }
  }

  async function* chunks(route: string, signal: AbortSignal | undefined, firstByteMs = silenceLimitMs): AsyncGenerator<Uint8Array> {
    const guard = silenceGuard(signal, silenceLimitMs);
    guard.listen(firstByteMs);
    try {
      const response = await open(route, {}, guard.signal);
      if (!response.body) return;
      const reader = response.body.getReader();
      try {
        for (;;) {
          guard.listen();
          const { done, value } = await rejectOnAbort(guard.signal, reader.read()).catch((error: unknown) => {
            throw connectionError(error);
          });
          guard.pause();
          if (done) return;
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      guard.pause();
    }
  }

  return {
    async checkNvidiaEligibility(signal: AbortSignal): Promise<void> {
      const reply = await call<{ eligible: unknown }>("GET", `${ROUTE}/nvidia-eligibility`, signal);
      if (reply?.eligible !== true) throw new Error("Could not verify NVIDIA access. No preview build started.");
    },
    async browserQueue(signal?: AbortSignal): Promise<BrowserQueueStatus> {
      const reply = await call<{ queue: unknown }>("GET", BROWSER_QUEUE, signal);
      const queue = readBrowserQueue(reply?.queue);
      if (queue.position !== null) throw new Error("Unexpected ticket position in browser queue summary");
      return queue;
    },
    async browserTurn(ticket: string, previous: BrowserTurn | undefined, signal: AbortSignal): Promise<BrowserTurn> {
      const wait = previous ? (previous.queue.position === 1 ? 5 : 12) : 0;
      const input = previous ? { action: "wait", ticket, revision: previous.revision, wait_s: wait } : { action: "join", ticket };
      const reply = await call<BrowserTurn>("POST", BROWSER_QUEUE, signal, input, wait);
      const queue = readBrowserQueue(reply?.queue);
      if (queue.position === null || typeof reply.revision !== "string" || !reply.revision) throw new Error("Invalid browser queue ticket response");
      return { queue, revision: reply.revision };
    },
    async leaveBrowserQueue(ticket: string, signal: AbortSignal): Promise<void> {
      const reply = await call<{ left: boolean }>("POST", BROWSER_QUEUE, signal, { action: "leave", ticket });
      if (reply?.left !== true) throw new Error("The server did not confirm that the request left the browser queue");
    },
    preview(id: string, folder: string, signal: AbortSignal) {
      return chunks(`${boxRoute(id)}/http/browser/export?${new URLSearchParams({ folder })}`, signal, unpackLimitMs);
    },
    async reservePreview(id: string, session: string, signal: AbortSignal): Promise<void> {
      const reply = await call<{ reserved: boolean }>("POST", `${sharedRoute(id)}/reserve`, signal, { session });
      if (reply?.reserved !== true) throw new Error("The machine did not confirm a browser reservation");
    },
    async importPreview(id: string, session: string, archive: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<void> {
      async function* upload() {
        yield Buffer.from(session);
        yield* archive;
      }
      const response = await open(`${sharedRoute(id)}/import`, {
        method: "POST", headers: { "Content-Type": "application/octet-stream" },
        body: ReadableStream.from(upload()) as unknown as BodyInit, duplex: "half",
      }, signal);
      const reply = await rejectOnAbort(signal, response.json()) as { imported?: boolean };
      if (reply?.imported !== true) throw new Error("The machine did not confirm the preview import");
    },
    async closePreview(id: string, session: string, signal: AbortSignal): Promise<void> {
      const reply = await call<{ closed: boolean }>("POST", `${sharedRoute(id)}/close`, signal, { session });
      if (reply?.closed !== true) throw new Error("The machine did not confirm browser cleanup");
    },
    async request(input: BoxRequest, signal?: AbortSignal): Promise<Box> {
      return (await call<{ box: Box }>("POST", ROUTE, signal, input)).box;
    },
    async list(signal?: AbortSignal): Promise<Box[]> {
      return (await call<{ boxes: Box[] }>("GET", ROUTE, signal)).boxes;
    },
    async get(id: string, waitSeconds: number, signal?: AbortSignal): Promise<Box> {
      return (await call<{ box: Box }>("GET", `${boxRoute(id)}?wait=${waitSeconds}`, signal, undefined, waitSeconds)).box;
    },
    async inUse(id: string, signal: AbortSignal): Promise<Box> {
      return (await call<{ box: Box }>("GET", `${boxRoute(id)}?wait=${LONG_POLL_SECONDS}&in_use=1`, signal, undefined, LONG_POLL_SECONDS, IN_USE_TIMEOUT_MS)).box;
    },
    async stop(id: string, signal?: AbortSignal): Promise<Box> {
      return (await call<{ box: Box }>("POST", `${boxRoute(id)}/stop`, signal)).box;
    },
    async state(id: string, signal?: AbortSignal): Promise<BoxState> {
      return call<BoxState>("GET", `${boxRoute(id)}/http/state`, signal);
    },
    async sync(id: string, target: { snapshot: string; head: string }, pack: AsyncIterable<Uint8Array> | null, signal?: AbortSignal): Promise<void> {
      const query = new URLSearchParams(target);
      const guard = silenceGuard(signal, silenceLimitMs);
      const sent = async function* (parts: AsyncIterable<Uint8Array>) {
        for await (const part of parts) {
          guard.listen();
          yield part;
        }
        guard.listen(unpackLimitMs);
      };
      guard.listen(pack ? silenceLimitMs : unpackLimitMs);
      try {
        const response = await open(
          `${boxRoute(id)}/http/sync?${query}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            ...(pack ? { body: ReadableStream.from(sent(pack)) as unknown as BodyInit, duplex: "half" as const } : { body: new Uint8Array(0) }),
          },
          guard.signal,
        );
        await rejectOnAbort(guard.signal, response.arrayBuffer()).catch((error: unknown) => {
          throw connectionError(error);
        });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw error;
      } finally {
        guard.pause();
      }
    },
    async startRun(id: string, request: RunRequest, signal?: AbortSignal): Promise<BoxRun> {
      return (await call<{ run: BoxRun }>("POST", `${boxRoute(id)}/http/runs`, signal, request)).run;
    },
    async stopRun(id: string, run: string, stopSignal: string, signal?: AbortSignal): Promise<void> {
      await call("POST", `${runRoute(id, run)}/stop`, signal, { signal: stopSignal });
    },
    async *readRun(id: string, run: string, since: number, signal?: AbortSignal): AsyncGenerator<Frame> {
      const decoder = new FrameDecoder();
      for await (const chunk of chunks(`${runRoute(id, run)}?since=${since}&wait=${LONG_POLL_SECONDS}`, signal)) {
        for (const frame of decoder.push(chunk)) {
          yield frame;
          if (frame.type === STATUS_FRAME) return;
        }
      }
      throw new BoxApiError("The answer from the box was cut short", { status: 0 });
    },
    async files(id: string, pattern: string, signal?: AbortSignal): Promise<BoxFile[]> {
      return (await call<{ files: BoxFile[] }>("GET", `${boxRoute(id)}/http/files?${new URLSearchParams({ pattern })}`, signal)).files;
    },
    file(id: string, filePath: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
      return chunks(`${boxRoute(id)}/http/file?${new URLSearchParams({ path: filePath })}`, signal);
    },
  };
}
