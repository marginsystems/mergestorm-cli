import { createHash, randomBytes, randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoxApiError, MAX_TRANSFER_BYTES, type BoxApi, type BoxRequest } from "./box-api.js";
import { describeBrowserQueue, type BrowserProgress, type BrowserTurn } from "./browser-queue.js";
import { systemClock, withRetry, type Clock } from "./retry.js";

const HOSTS: BoxRequest[] = [1, 2].map(n => ({
  machine: "nvidia",
  size: 2,
  label: `Shared NVIDIA previews ${n}`,
  workspace_key: createHash("sha256").update(`mergestorm/shared-nvidia-preview/v1/${n}`).digest("hex"),
}));

const ACCOUNT_REFUSALS = new Set(["balance", "cap", "gpu_daily_limit", "gpu_usage_unavailable", "nvidia_off", "unmetered_revoked"]);

type PreviewApi = Pick<BoxApi, "list" | "get" | "request" | "reservePreview" | "browserTurn" | "leaveBrowserQueue">;

export async function acquirePreview(
  api: PreviewApi, session: string, parent: AbortSignal, say: BrowserProgress,
  pending: (id?: string) => void, clock: Clock = systemClock,
): Promise<string> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(1_800_000)]);
  const ticket = randomBytes(32).toString("hex");
  let turn: BrowserTurn | undefined;
  let legacy = false;
  let initial = true;
  const next = async () => {
    if (legacy) return;
    turn = await withRetry(async () => {
      const first = initial;
      initial = false;
      try {
        return await api.browserTurn(ticket, turn, signal);
      } catch (error) {
        if (!(error instanceof BoxApiError)) throw error;
        if (first && ((error.status === 404 && error.code === "not_found") ||
                      (error.status === 405 && error.code === "method_not_allowed"))) {
          legacy = true;
          return;
        }
        if (error.code === "browser_queue_full") say("The NVIDIA browser queue is full. Retrying shortly.");
        throw error;
      }
    }, { clock, signal, giveUpMs: 30_000 });
    return turn;
  };
  signal.throwIfAborted();
  try {
    return await reserveWhenReady(api, session, signal, say, pending, clock, next);
  } finally {
    if (!legacy) {
      const cleanup = AbortSignal.timeout(4000);
      await withRetry(() => api.leaveBrowserQueue(ticket, cleanup), {
        signal: cleanup, clock, giveUpMs: 2000,
      }).catch(() => {});
    }
  }
}

async function reserveWhenReady(
  api: PreviewApi, session: string, signal: AbortSignal, say: BrowserProgress,
  pending: (id?: string) => void, clock: Clock, next: () => Promise<BrowserTurn | undefined>,
): Promise<string> {
  const retry = { clock, signal, giveUpMs: 30_000 };
  let previous = "";
  for (;;) {
    signal.throwIfAborted();
    const turn = await next();
    if (turn) {
      say(describeBrowserQueue(turn.queue), { ...turn.queue });
      signal.throwIfAborted();
      if (turn.queue.position !== 1) continue;
    }
    const live = await withRetry(() => api.list(signal), retry);
    const rank = (host: BoxRequest) => {
      const box = live.find(b => b.machine === "nvidia" && b.workspace_key === host.workspace_key);
      if (box?.end_reason) return 3;
      return box?.state === "running" ? 0 : box?.state === "waiting" ? 1 : 2;
    };
    let line = "Waiting for a free NVIDIA browser";
    const since = clock.now();
    for (const host of [...HOSTS].sort((a, b) => rank(a) - rank(b))) {
      try {
        let box = await withRetry(() => api.request(host, signal).catch((error: unknown) => {
          if (error instanceof BoxApiError && error.code === "box_stopping") return null;
          throw error;
        }), retry);
        if (!box) continue;
        if (box.machine !== "nvidia") throw new Error("The server did not assign an NVIDIA machine");
        if (box.state === "waiting") {
          line = "Waiting for an NVIDIA machine";
          if (!turn && line !== previous) say(line);
          previous = line;
          const id = box.id;
          box = await withRetry(() => api.get(id, turn ? 0 : 5, signal), retry);
          if (box.state === "waiting") break;
        }
        if (box.state === "ended") {
          if (box.end_reason && ACCOUNT_REFUSALS.has(box.end_reason)) {
            throw new BoxApiError(`NVIDIA machine ended (${box.end_reason})`, { status: 403, code: box.end_reason });
          }
          continue;
        }
        const id = box.id;
        pending(id);
        await withRetry(() => api.reservePreview(id, session, signal), retry);
        if (turn) say("NVIDIA browser slot reserved");
        return id;
      } catch (error) {
        if (!(error instanceof BoxApiError) || signal.aborted) throw error;
        if ((error.status === 409 && error.code === "browser_pool_full") || error.code === "box_stopping" ||
            error.code === "box_ended" || error.code === "box_not_found") {
          pending();
          continue;
        }
        if (error.queueFull) {
          pending();
          if (turn) {
            const queue = { ...turn.queue, reason: "queue_full" as const };
            say(describeBrowserQueue(queue), queue);
          }
          break;
        }
        throw error;
      }
    }
    if (turn) continue;
    if (line !== previous) say(line);
    previous = line;
    await clock.sleep(Math.max(250, 3000 - (clock.now() - since)), signal);
  }
}

export async function stagePreview(api: Pick<BoxApi, "preview">, id: string, folder: string, signal: AbortSignal, maxBytes = MAX_TRANSFER_BYTES): Promise<FileHandle> {
  const path = join(tmpdir(), "preview-" + randomUUID());
  const file = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    let size = 0;
    for await (const part of api.preview(id, folder, signal)) {
      if ((size += part.length) > maxBytes) throw new Error("Compressed preview exceeds 510 MiB");
      await file.writeFile(part);
    }
    if (!size) throw new Error("The preview archive was empty");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
