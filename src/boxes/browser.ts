import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { apiFetch } from "../api.js";
import { BOX_SIZES } from "../commands/run.js";
import type { Config } from "../config.js";
import { plainServerText } from "../errors.js";
import { BoxApiError, createBoxApi, type BoxApi, type SetupChoice } from "./box-api.js";
import { keepInUse } from "./box-in-use.js";
import { acquirePreview, stagePreview } from "./browser-pool.js";
import type { BrowserProgress, BrowserQueueStatus } from "./browser-queue.js";
import { exitCodeOf, followRun } from "./follow-run.js";
import { getBox } from "./get-box.js";
import { gitText } from "./git-run.js";
import { systemClock, withRetry } from "./retry.js";
import { findWorktree, takeSnapshot } from "./snapshot.js";
import { syncSource } from "./sync.js";
import { boxKey, workspaceLabel } from "./workspace.js";

export type BrowserAction =
  | { type: "keyDown" | "keyUp" | "press"; key: string }
  | { type: "move" | "click"; x: number; y: number }
  | { type: "mouseDown" | "mouseUp"; button: "left" | "middle" | "right" }
  | { type: "wheel"; deltaX: number; deltaY: number }
  | { type: "text"; text: string }
  | { type: "wait"; ms: number }
  | { type: "waitFor"; text: string; gone?: boolean; ms: number }
  | { type: "navigate"; path: string }
  | { type: "reload" };

export type BrowserElement = {
  role: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  disabled?: true;
  checked?: true;
};

export type BrowserFrame = {
  image: string;
  mimeType: "image/jpeg" | "image/png";
  renderer: string | null;
  title: string;
  url: string;
  errors: string[];
  text: string;
  elements?: BrowserElement[];
  width: number;
  height: number;
  stopped?: string;
  lastOperationId?: string;
};

export type BrowserOptions = {
  cwd: string;
  size?: keyof typeof BOX_SIZES;
  folder?: string;
  path?: string;
  cross_origin_isolated?: boolean;
  url?: string;
  setup?: string | false;
  command?: string;
  width?: number;
  height?: number;
};

export type BrowserConnection = {
  boxId: string;
  shared?: boolean;
  snapshot: string;
  frame: BrowserFrame;
  capture: (actions: BrowserAction[], operationId: string, signal?: AbortSignal) => Promise<BrowserFrame>;
  close: () => Promise<void>;
};

export type BrowserClient = {
  open: (input: BrowserOptions, signal: AbortSignal, progress: BrowserProgress) => Promise<BrowserConnection>;
};

export class BrowserCleanupError extends BoxApiError {
  constructor(message: string, readonly boxId: string, readonly retry: () => Promise<void>, readonly shared = false) {
    super(`${message}. Cleanup unconfirmed. Retry browser_close${shared ? "" : ` or use box_stop with box_id ${boxId}`}.`, {
      status: 0, code: "browser_cleanup_unconfirmed",
    });
  }
}

const INSTALL = "cd /tmp && PLAYWRIGHT_BROWSERS_PATH=/tmp/mergestorm-browser npx --yes playwright@1.66.0 install --no-shell chromium";

async function prepare(api: BoxApi, boxId: string, signal: AbortSignal, cwd: string, command: string, setup: SetupChoice): Promise<void> {
  const runId = randomUUID();
  const request = { operation_id: runId, command, cwd, setup, timeout_seconds: 900, env: {} };
  const clock = systemClock;
  await withRetry(() => api.startRun(boxId, request, signal), { clock, signal });
  let tail = "";
  const log = new Writable({
    write(chunk: Buffer, _, done) {
      tail = (tail + chunk.toString("utf8")).slice(-2000);
      done();
    },
  });
  const result = await followRun({ api, boxId, runId, stdout: log, stderr: log, clock, signal });
  const code = exitCodeOf(result);
  if (code !== 0) throw new Error(`Remote browser preparation exited with ${code}. ${plainServerText(tail)}`);
}

async function frameFrom(cfg: Config, boxId: string, route: `${"" | "shared/"}${"open" | "capture"}`, json: object, signal?: AbortSignal): Promise<BrowserFrame> {
  const response = await apiFetch(cfg, `/api/v1/boxes/${encodeURIComponent(boxId)}/http/browser/${route}`, {
    method: "POST", json, signal, timeoutMs: route.endsWith("open") ? 125_000 : 45_000,
  });
  const body = response.body as { error?: string; message?: string; frame?: BrowserFrame } | null;
  if (response.status !== 200) {
    const message = body?.message ?? body?.error ?? `Browser request failed (HTTP ${response.status})`;
    throw new BoxApiError(plainServerText(message), { status: response.status, code: body?.error });
  }
  const frame = body?.frame;
  if (!frame || typeof frame.image !== "string" || !frame.image || frame.image.length > 6_000_000 ||
      (frame.mimeType !== "image/jpeg" && frame.mimeType !== "image/png")) {
    throw new Error("The box returned an invalid browser image");
  }
  return frame;
}

async function release(api: BoxApi, id: string, session?: string): Promise<void> {
  const signal = AbortSignal.timeout(15_000);
  try {
    await withRetry(async () => {
      if (session) await api.closePreview(id, session, signal);
      else await api.stop(id, signal);
    }, { signal, clock: systemClock, giveUpMs: 10_000 });
  } catch (error) {
    if (!(error instanceof BoxApiError && (error.status === 410 || error.status === 404 && (!session || error.code === "box_not_found")))) throw error;
  }
}

export function getBrowserQueue(cfg: Config, signal?: AbortSignal): Promise<BrowserQueueStatus> {
  return createBoxApi(cfg).browserQueue(signal);
}

function validPage({ folder, path, cross_origin_isolated: isolated }: BrowserOptions): boolean {
  if (folder === undefined) return path === undefined && !isolated;
  if (path === undefined) return true;
  const base = "http://files";
  return path.length <= 2048 && /^\/(?![\\/])/.test(path) && URL.canParse(path, base) && new URL(path, base).origin === base;
}

export function createBrowserClient(cfg: Config): BrowserClient {
  const api = createBoxApi(cfg);
  return {
    async open(input, signal, say) {
      const { machine, slots } = BOX_SIZES[input.size ?? "large"];
      if (machine === "nvidia" && input.folder === undefined && (input.command || typeof input.setup === "string")) {
        throw new Error("NVIDIA build commands and setup scripts require a static folder. Omit them to open a URL.");
      }
      if (!validPage(input)) throw new Error("path and cross_origin_isolated need a folder, and path starts with one /, for example /game.html.");
      const { root, prefix } = await findWorktree(input.cwd, signal);
      if (machine === "nvidia" && input.folder !== undefined) {
        say("Checking NVIDIA access before building the preview");
        await api.checkNvidiaEligibility(signal);
      }
      const session = randomBytes(32).toString("hex");
      const shared = machine === "nvidia";
      const clock = systemClock;
      let dedicated: string | undefined;
      let pooled: string | undefined;
      let archive: FileHandle | undefined;
      const over = new AbortController();
      const folder = input.folder === undefined ? undefined : posix.join(prefix, input.folder);
      const linux = async () => {
        say("Taking a worktree snapshot");
        const source = await takeSnapshot(root, signal);
        let boxId: string;
        try {
          say(shared ? "Requesting a private Linux preview builder" : "Requesting a private browser machine");
          const key = await boxKey(root, "linux");
          const workspace = {
            workspace_key: createHash("sha256").update(`${key}\nbrowser\n${randomUUID()}`).digest("hex"),
            label: `browser · ${await workspaceLabel(root)}`.slice(0, 200),
            size: slots, machine: "linux" as const,
          };
          const box = await getBox({ api, clock, signal, workspace, waitSeconds: 1800, say, onBox: (box) => { dedicated = box.id; } });
          boxId = box.id;
          void keepInUse(api, boxId, over.signal);
          say("Sending the snapshot to Linux");
          await syncSource({ api, boxId, source, clock, signal, say });
        } finally {
          await source.dispose();
        }
        if (input.command || typeof input.setup === "string") {
          say("Preparing the preview on the machine");
          await prepare(api, boxId, signal, prefix, input.command ?? "true", input.setup ?? null);
        }
        return { boxId, snapshot: source.commit };
      };
      try {
        let boxId: string;
        let snapshot: string;
        if (shared) {
          if (folder !== undefined) {
            const builder = await linux();
            snapshot = builder.snapshot;
            say("Collecting the static preview");
            archive = await stagePreview(api, builder.boxId, folder, signal);
            await release(api, builder.boxId);
            dedicated = undefined;
          } else {
            snapshot = await gitText(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, signal });
          }
          say("Reserving an isolated NVIDIA browser");
          boxId = await acquirePreview(api, session, signal, say, id => { pooled = id; });
          signal.throwIfAborted();
          if (archive) {
            say("Sending the static preview to the browser");
            const upload = AbortSignal.any([signal, AbortSignal.timeout(270_000)]);
            const body = archive.createReadStream({ start: 0, autoClose: false, signal: upload });
            try {
              await api.importPreview(boxId, session, body, upload);
            } finally {
              body.destroy();
            }
          }
        } else {
          ({ boxId, snapshot } = await linux());
          say("Installing Chromium on the Linux machine");
          await prepare(api, boxId, signal, "", INSTALL, false);
        }
        say("Opening the muted browser");
        const frame = await frameFrom(cfg, boxId, shared ? "shared/open" : "open", {
          session, width: input.width ?? 1280, height: input.height ?? 720,
          folder: shared && archive ? "." : folder,
          path: input.path, cross_origin_isolated: input.cross_origin_isolated,
          url: input.url,
        }, signal);
        signal.throwIfAborted();
        if (shared && !/\bnvidia\b/i.test(frame.renderer ?? "")) throw new Error("Chrome did not confirm NVIDIA rendering");
        return {
          boxId, shared, snapshot, frame,
          capture: (actions, operationId, signal) => frameFrom(cfg, boxId, shared ? "shared/capture" : "capture", { session, actions, operation_id: operationId }, signal),
          close: () => release(api, boxId, shared ? session : undefined),
        };
      } catch (error) {
        const boxId = pooled ?? dedicated;
        if (boxId) {
          const retry = () => release(api, boxId, pooled ? session : undefined);
          await retry().catch(() => {
            throw new BrowserCleanupError(error instanceof Error ? error.message : "Browser failed to start", boxId, retry, !!pooled);
          });
        }
        throw error;
      } finally {
        over.abort();
        await archive?.close().catch(() => {});
      }
    },
  };
}
