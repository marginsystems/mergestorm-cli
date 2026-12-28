import { apiFetch, serverMessage, surgeRefusal } from "./api.js";
import { loadConfig, type Config } from "./config.js";
import { CommandError, REVIEW_EXIT, rateLimitedMessage } from "./errors.js";
import type { MergeQueuePauseDto, MergeQueueRepoPauseDto } from "./stack-dto.js";

const GITHUB_UNREADABLE_MESSAGE = "GitHub could not be read just now; try again.";

async function queueMutation(
  route: string,
  failLabel: string,
  cfg?: Config,
  opts: { githubUnreadableRefusal?: boolean; json?: Record<string, unknown>; badRequestSentence?: boolean } = {},
): Promise<unknown> {
  const resolved = cfg ?? (await loadConfig());
  const { status, body, retryAfterSeconds } = await apiFetch(resolved, route, {
    method: "POST",
    json: opts.json ?? {},
  });
  if (status === 429) {
    throw new CommandError(
      rateLimitedMessage(retryAfterSeconds),
      REVIEW_EXIT.rate_limited,
      "rate_limited",
      { retryAfterSeconds },
    );
  }
  if (status === 404) {
    const error = (body as { error?: unknown } | null)?.error;
    if (error === "stack_not_found") {
      throw new CommandError("Stack not found", 1, "stack_not_found");
    }
    if (error === "entry_not_found") {
      throw new CommandError("Merge queue entry not found", 1, "entry_not_found");
    }
    throw new CommandError(
      "Merge queue API is not available on this server yet. Deploy the API update or use the dashboard.",
    );
  }
  if (status === 403) {
    const refusal = body as { error?: unknown; message?: unknown } | null;
    const errCode = typeof refusal?.error === "string" && refusal.error.trim() ? refusal.error.trim() : undefined;
    throw new CommandError(
      serverMessage(refusal?.message) ?? `${failLabel}: forbidden`,
      1,
      "forbidden",
      errCode && errCode !== "forbidden" ? { reason: errCode } : undefined,
    );
  }
  if (status === 409) {
    const refusal = body as { error?: unknown; message?: unknown; entry?: { state?: unknown } } | null;
    if (
      (refusal?.error === "conflict_unchanged" ||
        refusal?.error === "ci_failed" ||
        refusal?.error === "ci_needs_approval" ||
        refusal?.error === "vortex_not_green") &&
      typeof refusal.message === "string"
    ) {
      throw new CommandError(refusal.message, 1, refusal.error);
    }
    if (refusal?.error === "already_finished") {
      const state = typeof refusal.entry?.state === "string" && refusal.entry.state.trim() ? refusal.entry.state.trim() : null;
      throw new CommandError(
        `${failLabel} (HTTP 409): ${serverMessage(refusal.message) ?? (state ? `already_finished (${state})` : "already_finished")}`,
        1,
        "already_finished",
        state ? { reason: state } : undefined,
      );
    }
    if (refusal?.error === "already_testing") {
      throw new CommandError(`${failLabel}: ${serverMessage(refusal.message) ?? "already_testing"}`, 1, "already_testing");
    }
  }
  if (status === 503) {
    const refusal = body as { error?: unknown; message?: unknown } | null;
    if (refusal?.error === "review_unreadable" && typeof refusal.message === "string") {
      throw new CommandError(refusal.message);
    }
  }
  if (
    opts.githubUnreadableRefusal &&
    status === 503 &&
    (body as { error?: unknown } | null)?.error === "github_unreadable"
  ) {
    throw new CommandError(
      serverMessage((body as { message?: unknown }).message) ?? GITHUB_UNREADABLE_MESSAGE,
      1,
      "github_unreadable",
    );
  }
  if (status < 200 || status >= 300) {
    const surge = surgeRefusal(body);
    if (surge) throw surge;
    const refused = opts.badRequestSentence && status === 400 ? (body as { error?: unknown; message?: unknown } | null) : null;
    const sentence = serverMessage(refused?.message) ?? serverMessage(refused?.error);
    if (sentence) throw new CommandError(`${failLabel}: ${sentence}`);
    throw new CommandError(`${failLabel} (HTTP ${status}): ${JSON.stringify(body)}`);
  }
  return body;
}

export async function enqueueStack(
  stackId: string,
  cfg?: Config,
): Promise<unknown> {
  return queueMutation(
    `/api/v1/stacks/${encodeURIComponent(stackId)}/enqueue`,
    "Failed to add stack to merge queue",
    cfg,
    { githubUnreadableRefusal: true },
  );
}

export function pauseOverQueuedStack(answer: unknown): MergeQueueRepoPauseDto | null {
  const { entry, pause } = (answer ?? {}) as { entry?: Partial<MergeQueueRepository>; pause?: Partial<MergeQueuePauseDto> | null };
  if (typeof pause?.pausedAt !== "string" || !entry?.owner || !entry.repo) return null;
  return { ...(pause as MergeQueuePauseDto), owner: entry.owner, repo: entry.repo };
}

export async function moveStackToQueueFront(stackId: string, cfg?: Config): Promise<unknown> {
  return queueMutation(
    `/api/v1/stacks/${encodeURIComponent(stackId)}/queue-front`,
    "Failed to move stack to the front of the merge queue",
    cfg,
  );
}

export async function cancelMergeQueueEntry(
  entryId: string,
  cfg?: Config,
): Promise<unknown> {
  return queueMutation(
    `/api/v1/stacks/queue/${encodeURIComponent(entryId)}/cancel`,
    "Failed to remove merge queue entry",
    cfg,
  );
}

export type MergeQueueRepository = { owner: string; repo: string };

export async function pauseMergeQueue(
  { owner, repo, reason, minutes }: MergeQueueRepository & { reason?: string; minutes?: number },
  cfg?: Config,
): Promise<MergeQueuePauseDto> {
  const failLabel = "Failed to pause the merge queue";
  const body = await queueMutation("/api/v1/stacks/queue/pause", failLabel, cfg, {
    json: { owner, repo, ...(reason === undefined ? {} : { reason }), ...(minutes === undefined ? {} : { minutes }) },
    badRequestSentence: true,
  });
  const pause = (body as { pause?: Partial<MergeQueuePauseDto> } | null)?.pause;
  if (typeof pause?.pausedAt !== "string") throw new CommandError(`${failLabel} (HTTP 200): ${JSON.stringify(body)}`);
  return pause as MergeQueuePauseDto;
}

export async function resumeMergeQueue({ owner, repo }: MergeQueueRepository, cfg?: Config): Promise<boolean> {
  const failLabel = "Failed to resume the merge queue";
  const body = await queueMutation("/api/v1/stacks/queue/resume", failLabel, cfg, {
    json: { owner, repo },
    badRequestSentence: true,
  });
  const resumed = (body as { resumed?: unknown } | null)?.resumed;
  if (typeof resumed !== "boolean") throw new CommandError(`${failLabel} (HTTP 200): ${JSON.stringify(body)}`);
  return resumed;
}
