import { createHash, randomBytes, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { apiFetch } from "../api.js";
import { BOX_SIZES } from "../commands/run.js";
import type { Config } from "../config.js";
import { plainServerText } from "../errors.js";
import { BoxApiError, createBoxApi, type BoxApi, type SetupChoice } from "./box-api.js";
import { exitCodeOf, followRun } from "./follow-run.js";
import { getBox } from "./get-box.js";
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
  | { type: "wait"; ms: number };

export type BrowserFrame = {
  image: string;
  mimeType: "image/jpeg" | "image/png";
  renderer: string | null;
  title: string;
  url: string;
  errors: string[];
  text: string;
  width: number;
  height: number;
  lastOperationId?: string;
};

export type BrowserOptions = {
  cwd: string;
  size?: keyof typeof BOX_SIZES;
  folder?: string;
  url?: string;
  setup?: string | false;
  command?: string;
  width?: number;
  height?: number;
};

export type BrowserConnection = {
  boxId: string;
  snapshot: string;
  frame: BrowserFrame;
  capture: (actions: BrowserAction[], operationId: string, signal?: AbortSignal) => Promise<BrowserFrame>;
  close: () => Promise<void>;
};

export type BrowserClient = {
  open: (input: BrowserOptions, signal: AbortSignal, progress: (message: string) => void) => Promise<BrowserConnection>;
};

export class BrowserCleanupError extends BoxApiError {
  constructor(message: string, readonly boxId: string, readonly retry: () => Promise<void>) {
    super(`${message}. Cleanup unconfirmed. Retry browser_close or use box_stop with box_id ${boxId}.`, {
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

async function frameFrom(cfg: Config, boxId: string, route: "open" | "capture", json: object, signal?: AbortSignal): Promise<BrowserFrame> {
  const response = await apiFetch(cfg, `/api/v1/boxes/${encodeURIComponent(boxId)}/http/browser/${route}`, {
    method: "POST", json, signal, timeoutMs: route === "open" ? 125_000 : 45_000,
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

async function release(api: BoxApi, id: string): Promise<void> {
  const signal = AbortSignal.timeout(15_000);
  try {
    await withRetry(() => api.stop(id, signal), { signal, clock: systemClock, giveUpMs: 10_000 });
  } catch (error) {
    if (!(error instanceof BoxApiError && (error.status === 410 || error.status === 404))) throw error;
  }
}

export function createBrowserClient(cfg: Config): BrowserClient {
  const api = createBoxApi(cfg);
  return {
    async open(input, signal, say) {
      const { machine, slots } = BOX_SIZES[input.size ?? "large"];
      const { root, prefix } = await findWorktree(input.cwd, signal);
      const session = randomBytes(32).toString("hex");
      const key = await boxKey(root, machine);
      const workspace = {
        workspace_key: createHash("sha256").update(`${key}\nbrowser\n${randomUUID()}`).digest("hex"),
        label: `browser · ${await workspaceLabel(root)}`.slice(0, 200),
        size: slots,
        machine,
      };
      say("Taking a worktree snapshot");
      const source = await takeSnapshot(root, signal);
      const clock = systemClock;
      let assigned: string | undefined;
      try {
        say("Requesting a private browser machine");
        const box = await getBox({ api, clock, signal, workspace, waitSeconds: 1800, say, onBox: (box) => { assigned = box.id; } });
        const boxId = box.id;
        say("Sending the snapshot to the browser machine");
        await syncSource({ api, boxId, source, clock, signal, say });
        if (input.command || typeof input.setup === "string") {
          say("Preparing the preview on the machine");
          await prepare(api, boxId, signal, prefix, input.command ?? "true", input.setup ?? null);
        }
        if (machine === "linux") {
          say("Installing Chromium on the Linux machine");
          await prepare(api, boxId, signal, "", INSTALL, false);
        }
        say("Opening the muted browser");
        const frame = await frameFrom(cfg, boxId, "open", {
          session, width: input.width ?? 1280, height: input.height ?? 720,
          folder: input.folder === undefined ? undefined : posix.join(prefix, input.folder),
          url: input.url,
        }, signal);
        signal.throwIfAborted();
        if (machine === "nvidia" && !/\bnvidia\b/i.test(frame.renderer ?? "")) throw new Error("Chrome did not confirm NVIDIA rendering");
        return {
          boxId, snapshot: source.commit, frame,
          capture: (actions, operationId, signal) => frameFrom(cfg, boxId, "capture", { session, actions, operation_id: operationId }, signal),
          close: () => release(api, boxId),
        };
      } catch (error) {
        if (assigned) {
          const boxId = assigned;
          await release(api, boxId).catch(() => {
            throw new BrowserCleanupError(error instanceof Error ? error.message : "Browser failed to start", boxId, () => release(api, boxId));
          });
        }
        throw error;
      }
    },
  };
}
