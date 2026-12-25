import assert from "node:assert/strict";
import { test } from "node:test";
import type { MergeQueueBatchCiCheckDto, MergeQueueEntryDto } from "./stack-dto.js";
import { mergeQueueWait, queueEntryNote, queueStalledSeen } from "./stack-queue-wait.js";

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
