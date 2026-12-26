import {
  armedAutoLandWaitOnLayer,
  ciFailureSeenAfterRead,
  encodeCiFailureSeen,
  stackBlockerClockEdges,
  stackBlockers,
  type StackBlockersResult,
} from "./stack-blockers.js";
import {
  autoLandWaitMover,
  STACK_VERDICT_SCHEMA,
  type MergeQueueEntryDto,
  type StackAgentBusy,
  type StackBlocker,
  type StackBusyAgent,
  type StackDto,
  type StackHeldBlocker,
  type StackLandGatePending,
  type StackLayerAgents,
  type StackQueueWait,
  type StackRepairHint,
  type StackVerdict,
  type StackVerdictCursor,
  type StackVerdictMover,
  type StackVerdictState,
} from "./stack-dto.js";
import { stackTerminalReason } from "./stack-watch-obligation.js";

const LIVE_QUEUE_STATES: readonly string[] = ["queued", "running", "waiting"];

export type StackReadStatus = "attention" | "in_progress" | "waiting";

export type StackReadEvaluation<C extends StackVerdictCursor> = {
  result: StackBlockersResult;
  cursor: C;
  status: StackReadStatus;
};

export function stackQueueEntries(stack: Pick<StackDto, "id">, entries: readonly MergeQueueEntryDto[]): MergeQueueEntryDto[] {
  const id = stack.id.trim().toLowerCase();
  return entries.filter((entry) => entry.stackId.trim().toLowerCase() === id);
}

export function evaluateStackRead<C extends StackVerdictCursor>(
  stack: StackDto,
  entries: MergeQueueEntryDto[],
  cursor: C,
  readAt: number,
): StackReadEvaluation<C> {
  let next = cursor;
  if (next.ciFailureSeen) {
    const kept = ciFailureSeenAfterRead(stack, next.ciFailureSeen, readAt);
    if (kept !== next.ciFailureSeen) next = { ...next, ciFailureSeen: kept };
  }
  const result = stackBlockers(stack, entries, next, readAt);
  const seenAt = new Date(readAt).toISOString();
  if (result.bounce) {
    next = { ...next, bounceId: result.bounce.id,
      ...(result.bounce.finishedAt !== undefined ? { afterFinishedAt: result.bounce.finishedAt } : {}) };
  }
  if (result.ciFailure) next = { ...next, ciFailureSeen: encodeCiFailureSeen({ ...result.ciFailure, seenAt }) };
  if (result.ciPendingReminder) next = { ...next, ciPendingSeenAt: seenAt };
  if (result.queueStalledReported) next = { ...next, queueStalledSeenAt: seenAt };
  const status: StackReadStatus = result.attention
    ? "attention"
    : result.busy.length || result.landGatePending || entries.some((entry) => LIVE_QUEUE_STATES.includes(entry.state))
      ? "in_progress"
      : "waiting";
  return { result, cursor: next, status };
}

export type StackReadView<C extends StackVerdictCursor> = {
  source: "verdict" | "local";
  status: StackReadStatus;
  cursor: C;
  attention: StackBlocker | null;
  held: StackHeldBlocker | null;
  blocker: string | null;
  bounceKind: string | null;
  prNumber: number | null;
  headSha: string | null;
  actAfter: StackHeldBlocker["actAfter"] | null;
  waitingOn: StackBusyAgent[];
  repair: StackRepairHint | null;
  issues: StackBlocker[];
  currentCandidate: { prNumber: number; headSha: string | null } | null;
  busy: StackAgentBusy[];
  agents: StackLayerAgents | null;
  landGatePending: StackLandGatePending | null;
  queueWait: StackQueueWait | null;
};

const VERDICT_STATUS: Readonly<Record<StackVerdictState, StackReadStatus>> = {
  attention: "attention",
  progressing: "in_progress",
  waiting: "waiting",
  landed: "waiting",
  gone: "waiting",
};

const VERDICT_CURSOR_PARAMS: readonly [keyof StackVerdictCursor, string, "timestamp" | "token"][] = [
  ["bounceId", "bounce_id", "token"],
  ["afterFinishedAt", "after_finished_at", "timestamp"],
  ["ciFailureSeen", "ci_failure_seen", "token"],
  ["ciPendingSeenAt", "ci_pending_seen", "timestamp"],
  ["queueStalledSeenAt", "queue_stalled_seen", "timestamp"],
];
const VERDICT_CURSOR_VALUE_MAX = 1024;

export function stackVerdictCursorQuery(cursor: StackVerdictCursor): string {
  const params = new URLSearchParams();
  for (const [field, param, shape] of VERDICT_CURSOR_PARAMS) {
    const value = cursor[field]?.trim();
    if (!value || value.length > VERDICT_CURSOR_VALUE_MAX) continue;
    if (shape === "timestamp" ? !Number.isFinite(Date.parse(value)) : !/^[A-Za-z0-9_-]+$/.test(value)) continue;
    params.set(param, value);
  }
  const query = params.toString();
  return query ? `&${query}` : "";
}

export function serverStackVerdict(stack: Pick<StackDto, "verdict">): StackVerdict | null {
  const verdict = stack.verdict;
  return verdict && typeof verdict === "object" && verdict.schema === STACK_VERDICT_SCHEMA ? verdict : null;
}

function cursorFromVerdict<C extends StackVerdictCursor>(cursor: C, verdict: StackVerdict): C {
  const {
    bounceId: _bounceId,
    afterFinishedAt: _afterFinishedAt,
    ciFailureSeen: _ciFailureSeen,
    ciPendingSeenAt: _ciPendingSeenAt,
    queueStalledSeenAt: _queueStalledSeenAt,
    ...own
  } = cursor;
  return { ...own, ...verdictCursor(verdict.cursor ?? {}) } as C;
}

function viewFromVerdict<C extends StackVerdictCursor>(verdict: StackVerdict, cursor: C): StackReadView<C> {
  const status = VERDICT_STATUS[verdict.state] ?? "waiting";
  const detail = verdict.detail;
  const blocker: StackBlocker | null = verdict.blocker && verdict.prNumber != null
    ? { prNumber: verdict.prNumber, headSha: verdict.headSha, blocker: verdict.blocker, bounceKind: verdict.bounceKind }
    : null;
  const attention = status === "attention" ? blocker : null;
  const held: StackHeldBlocker | null = status !== "attention" && blocker && verdict.actAfter
    ? { ...blocker, actAfter: verdict.actAfter, waitingOn: detail.waitingOn ?? [] }
    : null;
  return {
    source: "verdict",
    status,
    cursor: cursorFromVerdict(cursor, verdict),
    attention,
    held,
    blocker: verdict.blocker,
    bounceKind: verdict.bounceKind,
    prNumber: verdict.prNumber,
    headSha: verdict.headSha,
    actAfter: verdict.actAfter,
    waitingOn: detail.waitingOn ?? [],
    repair: verdict.repair,
    issues: detail.issues ?? [],
    currentCandidate: detail.currentCandidate ?? null,
    busy: detail.busy ?? [],
    agents: detail.agents ?? null,
    landGatePending: detail.landGatePending ?? null,
    queueWait: detail.queueWait ?? null,
  };
}

function viewFromLocalRule<C extends StackVerdictCursor>(read: StackReadEvaluation<C>): StackReadView<C> {
  const { attention, held, issues, currentCandidate, busy, agents, repair, landGatePending, queueWait } = read.result;
  const working = busy[0];
  const named = attention ? null : held;
  const shown = attention ?? named;
  return {
    source: "local",
    status: read.status,
    cursor: read.cursor,
    attention,
    held,
    blocker: shown?.blocker ?? null,
    bounceKind: shown?.bounceKind ?? null,
    prNumber: shown?.prNumber ?? working?.prNumber ?? currentCandidate?.prNumber ?? null,
    headSha: shown ? shown.headSha : working ? working.headSha : currentCandidate?.headSha ?? null,
    actAfter: named?.actAfter ?? null,
    waitingOn: named?.waitingOn ?? [],
    repair,
    issues,
    currentCandidate,
    busy,
    agents,
    landGatePending,
    queueWait,
  };
}

export function stackReadView<C extends StackVerdictCursor>(
  stack: StackDto,
  entries: MergeQueueEntryDto[],
  cursor: C,
  readAt: number = Date.now(),
): StackReadView<C> {
  const verdict = serverStackVerdict(stack);
  if (verdict) return viewFromVerdict(verdict, cursor);
  return viewFromLocalRule(evaluateStackRead(stack, entries, cursor, readAt));
}

function landGateMover(reason: string): StackVerdictMover {
  const token = reason.trim().replace(/^landing blocked:\s*/i, "").match(/^[a-z_]+/i)?.[0]?.toLowerCase() ?? "";
  if (/vortex|review|seam/.test(token)) return "vortex";
  if (/cyclone|patch/.test(token)) return "cyclone";
  if (/mergeab/.test(token)) return "github";
  if (/ci|check/.test(token)) return "ci";
  return "auto_land";
}

function quietReason(
  stack: StackDto,
  entries: readonly MergeQueueEntryDto[],
  result: StackBlockersResult,
): { reason: string; nextMover: StackVerdictMover } {
  const working = result.busy[0];
  if (working) {
    const cycloneReason = result.agents?.busy.cyclone === false ? "cyclone_due" : "cyclone_patching";
    return {
      reason: result.held ? result.reason ?? "agents_busy" : working.agent === "cyclone" ? cycloneReason : "vortex_reviewing",
      nextMover: working.agent,
    };
  }
  if (result.landGatePending) {
    return { reason: "land_gate_pending", nextMover: landGateMover(result.landGatePending.reason) };
  }
  const live = entries.find((entry) => LIVE_QUEUE_STATES.includes(entry.state));
  if (live?.pause) return { reason: "queue_paused", nextMover: live.pause.resumesAt ? "queue" : "person" };
  if (live) return { reason: `queue_${live.state}`, nextMover: "queue" };
  if (result.agents?.busy.cyclone) return { reason: "cyclone_patching", nextMover: "cyclone" };
  if (result.agents?.busy.vortex) return { reason: "vortex_reviewing", nextMover: "vortex" };
  const armed = stack.autoEnqueueWhenReady === true && !stack.archivedAt;
  if (!armed) return { reason: "auto_land_off", nextMover: "person" };
  if (result.cycloneDue) return { reason: "cyclone_due", nextMover: "cyclone" };
  const settle = stack.autoEnqueueSettle;
  if (settle) {
    return { reason: `settle_${settle.action}`, nextMover: settle.action === "mergeability" ? "github" : "auto_land" };
  }
  const wait = armedAutoLandWaitOnLayer(stack);
  if (wait && !wait.deciderBehindApproval) return { reason: wait.reason, nextMover: autoLandWaitMover(wait.reason) };
  return { reason: "auto_land_deciding", nextMover: "auto_land" };
}

function escalatesAt(
  stack: StackDto,
  entries: MergeQueueEntryDto[],
  cursor: StackVerdictCursor,
  nowMs: number,
): string | null {
  for (const edge of stackBlockerClockEdges(stack, entries, cursor, nowMs)) {
    if (stackBlockers(stack, entries, cursor, edge + 1).attention) return new Date(edge).toISOString();
  }
  return null;
}

function verdictCursor(cursor: StackVerdictCursor): StackVerdictCursor {
  return {
    ...(cursor.bounceId != null ? { bounceId: cursor.bounceId } : {}),
    ...(cursor.afterFinishedAt != null ? { afterFinishedAt: cursor.afterFinishedAt } : {}),
    ...(cursor.ciFailureSeen != null ? { ciFailureSeen: cursor.ciFailureSeen } : {}),
    ...(cursor.ciPendingSeenAt != null ? { ciPendingSeenAt: cursor.ciPendingSeenAt } : {}),
    ...(cursor.queueStalledSeenAt != null ? { queueStalledSeenAt: cursor.queueStalledSeenAt } : {}),
  };
}

export function stackVerdict(
  stack: StackDto,
  entries: readonly MergeQueueEntryDto[] = [],
  cursor: StackVerdictCursor = {},
  nowMs: number = Date.now(),
): StackVerdict {
  const own = stackQueueEntries(stack, entries);
  const read = evaluateStackRead(stack, own, verdictCursor(cursor), nowMs);
  const { result } = read;
  const terminal = stackTerminalReason(stack);
  const named = result.attention ? null : result.held;
  const shown = result.attention ?? named;
  const working = result.busy[0];
  const state: StackVerdictState = terminal === "landed"
    ? "landed"
    : terminal
      ? "gone"
      : read.status === "attention" ? "attention" : read.status === "in_progress" ? "progressing" : "waiting";
  const quiet = state === "progressing" || state === "waiting";
  const { reason, nextMover } = terminal
    ? { reason: terminal, nextMover: null }
    : result.attention
      ? { reason: result.reason, nextMover: "person" as const }
      : quietReason(stack, own, result);
  const prNumber = shown?.prNumber ?? working?.prNumber ?? result.currentCandidate?.prNumber ?? null;
  const headSha = shown ? shown.headSha : working ? working.headSha : result.currentCandidate?.headSha ?? null;
  const since = result.repair && "since" in result.repair ? result.repair.since : null;
  const key = [
    state,
    reason ?? "",
    prNumber ?? "",
    headSha ?? "",
    result.bounce?.id ?? "",
    result.ciFailure ? `${result.ciFailure.check ?? ""}#${result.ciFailure.failures}` : "",
    since ?? "",
  ].join("|");
  return {
    schema: STACK_VERDICT_SCHEMA,
    decidedAt: new Date(nowMs).toISOString(),
    state,
    reason,
    nextMover,
    escalatesAt: quiet ? escalatesAt(stack, own, read.cursor, nowMs) : null,
    actAfter: named?.actAfter ?? null,
    key,
    prNumber,
    headSha,
    blocker: shown?.blocker ?? null,
    bounceKind: shown?.bounceKind ?? null,
    repair: result.repair,
    detail: {
      issues: result.issues,
      currentCandidate: result.currentCandidate,
      busy: result.busy,
      waitingOn: named?.waitingOn ?? [],
      agents: result.agents,
      landGatePending: result.landGatePending,
      queueWait: result.queueWait,
    },
    cursor: read.cursor,
  };
}
