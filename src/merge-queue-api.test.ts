import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Config } from "./config.js";
import { CommandError } from "./errors.js";
import { cancelMergeQueueEntry, enqueueStack, moveStackToQueueFront } from "./merge-queue-api.js";

const cfg: Config = {
  apiKey: "msk_live_test_revoked_key",
  apiBase: "https://api.example.test",
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(status: number, body: unknown): string[] {
  const requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(`${init?.method} ${String(input)}`);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  return requests;
}

test("enqueueStack prints the server's own line for a GitHub read failure, and a fixed line when there is none", async () => {
  mockFetch(503, {
    error: "github_unreadable",
    message: "Not queued: Mergestorm could not read #7 from GitHub, so it cannot record the head being queued. Nothing was enqueued; try again.",
  });
  await assert.rejects(
    () => enqueueStack("stack-1", cfg),
    (err: unknown) =>
      err instanceof CommandError &&
      err.code === "github_unreadable" &&
      err.exitCode === 1 &&
      err.message === "Not queued: Mergestorm could not read #7 from GitHub, so it cannot record the head being queued. Nothing was enqueued; try again.",
  );
  for (const message of [undefined, 7, "  ", "\u001b[2J"]) {
    mockFetch(503, { error: "github_unreadable", ...(message === undefined ? {} : { message }) });
    await assert.rejects(
      () => enqueueStack("stack-1", cfg),
      (err: unknown) =>
        err instanceof CommandError &&
        err.code === "github_unreadable" &&
        err.exitCode === 1 &&
        err.message === "GitHub could not be read just now; try again.",
    );
  }
});

test("enqueueStack strips escape sequences and control characters from the server's GitHub read failure", async () => {
  mockFetch(503, {
    error: "github_unreadable",
    message: "Not queued: \u001b[31mcould not read\u001b[0m #7\u0007\u009b from GitHub\r; try again.",
  });
  await assert.rejects(
    () => enqueueStack("stack-1", cfg),
    (err: unknown) =>
      err instanceof CommandError && err.message === "Not queued: could not read #7 from GitHub; try again.",
  );
});

test("cancelMergeQueueEntry keeps the raw failure for github_unreadable", async () => {
  mockFetch(503, { error: "github_unreadable", message: "Not queued." });
  await assert.rejects(
    () => cancelMergeQueueEntry("entry-1", cfg),
    (err: unknown) =>
      err instanceof CommandError &&
      err.code === undefined &&
      err.message ===
        'Failed to remove merge queue entry (HTTP 503): {"error":"github_unreadable","message":"Not queued."}',
  );
});

test("enqueueStack prints the server's Surge message and keeps other refusals as they were", async () => {
  mockFetch(400, { error: "cyclone_not_connected", reason: "surge_not_connected", message: "Install the Mergestorm Surge GitHub App to adopt this pull request. Surge is the write app: adopt, restack, the merge queue, and Auto land all run through it. Install it in Settings → CI runners." });
  await assert.rejects(
    () => enqueueStack("stack-1", cfg),
    (err: unknown) => err instanceof CommandError && err.reason === "surge_not_connected" && err.message === "Install the Mergestorm Surge GitHub App to adopt this pull request. Surge is the write app: adopt, restack, the merge queue, and Auto land all run through it. Install it in Settings → CI runners.",
  );
  mockFetch(400, { error: "cyclone_not_connected", message: "Connect Cyclone." });
  await assert.rejects(
    () => enqueueStack("stack-1", cfg),
    (err: unknown) =>
      err instanceof CommandError &&
      err.message ===
        'Failed to add stack to merge queue (HTTP 400): {"error":"cyclone_not_connected","message":"Connect Cyclone."}',
  );
  mockFetch(503, { error: "busy" });
  await assert.rejects(
    () => enqueueStack("stack-1", cfg),
    (err: unknown) =>
      err instanceof CommandError &&
      err.message === 'Failed to add stack to merge queue (HTTP 503): {"error":"busy"}',
  );
});

test("cancelMergeQueueEntry names the state of an entry that already finished", async () => {
  mockFetch(409, { error: "already_finished", entry: { id: "q-1", state: "landed" } });
  await assert.rejects(
    () => cancelMergeQueueEntry("q-1", cfg),
    (err: unknown) => err instanceof CommandError && err.code === "already_finished" && err.reason === "landed",
  );
});

test("moveStackToQueueFront posts to the stack's route and prints why a pull request cannot be moved", async () => {
  const requests = mockFetch(200, { entry: { id: "q-1", movedToFront: true } });
  assert.deepEqual(await moveStackToQueueFront("stack/1", cfg), { entry: { id: "q-1", movedToFront: true } });
  assert.deepEqual(requests, ["POST https://api.example.test/api/v1/stacks/stack%2F1/queue-front"]);

  const line = "The merge queue is already testing it, so it stays where it is.";
  mockFetch(409, { error: "already_testing", message: line });
  await assert.rejects(
    () => moveStackToQueueFront("stack-1", cfg),
    (err: unknown) =>
      err instanceof CommandError &&
      err.code === "already_testing" &&
      err.message === `Failed to move stack to the front of the merge queue: ${line}`,
  );
  mockFetch(404, { error: "entry_not_found" });
  await assert.rejects(
    () => moveStackToQueueFront("stack-1", cfg),
    (err: unknown) => err instanceof CommandError && err.code === "entry_not_found",
  );
});
