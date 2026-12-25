import { apiFetch, serverMessage, surgeRefusal } from "./api.js";
import { loadConfig, type Config } from "./config.js";
import { CommandError, REVIEW_EXIT, rateLimitedMessage } from "./errors.js";

const GITHUB_UNREADABLE_MESSAGE = "GitHub could not be read just now; try again.";

async function queueMutation(
  route: string,
  failLabel: string,
  cfg?: Config,
  opts: { githubUnreadableRefusal?: boolean } = {},
): Promise<unknown> {
  const resolved = cfg ?? (await loadConfig());
  const { status, body, retryAfterSeconds } = await apiFetch(resolved, route, {
    method: "POST",
    json: {},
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
