import {
  mergeQueueCiWait,
  mergeQueueCiWaitFor,
  mergeQueueCiWaitNote,
  type MergeQueueCiWait,
} from "./merge-queue-ci-wait.js";
import { mergeQueueLandingTimeNote } from "./merge-queue-landing-time.js";
import {
  mergeQueuePauseNote,
  mergeQueueWaitNote,
  type MergeQueueEntryDto,
  type StackDto,
  type StackLayerDto,
} from "./stack-dto.js";

export function waitedMs(since: string, nowMs: number): number | null {
  const sinceMs = Date.parse(since);
  return Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : null;
}

export const MERGE_QUEUE_STALL_ATTENTION_MS = 45 * 60_000;
export const MERGE_QUEUE_CEILING_MS = 3 * 60 * 60_000;
const MERGE_QUEUE_CEILING_MINUTES = MERGE_QUEUE_CEILING_MS / 60_000;
export const MERGE_QUEUE_CI_OBSERVATION_FRESH_MS = 15 * 60_000;
export const MERGE_QUEUE_JOB_NOT_TAKEN_MS = 20 * 60_000;
export const MERGE_QUEUE_STALLED_PREFIX = "Merge queue stuck: ";
export const LIVE_QUEUE_STATES: readonly string[] = ["queued", "running", "waiting"];

export function staysInQueue(entry: Pick<MergeQueueEntryDto, "state" | "cancelRequestedAt">): boolean {
  return LIVE_QUEUE_STATES.includes(entry.state) && !entry.cancelRequestedAt;
}

export type MergeQueueWait = {
  text: string;
  stalled: boolean;
  notPickedUp?: boolean;
  behindLive?: { stackId: string | null; state: "running" | "waiting"; claimedAt: string | null };
  since: string | null;
  stallSince?: string | null;
  waitReason: string | null;
  idleSince?: string | null;
  afterPause?: boolean;
  aloneText?: string | null;
  jobNotTaken?: MergeQueueCiWait;
};

function latestIso(values: readonly (string | null | undefined)[]): string | null {
  let latest: string | null = null;
  for (const value of values) {
    if (value && Number.isFinite(Date.parse(value)) && (latest === null || Date.parse(value) > Date.parse(latest))) latest = value;
  }
  return latest;
}

function minutesOf(ms: number | null): number {
  return ms == null ? 0 : Math.floor(ms / 60_000);
}

export function queueAwaitsLiveCi(entry: MergeQueueEntryDto, nowMs: number): boolean {
  const ci = entry.batch?.ci ?? entry.ci;
  if (!ci) return false;
  const observedMs = waitedMs(ci.observedAt, nowMs);
  return observedMs != null && observedMs <= MERGE_QUEUE_CI_OBSERVATION_FRESH_MS &&
    ci.checks.some((check) => check.state === "running" || check.state === "queued") &&
    !ci.checks.some((check) => check.state === "failed" || check.state === "cancelled");
}

function queueLiveCiWait(entry: MergeQueueEntryDto, nowMs: number): MergeQueueCiWait | null {
  const ci = entry.batch?.ci ?? entry.ci;
  return ci && queueAwaitsLiveCi(entry, nowMs) ? mergeQueueCiWait(ci, nowMs) : null;
}

function isJobNotTaken(ciWait: MergeQueueCiWait | null): ciWait is MergeQueueCiWait {
  return ciWait?.state === "queued" && ciWait.waitedMs !== null && ciWait.waitedMs >= MERGE_QUEUE_JOB_NOT_TAKEN_MS;
}

export function queueEntryNote(entry: MergeQueueEntryDto, nowMs: number): string | null {
  const recorded = mergeQueueWaitNote(entry);
  if (entry.pause || (entry.state !== "running" && entry.state !== "waiting")) return recorded;
  const ciWait = queueLiveCiWait(entry, nowMs);
  if (!ciWait || (recorded && !isJobNotTaken(ciWait))) return recorded;
  return [recorded, mergeQueueCiWaitNote(ciWait)].filter(Boolean).join("; ");
}

export function queueLandingTimeNote(entry: MergeQueueEntryDto): string | null {
  return entry.landingTime && LIVE_QUEUE_STATES.includes(entry.state)
    ? mergeQueueLandingTimeNote(entry.landingTime)
    : null;
}

export function queueStalledSeen(wait: MergeQueueWait, seenAt: string | null | undefined, nowMs: number): boolean {
  const seenMs = Date.parse(seenAt ?? "");
  const sinceMs = Date.parse(wait.stallSince ?? wait.since ?? "");
  return Number.isFinite(seenMs) && Number.isFinite(sinceMs) && sinceMs <= seenMs && seenMs <= nowMs &&
    nowMs - seenMs < MERGE_QUEUE_STALL_ATTENTION_MS;
}

export function mergeQueueWait(queue: readonly MergeQueueEntryDto[], nowMs: number): MergeQueueWait | null {
  const entry = queue.find((candidate) => LIVE_QUEUE_STATES.includes(candidate.state));
  if (!entry) return null;
  if (entry.pause) {
    const text = mergeQueuePauseNote(entry.pause);
    return { text, stalled: false, since: entry.pause.pausedAt, waitReason: text };
  }
  const alone = entry.alone?.text ? `. ${entry.alone.text}` : "";
  const landingTime = queueLandingTimeNote(entry);
  const after = landingTime ? `${alone}. ${landingTime}` : alone;
  const reason = mergeQueueWaitNote(entry);
  if (entry.state === "queued") {
    const queuedMs = waitedMs(entry.enqueuedAt, nowMs);
    const queuedFor = minutesOf(queuedMs);
    const ahead = entry.aheadInRepo;
    if (!ahead) {
      const progressAt = latestIso([entry.repoQueue?.progressAt, entry.pauseEndedAt]);
      const afterPause = progressAt !== null && progressAt === entry.pauseEndedAt;
      const progressMs = progressAt ? waitedMs(progressAt, nowMs) : null;
      const idleMs = queuedMs != null && progressMs != null ? Math.min(queuedMs, progressMs) : queuedMs;
      const queuedAhead = entry.repoQueue?.queuedAhead ?? 0;
      const turn = queuedAhead > 0
        ? `behind ${queuedAhead} queued ${queuedAhead === 1 ? "entry" : "entries"}`
        : "not picked up yet";
      const moved = progressMs != null && queuedMs != null && progressMs < queuedMs
        ? `; ${afterPause ? "its pause ended" : "the queue last moved"} ${minutesOf(progressMs)}m ago`
        : "";
      return {
        text: `Queued ${queuedFor}m in the merge queue, ${turn}${moved}${reason ? ` (last note: ${reason})` : ""}${after}`,
        stalled: idleMs != null && idleMs >= MERGE_QUEUE_STALL_ATTENTION_MS,
        notPickedUp: true,
        since: entry.enqueuedAt, waitReason: reason,
        idleSince: moved ? progressAt : null, afterPause,
      };
    }
    const aheadMs = ahead.claimedAt ? waitedMs(ahead.claimedAt, nowMs) : null;
    const aheadReason = ahead.waitReason?.trim() || null;
    const who = ahead.stackId ? `stack ${ahead.stackId}` : "another user's stack";
    const aheadFor = aheadMs == null ? "an unknown duration" : `${minutesOf(aheadMs)}m`;
    const lastMove = latestIso([entry.repoQueue?.progressAt, ahead.claimedAt, entry.pauseEndedAt]);
    const stillMs = lastMove ? waitedMs(lastMove, nowMs) : null;
    const stuck = stillMs != null && stillMs >= MERGE_QUEUE_CEILING_MS;
    return {
      text: `Queued ${queuedFor}m behind ${who}, which has been ${ahead.state} in the merge queue for ${aheadFor}${aheadReason ? `: ${aheadReason}` : ""}${stuck ? `; the queue has not started, landed or bounced an entry for ${minutesOf(stillMs)}m, past the ${MERGE_QUEUE_CEILING_MINUTES}m ceiling` : ""}${after}`,
      stalled: stuck,
      behindLive: { stackId: ahead.stackId, state: ahead.state, claimedAt: ahead.claimedAt },
      since: ahead.claimedAt, stallSince: lastMove, waitReason: aheadReason,
    };
  }
  const since = entry.claimedAt ?? null;
  const liveMs = since === null ? null : waitedMs(since, nowMs);
  const liveFor = liveMs == null ? "an unknown duration" : `${minutesOf(liveMs)}m`;
  const heldSince = since === null ? null : latestIso([since, entry.pauseEndedAt]);
  const heldMs = heldSince === null ? null : waitedMs(heldSince, nowMs);
  const afterPause = heldSince !== null && heldSince !== since;
  const resumed = afterPause ? `, its pause ended ${minutesOf(heldMs)}m ago` : "";
  const awaitsCi = queueAwaitsLiveCi(entry, nowMs);
  const ciWait = queueLiveCiWait(entry, nowMs);
  const jobNotTaken = isJobNotTaken(ciWait);
  const note = queueEntryNote(entry, nowMs);
  const pastCeiling = heldMs != null && heldMs >= MERGE_QUEUE_CEILING_MS;
  return {
    text: `Merge queue ${entry.state === "waiting" ? "waiting" : "running"} for ${liveFor}${resumed}${note ? `: ${note}` : alone ? "" : ": no reason recorded"}${pastCeiling && awaitsCi ? `; its CI is still in flight past the ${MERGE_QUEUE_CEILING_MINUTES}m ceiling` : ""}${after}`,
    stalled: jobNotTaken || (heldMs != null && (pastCeiling || (heldMs >= MERGE_QUEUE_STALL_ATTENTION_MS && !awaitsCi))),
    since, waitReason: reason, aloneText: entry.alone?.text ?? null,
    ...(afterPause ? { stallSince: heldSince } : {}),
    ...(jobNotTaken ? { jobNotTaken: ciWait, stallSince: ciWait.since } : {}),
  };
}

function jobNotTakenSteps(layer: StackLayerDto, job: MergeQueueCiWait): string {
  return `The merge queue is testing #${layer.prNumber} and waits for the CI job "${job.name}", ${mergeQueueCiWaitFor(job)}, since ${job.since ?? "an unknown time"}. No other check of that run is running. Nothing on ${layer.branch} needs a change: do not patch or push for this, do not re-run the job, and do not take the stack out of the queue. The likely cause is that no runner has taken the job; another CI service can also leave a check queued. Tell the human which job waits and since when, so they can look at the runners it asks for. The queue goes on by itself once the job has run. Do not retarget the PR base.`;
}

export function queueStalledSteps(stack: StackDto, layer: StackLayerDto, wait: MergeQueueWait): string {
  if (wait.jobNotTaken) return jobNotTakenSteps(layer, wait.jobNotTaken);
  if (wait.behindLive) {
    const ahead = wait.behindLive;
    const who = ahead.stackId ? `stack ${ahead.stackId}` : "another user's stack";
    return `#${layer.prNumber} is queued in the merge queue for ${stack.owner}/${stack.repo} behind ${who}, ${ahead.state} since ${ahead.claimedAt ?? "an unknown time"}, and the queue has not started, landed or bounced an entry since ${wait.stallSince ?? "then"}, longer than the ${MERGE_QUEUE_CEILING_MINUTES}m the queue allows itself for CI and runner waits. Nothing on ${layer.branch} needs a change: do not patch or push for this, and do not take this stack out of the queue. Tell the human the entry ahead looks stuck: they can check its CI run and, if nothing is running, take that stack out of the queue so the queue moves on${ahead.stackId ? ` (mg queue rm ${ahead.stackId})` : ""}. Do not retarget the PR base.`;
  }
  if (wait.notPickedUp) {
    return `#${layer.prNumber} has been queued in the merge queue for ${stack.owner}/${stack.repo} since ${wait.since ?? "it was enqueued"} and nothing is working on it or on an entry ahead of it${wait.idleSince ? `: ${wait.afterPause ? "the queue's pause ended" : "the queue last claimed or finished an entry"} at ${wait.idleSince}` : ""}${wait.waitReason ? `; its last note is: ${wait.waitReason}` : ""}. Nothing on ${layer.branch} needs a change: do not patch or push for this. If the note says the base branch keeps moving, the queue is waiting for a quiet moment on it and continues by itself once pushes to that branch pause. Otherwise tell the human: the merge queue is not picking this entry up; they can take the stack out of the queue and enqueue it again (mg queue rm ${stack.id}, then mg queue add ${stack.id}). Do not retarget the PR base.`;
  }
  return `The merge queue has held #${layer.prNumber} at ${layer.headSha ?? "its head"} since ${wait.since ?? "it was claimed"} without landing or bouncing it${wait.waitReason ? `; its last note is: ${wait.waitReason}` : wait.aloneText ? "" : ", and it recorded no reason"}${wait.aloneText ? `. ${wait.aloneText}` : ""}. If the note names a failing check or a conflict on ${layer.branch}, fix that with an ordinary push. If it waits on CI, list the head's checks (gh run list --branch ${layer.branch}) and re-run the one that never finished (gh run rerun <run-id>). If nothing moves after that, tell the human: they can take the stack out of the queue and enqueue it again (mg queue rm ${stack.id}, then mg queue add ${stack.id}). Do not retarget the PR base.`;
}
