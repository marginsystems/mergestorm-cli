type CiCheck = { name: string; state: string; startedAt: string | null };

export type MergeQueueCiWait = {
  name: string;
  state: "running" | "queued";
  since: string | null;
  waitedMs: number | null;
  others: number;
  passed: number;
  counted: number;
};

export function formatMergeQueueElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function mergeQueueCiWait(ci: { checks: readonly CiCheck[] }, nowMs: number): MergeQueueCiWait | null {
  const counted = ci.checks.filter((check) => check.state !== "skipped");
  if (counted.some((check) => check.state === "failed" || check.state === "cancelled")) return null;
  const startedMs = (check: CiCheck) => {
    const ms = Date.parse(check.startedAt ?? "");
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  const oldestFirst = (state: string) =>
    counted.filter((check) => check.state === state).sort((a, b) => startedMs(a) - startedMs(b) || 0);
  const pending = [...oldestFirst("running"), ...oldestFirst("queued")];
  const front = pending[0];
  if (!front) return null;
  const since = startedMs(front);
  const known = Number.isFinite(since);
  return {
    name: front.name,
    state: front.state === "running" ? "running" : "queued",
    since: known ? front.startedAt : null,
    waitedMs: known ? Math.max(0, nowMs - since) : null,
    others: pending.length - 1,
    passed: counted.filter((check) => check.state === "passed").length,
    counted: counted.length,
  };
}

export function mergeQueueCiWaitFor(wait: MergeQueueCiWait): string {
  return wait.waitedMs === null ? wait.state : `${wait.state} for ${formatMergeQueueElapsed(wait.waitedMs)}`;
}

export function mergeQueueCiTally({ passed, counted }: Pick<MergeQueueCiWait, "passed" | "counted">): string {
  return `${passed} of ${counted} checks passed`;
}

export function mergeQueueCiWaitNote(wait: MergeQueueCiWait): string {
  const others = wait.others > 0 ? ` and ${wait.others} more` : "";
  return `waiting on "${wait.name}"${others}, ${mergeQueueCiWaitFor(wait)} (${mergeQueueCiTally(wait)})`;
}
