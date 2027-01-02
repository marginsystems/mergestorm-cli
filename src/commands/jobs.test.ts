import assert from "node:assert/strict";
import { test } from "node:test";
import { withTeam } from "../team-choice.js";
import { ACME, printed, signedIn, teamServer } from "../team-server.testkit.js";
import { cmdJobs } from "./jobs.js";

test("jobs says which team it lists, at the end of the text and in the JSON", async (t) => {
  await signedIn(t);
  const items = [{ job_id: "job-12345678", status: "completed", verdict: "approve", thread_slug: "local/x", created_at: "2026-01-01T00:00:00Z" }];
  teamServer(t, { answer: () => ({ body: { items } }) });
  await withTeam("Acme", async () => {
    const lines = (await printed(() => cmdJobs([]))).split("\n");
    assert.match(lines.find((line) => line.trim())!, /JOB/);
    assert.equal(lines.filter((line) => line.trim()).at(-1)?.trim(), "Team  Acme (member)");
    assert.deepEqual(JSON.parse(await printed(() => cmdJobs(["--json"]))), { items, workspace: { type: "team", ...ACME } });
  });
});
