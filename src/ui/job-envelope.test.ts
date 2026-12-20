import assert from "node:assert/strict";
import { test } from "node:test";
import { coverageLabel, partialReviewNote, swarmLabel, toReviewJobEnvelope } from "./job-envelope.js";

test("toReviewJobEnvelope carries swarm mode and models and keeps the retired router fields empty", () => {
  const envelope = toReviewJobEnvelope({
    job_id: "job_swarm",
    status: "completed",
    swarm_mode: "max",
    swarm_models: ["model-a", "model-b", "model-c"],
  });
  assert.equal(envelope.swarm_mode, "max");
  assert.deepEqual(envelope.swarm_models, ["model-a", "model-b", "model-c"]);
  assert.equal(envelope.router_mode, null);
  assert.deepEqual(envelope.specialists_requested, []);
});

test("toReviewJobEnvelope falls back to the requested swarm mode before the API row has one", () => {
  const envelope = toReviewJobEnvelope(null, { swarmMode: "normal" });
  assert.equal(envelope.swarm_mode, "normal");
  assert.deepEqual(envelope.swarm_models, []);
});

test("swarmLabel shows Swarm as on or off without model names", () => {
  assert.equal(
    swarmLabel({ swarm_mode: "normal", swarm_models: ["model-a", "model-b"] }),
    "on",
  );
  assert.equal(swarmLabel({ swarm_mode: "max", swarm_models: [] }), "on");
  assert.equal(swarmLabel({ swarm_mode: "off", swarm_models: [] }), "off");
  assert.equal(swarmLabel({ swarm_mode: null, swarm_models: ["model-a", "model-b"] }), null);
  assert.equal(swarmLabel({ swarm_mode: null, swarm_models: [] }), null);
});

test("the envelope carries swarm_max and its label is max", () => {
  assert.equal(toReviewJobEnvelope({ job_id: "a", swarm_max: true }).swarm_max, true);
  assert.equal(toReviewJobEnvelope(null, { swarmMax: true }).swarm_max, true);
  assert.equal(toReviewJobEnvelope({ job_id: "a", swarm_max: false }, { swarmMax: true }).swarm_max, false);
  assert.equal(toReviewJobEnvelope(null).swarm_max, false);
  assert.equal(swarmLabel({ swarm_mode: "max", swarm_models: [], swarm_max: true }), "max");
});

const coverage = { total: 566, read: 40, partial: 0, unread: 526, partial_paths: [], unread_paths: ["a.ts"] };

test("a partly read job says how many files were read", () => {
  const job = { job_id: "a", truncated: true, findings: { coverage } };
  assert.equal(coverageLabel(job), "40 of 566 read in full, 526 not read");
  assert.equal(partialReviewNote(job), "partial review: 40 of 566 files read in full");
  assert.deepEqual(toReviewJobEnvelope(job).findings?.coverage, coverage);
  assert.equal(
    coverageLabel({ findings: { coverage: { ...coverage, read: 38, partial: 2 } } }),
    "38 of 566 read in full, 2 read in part, 526 not read",
  );
});

test("a fully read job says nothing about coverage", () => {
  const job = { truncated: false, findings: { coverage: { ...coverage, total: 40, unread: 0, unread_paths: [] } } };
  assert.equal(coverageLabel(job), null);
  assert.equal(partialReviewNote(job), null);
  assert.equal(coverageLabel({ truncated: false, findings: {} }), null);
});

test("an older job without counts still says it was partly read", () => {
  assert.equal(coverageLabel({ truncated: true, findings: {} }), "some changed lines were not read");
  assert.equal(partialReviewNote({ truncated: true, findings: null }), "partial review: some changed lines were not read");
});
