import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { apiFetch, getSettings, type ApiFetchResult } from "../api.js";
import { buildCheckoutArchive, commitDiff } from "../checkout-archive.js";
import type { Config } from "../config.js";
import { CommandError, REVIEW_EXIT } from "../errors.js";
import { git, repoRoot } from "../git.js";
import { isInsideFolder } from "../inside-folder.js";
import {
  MAX_REPLAYED_JOB_RESUBMITS,
  isResubmittedReplay,
  isTransientReviewPollError,
  postReviewRequest,
  reviewSource,
  sleep,
  type ReviewSource,
  type SubmitReviewOptions,
  type SubmittedReview,
} from "./review-client.js";
import { pinAnswered } from "../teams.js";

export const SWARM_MAX_POLL_TIMEOUT_MS = 30 * 60_000;
const CHECKOUT_UPLOAD_TIMEOUT_MS = 6 * 60_000;
const PLAN_REFUSAL = {
  error: "vortex_swarm_plan_required",
  message: "Swarm Max needs a paid plan or pack credits. If you have one, your plan could not be checked just now; try again shortly. Nothing was uploaded.",
};
const MAX_SUBMIT_RETRIES = 2;
const MAX_SUBMIT_RETRY_WAIT_MS = 60_000;

export type SwarmMaxInput = ReviewSource & {
  baseLabel: string;
  headLabel: string;
  root: string;
  headCommit: string;
  diff: Buffer;
};

export type SubmitSwarmMaxOptions = Omit<SubmitReviewOptions, "swarm"> & {
  onProgress?: (message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

async function assertRepositoryInside(root: string, sandboxRoot: string): Promise<void> {
  if (!isInsideFolder(await realpath(path.resolve(sandboxRoot)), root)) {
    throw new CommandError(
      "Swarm Max reads the whole repository, so the repository root must be inside the configured sandbox root",
      REVIEW_EXIT.usage,
      "usage",
    );
  }
}

export async function collectSwarmMaxInput(
  base: string,
  head: string,
  cwd = process.cwd(),
  sandboxRoot?: string,
): Promise<SwarmMaxInput | null> {
  let root: string;
  let headCommit: string;
  let diff: Buffer;
  try {
    root = repoRoot(cwd);
    if (sandboxRoot) await assertRepositoryInside(root, sandboxRoot);
    headCommit = git(["rev-parse", "--verify", "--quiet", `${head}^{commit}`], root).trim();
    if (!/^[0-9a-f]{40,64}$/.test(headCommit)) throw new Error(`${head} is not a commit`);
    diff = commitDiff(root, base, headCommit);
  } catch (err) {
    if (err instanceof CommandError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new CommandError(
      `Could not diff ${base}...${head}: ${detail}. Try \`mergestorm review <base>\` with your trunk branch.`,
      REVIEW_EXIT.usage,
      "usage",
    );
  }
  if (!diff.toString("latin1").trim()) return null;
  return { ...reviewSource(cwd), baseLabel: base, headLabel: head, root, headCommit, diff };
}

function swarmMaxIdempotencyKey(
  input: SwarmMaxInput,
  opts: SubmitSwarmMaxOptions,
  afterJobId: string | null,
): string {
  const request = [
    "swarm_max", input.thread, input.branch, input.repo ?? null, input.baseLabel, input.headLabel, input.headCommit,
    createHash("sha256").update(input.diff).digest("hex"),
    opts.context ?? null, opts.contextFiles ?? [], opts.webhookUrl ?? null, afterJobId,
  ];
  return `mg-auto-${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
}

async function beforeReviewExists<T>(step: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (err) {
    if (!isTransientReviewPollError(err)) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new CommandError(`${step}: ${detail}. No review was started.`, REVIEW_EXIT.failed, "review_failed");
  }
}

function answered({ status, body, retryAfterSeconds }: ApiFetchResult, expected: boolean): SubmittedReview {
  return {
    status: !expected && status >= 200 && status < 300 ? 502 : status,
    row: body && typeof body === "object" ? body : {},
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

async function findReviewByKey(
  cfg: Config,
  idempotencyKey: string,
  repository: string | undefined,
  signal?: AbortSignal,
): Promise<SubmittedReview | null> {
  const read = (route: string) =>
    beforeReviewExists("Could not check for an earlier review", () => apiFetch(cfg, route, { signal }));
  const query = new URLSearchParams({ idempotency_key: idempotencyKey, limit: "1", ...(repository ? { repo: repository } : {}) });
  const listed = await read(`/api/v1/reviews?${query.toString()}`);
  const items = (listed.body as { items?: unknown } | null)?.items;
  if (listed.status !== 200 || !Array.isArray(items)) return answered(listed, false);
  const jobId: unknown = items.find((item) => item?.idempotency_key === idempotencyKey)?.job_id;
  if (typeof jobId !== "string") return null;
  cfg = pinAnswered(cfg);
  const job = await read(`/api/v1/reviews/${encodeURIComponent(jobId)}`);
  return answered(job, (job.body as { job_id?: unknown } | null)?.job_id === jobId);
}

async function uploadCheckout(
  cfg: Config,
  input: SwarmMaxInput,
  opts: SubmitSwarmMaxOptions,
): Promise<{ checkoutId: string } | { refused: SubmittedReview }> {
  opts.onProgress?.(`Packing the repository at ${input.headCommit.slice(0, 12)} …`);
  const { archive, files } = await buildCheckoutArchive({
    root: input.root,
    commit: input.headCommit,
    diff: input.diff,
    signal: opts.signal,
  });
  opts.onProgress?.(`Uploading ${files} file(s), ${(archive.length / 1_000_000).toFixed(1)} MB compressed …`);
  const uploaded = await beforeReviewExists("Could not upload the repository", () =>
    apiFetch(cfg, "/api/v1/reviews/checkouts", {
      method: "POST",
      headers: { "Content-Type": "application/gzip" },
      body: new Uint8Array(archive),
      timeoutMs: CHECKOUT_UPLOAD_TIMEOUT_MS,
      signal: opts.signal,
    }));
  const checkoutId = (uploaded.body as { checkout_id?: unknown } | null)?.checkout_id;
  if (uploaded.status === 201 && typeof checkoutId === "string") return { checkoutId };
  return { refused: answered(uploaded, false) };
}

export async function submitSwarmMaxReview(
  cfg: Config,
  input: SwarmMaxInput,
  opts: SubmitSwarmMaxOptions = {},
): Promise<SubmittedReview> {
  const explicitKey = opts.idempotencyKey?.trim() || undefined;
  let idempotencyKey = explicitKey ?? swarmMaxIdempotencyKey(input, opts, null);
  for (let resubmits = 0; ; resubmits += 1) {
    const existing = await findReviewByKey(cfg, idempotencyKey, input.repo, opts.signal);
    cfg = pinAnswered(cfg);
    if (!existing) break;
    if (explicitKey || resubmits >= MAX_REPLAYED_JOB_RESUBMITS || !isResubmittedReplay(existing)) return existing;
    idempotencyKey = swarmMaxIdempotencyKey(input, opts, existing.row.job_id ?? null);
  }

  const settings = await getSettings(cfg, { signal: opts.signal });
  if (settings?.vortex_swarm_allowed === false) return answered({ status: 402, body: PLAN_REFUSAL }, false);

  const upload = await uploadCheckout(cfg, input, opts);
  if ("refused" in upload) return upload.refused;

  for (let retries = 0; ; retries += 1) {
    const submitted = await postReviewRequest(cfg, input, opts, {
      checkout_id: upload.checkoutId,
      swarm_max: true,
      idempotency_key: idempotencyKey,
    });
    if (submitted.status !== 429 || retries >= MAX_SUBMIT_RETRIES) return submitted;
    const waitMs = Math.min(MAX_SUBMIT_RETRY_WAIT_MS, Math.ceil((submitted.retryAfterSeconds ?? 30) * 1_000));
    opts.onProgress?.(`The repository is uploaded, but the review cannot start yet. Trying again in ${Math.ceil(waitMs / 1_000)}s …`);
    await (opts.sleep ?? sleep)(waitMs, opts.signal);
  }
}
