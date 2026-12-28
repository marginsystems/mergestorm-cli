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

const NO_RUNNER = "No runner has taken the check ";
const BUSY_RUNNERS = /^The check ".*" has waited for a free runner since /s;

type StoredWait = { reason: string; detail?: string | null } | null | undefined;

export function runnerWaitWords({ check, queuedAt, labels, runnersWork }: {
  check: string;
  queuedAt: number;
  labels: readonly string[];
  runnersWork: boolean;
}): string {
  const since = `${new Date(queuedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const asksFor = `It asks for a runner with ${labels.length === 1 ? "this label" : "these labels"}: ${labels.join(", ")}`;
  return runnersWork
    ? `The check "${check}" has waited for a free runner since ${since}. ${asksFor}`
    : `${NO_RUNNER}"${check}" since ${since}. ${asksFor}`;
}

export function noRunnerTakesTheJob(wait: StoredWait): boolean {
  return wait?.reason === "ci_pending" && wait.detail?.startsWith(NO_RUNNER) === true;
}

export function runnerWaitOf(wait: StoredWait): string | null {
  if (wait?.reason !== "ci_pending" || !wait.detail) return null;
  return noRunnerTakesTheJob(wait) || BUSY_RUNNERS.test(wait.detail) ? wait.detail.trim() : null;
}
