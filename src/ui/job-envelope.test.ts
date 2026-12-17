import assert from "node:assert/strict";
import { test } from "node:test";
import { swarmLabel, toReviewJobEnvelope } from "./job-envelope.js";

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
