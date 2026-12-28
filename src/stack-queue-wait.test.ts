import assert from "node:assert/strict";
import { test } from "node:test";
import type { MergeQueueBatchCiCheckDto, MergeQueueEntryDto, StackDto, StackLayerDto } from "./stack-dto.js";
import { mergeQueueWait, queueEntryNote, queueLandingTimeNote, queueStalledSeen, queueStalledSteps } from "./stack-queue-wait.js";

const NOW = Date.parse("2026-12-24T21:30:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function running(checks: MergeQueueBatchCiCheckDto[], overrides: Partial<MergeQueueEntryDto> = {}): MergeQueueEntryDto {
  return {
    id: "q1", stackId: "stack", owner: "acme", repo: "widgets", state: "running", position: 1, waitReason: null,
    bounceReason: null, bounceDetail: null, enqueuedBy: "auto_land", enqueuedVia: "auto_land", enqueuedAt: ago(40),
    attempts: 1, landedPrNumbers: [], verifyHeadSha: null, verifyBaseSha: null, finishedAt: null, claimedAt: ago(28),
    ci: { sha: "a".repeat(40), observedAt: ago(1), checks }, ...overrides,
  } as MergeQueueEntryDto;
}

const queued = (name: string, minutes: number): MergeQueueBatchCiCheckDto =>
  ({ name, state: "queued", startedAt: ago(minutes), completedAt: null });

test("a run whose job stays queued counts its stall from the time that job was queued", () => {
  const wait = mergeQueueWait([running([queued("CI scope", 25), queued("Security", 12)])], NOW)!;
  assert.equal(wait.stalled, true);
  assert.equal(wait.stallSince, ago(25));
  assert.equal(wait.jobNotTaken?.name, "CI scope");
  assert.equal(queueStalledSeen(wait, ago(5), NOW), true);
  const nextJob = mergeQueueWait([running([queued("Core CI", 21)])], NOW)!;
  assert.equal(queueStalledSeen(nextJob, ago(22), NOW), false);
});

test("the note and the status text both name the recorded reason and the job no runner has taken", () => {
  const entry = running([queued("CI scope", 20)], { waitReason: "updating #42 from main" });
  const both = 'updating #42 from main; waiting on "CI scope", queued for 20m (0 of 1 checks passed)';
  assert.equal(queueEntryNote(entry, NOW), both);
  assert.equal(mergeQueueWait([entry], NOW)?.text, `Merge queue running for 28m: ${both}`);
});

test("an entry's note is the recorded one, else the CI job a claimed entry waits for", () => {
  const checks = [queued("CI scope", 25)];
  assert.equal(queueEntryNote(running(checks), NOW), 'waiting on "CI scope", queued for 25m (0 of 1 checks passed)');
  assert.equal(queueEntryNote(running([queued("CI scope", 19)], { waitReason: "updating #42 from main" }), NOW), "updating #42 from main");
  assert.equal(queueEntryNote(running(checks, { state: "queued" }), NOW), null);
  assert.equal(queueEntryNote(running(checks, { ci: null }), NOW), null);
});

const pause = { pausedAt: ago(300), resumesAt: null, reason: "waits for #7", pausedBy: "ada" };
const PAUSED = "Merge queue paused by ada since 2026-12-24 16:30 UTC, until someone resumes it: waits for #7";
const ahead = (state: "running" | "waiting", claimed: number) => ({ stackId: "other", state, claimedAt: ago(claimed), waitReason: null });

test("an entry of a paused queue says so and is never stuck, however long it waits and whatever its CI does", () => {
  const live = running([queued("CI scope", 25)], { waitReason: "ci_pending", claimedAt: ago(400), enqueuedAt: ago(410), pause });
  for (const [label, entry] of Object.entries({
    "claimed, with a job no runner takes": live,
    "claimed, without any CI": { ...live, state: "waiting", ci: null },
    "queued": { ...live, state: "queued", claimedAt: null, ci: null },
    "queued behind a claimed entry": { ...live, state: "queued", claimedAt: null, ci: null, aheadInRepo: ahead("running", 400) },
    "with an end": { ...live, pause: { ...pause, resumesAt: ago(-60) } },
  } as Record<string, MergeQueueEntryDto>)) {
    const text = entry.pause!.resumesAt ? PAUSED.replace("someone resumes it", "2026-12-24 22:30 UTC") : PAUSED;
    assert.deepEqual(mergeQueueWait([entry], NOW), { text, stalled: false, since: pause.pausedAt, waitReason: text }, label);
    assert.equal(queueEntryNote(entry, NOW), text, label);
  }
});

test("after a pause a claimed entry has its full time again before it counts as stuck", () => {
  const held = (ended: number, checks: MergeQueueBatchCiCheckDto[] = []) =>
    mergeQueueWait([running(checks, { claimedAt: ago(400), enqueuedAt: ago(410), pause: null, pauseEndedAt: ago(ended) })], NOW)!;
  assert.equal(held(44).stalled, false);
  assert.equal(held(44).text, "Merge queue running for 400m, its pause ended 44m ago: no reason recorded");
  assert.equal(held(45).stalled, true);
  assert.equal(held(45).since, ago(400));
  assert.equal(held(45).stallSince, ago(45));
  assert.equal(queueStalledSeen(held(45), ago(20), NOW), true);
  assert.equal(queueStalledSeen(held(20), ago(30), NOW), false);
  const inCi = [{ name: "Core CI", state: "running", startedAt: ago(170), completedAt: null } as const];
  assert.equal(held(179, inCi).stalled, false);
  assert.equal(held(180, inCi).stalled, true);
  assert.match(held(180, inCi).text, /its CI is still in flight past the 180m ceiling$/);
});

test("a pause that ended before the entry was claimed or queued changes nothing", () => {
  const claimed = running([], { claimedAt: ago(50), enqueuedAt: ago(60) });
  assert.deepEqual(mergeQueueWait([{ ...claimed, pause: null, pauseEndedAt: ago(55) }], NOW), mergeQueueWait([claimed], NOW));
  const waiting = running([], { state: "queued", claimedAt: null, ci: null, enqueuedAt: ago(50) });
  const wait = mergeQueueWait([{ ...waiting, pause: null, pauseEndedAt: ago(55) }], NOW)!;
  assert.equal(wait.text, "Queued 50m in the merge queue, not picked up yet");
  assert.equal(wait.stalled, true);
  assert.equal(wait.idleSince, null);
});

test("after a pause a queued entry counts its wait from the moment the queue went on", () => {
  const entry = (ended: number, overrides: Partial<MergeQueueEntryDto> = {}) => running([], {
    state: "queued", claimedAt: null, ci: null, enqueuedAt: ago(400), pause: null, pauseEndedAt: ago(ended),
    repoQueue: { queuedAhead: 0, progressAt: ago(390) }, ...overrides,
  });
  const steps = (wait: ReturnType<typeof mergeQueueWait>) => queueStalledSteps(
    { id: "stack", owner: "acme", repo: "widgets" } as StackDto, { prNumber: 42, branch: "feature" } as StackLayerDto, wait!);
  assert.equal(mergeQueueWait([entry(44)], NOW)?.stalled, false);
  const stuck = mergeQueueWait([entry(45)], NOW)!;
  assert.equal(stuck.stalled, true);
  assert.equal(stuck.text, "Queued 400m in the merge queue, not picked up yet; its pause ended 45m ago");
  assert.match(steps(stuck), new RegExp(`nothing is working on it or on an entry ahead of it: the queue's pause ended at ${ago(45)}\\.`));
  const movedSince = mergeQueueWait([entry(120, { repoQueue: { queuedAhead: 0, progressAt: ago(46) } })], NOW)!;
  assert.equal(movedSince.text, "Queued 400m in the merge queue, not picked up yet; the queue last moved 46m ago");
  assert.match(steps(movedSince), /the queue last claimed or finished an entry at/);
  const behind = (ended: number) => mergeQueueWait([entry(ended, { aheadInRepo: ahead("waiting", 395) })], NOW)!;
  assert.equal(behind(179).stalled, false);
  assert.equal(behind(180).stalled, true);
  assert.equal(behind(180).stallSince, ago(180));
});

test("every wait that is not paused ends with how long landing usually takes, and is stuck no sooner for it", () => {
  const landingTime = { medianSeconds: 180, p90Seconds: 720, landings: 20 };
  const usual = "Half land within 3 min, 9 of 10 within 12 min";
  const alone = { kind: "no_other_ready", text: "Running alone: no other pull request is ready" };
  const line = { state: "queued", claimedAt: null, ci: null } as const;
  for (const [label, entry] of Object.entries({
    "being tested": running([queued("CI scope", 25)]),
    "being tested alone": running([], { alone }),
    "next in line": running([], line),
    "behind another stack": running([], { ...line, aheadInRepo: ahead("running", 5) }),
  })) {
    const plain = mergeQueueWait([entry], NOW)!;
    assert.deepEqual(mergeQueueWait([{ ...entry, landingTime }], NOW), { ...plain, text: `${plain.text}. ${usual}` }, label);
    assert.deepEqual(mergeQueueWait([{ ...entry, landingTime: null }], NOW), plain, label);
  }
  assert.equal(queueLandingTimeNote(running([], { landingTime })), usual);
  assert.equal(queueLandingTimeNote(running([], { landingTime, state: "bounced" })), null);
  assert.equal(queueLandingTimeNote(running([])), null);
  assert.equal(mergeQueueWait([running([], { pause, landingTime: null })], NOW)!.text, PAUSED);
});
