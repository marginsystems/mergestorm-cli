import { serverMessage, stackMutation } from "./api.js";
import type { Config } from "./config.js";
import { CommandError } from "./errors.js";

const CLOSE_STACK_TIMEOUT_MS = 120_000;

export type CloseStackResult = {
  closed?: number[];
  abandoned?: boolean;
  deleted?: boolean;
  [key: string]: unknown;
};

const CLOSE_STACK_FAILURES = [
  "github_close_failed",
  "sync_failed",
  "abandon_failed",
  "deletion_unconfirmed",
] as const;

function prNumbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((entry): entry is number => Number.isInteger(entry)) : [];
}

function prList(numbers: readonly number[]): string {
  return numbers.map((number) => `#${number}`).join(", ");
}

function closeStackRefusal(stackId: string, body: unknown): CommandError | null {
  const refusal = body as { error?: unknown; message?: unknown; closed?: unknown; failed?: unknown } | null;
  const reason = CLOSE_STACK_FAILURES.find((code) => code === refusal?.error);
  if (!refusal || !reason) return null;
  const closed = prNumbers(refusal.closed);
  const failed = (Array.isArray(refusal.failed) ? refusal.failed : []) as Array<{ prNumber?: unknown; message?: unknown } | null>;
  const stillOpen = failed.flatMap((pr) => {
    if (!Number.isInteger(pr?.prNumber)) return [];
    const why = serverMessage(pr?.message);
    return [`#${pr?.prNumber}${why ? ` (${why})` : ""}`];
  });
  const closedText = closed.length > 0 ? ` Already closed: ${prList(closed)}.` : "";
  const message = reason === "github_close_failed"
    ? `Stack ${stackId} is not closed. Still open: ${stillOpen.join(", ") || serverMessage(refusal.message) || "unknown"}.${closedText} Run the command again to retry.`
    : reason === "deletion_unconfirmed"
      ? `The pull requests of stack ${stackId} are closed, but Mergestorm could not confirm that the stack is gone.${closedText} Check with mg stack sync ${stackId}.`
      : `Stack ${stackId} is not closed: ${serverMessage(refusal.message) ?? reason}.${closedText} Run the command again to retry.`;
  return new CommandError(message, 1, "stack_close_failed", { reason });
}

export async function closeStack(stackId: string, cfg?: Config): Promise<CloseStackResult> {
  return (await stackMutation(
    stackId,
    "/close",
    "POST",
    {},
    "Failed to close stack",
    cfg,
    { timeoutMs: CLOSE_STACK_TIMEOUT_MS, refusal: (body) => closeStackRefusal(stackId, body) },
  )) as CloseStackResult;
}
