import assert from "node:assert/strict";
import { test } from "node:test";
import { swarmLabel, toReviewJobEnvelope } from "./job-envelope.js";

test("toReviewJobEnvelope carries swarm mode and models and keeps the retired router fields empty", () => {
  const envelope = toReviewJobEnvelope({
    job_id: "job_swarm",
    status: "completed",
    swarm_mode: "max",
    swarm_models: ["claude-haiku-5-5", "gpt-6-luna", "deepseek-v4"],
  });
  assert.equal(envelope.swarm_mode, "max");
  assert.deepEqual(envelope.swarm_models, ["claude-haiku-5-5", "gpt-6-luna", "deepseek-v4"]);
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
    swarmLabel({ swarm_mode: "normal", swarm_models: ["claude-haiku-5-5", "gpt-6-luna"] }),
    "on",
  );
  assert.equal(swarmLabel({ swarm_mode: "max", swarm_models: [] }), "on");
  assert.equal(swarmLabel({ swarm_mode: "off", swarm_models: [] }), "off");
  assert.equal(swarmLabel({ swarm_mode: null, swarm_models: ["claude-haiku-5-5", "gpt-6-luna"] }), null);
  assert.equal(swarmLabel({ swarm_mode: null, swarm_models: [] }), null);
});
