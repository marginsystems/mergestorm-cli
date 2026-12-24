import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Config } from "./config.js";
import { CommandError } from "./errors.js";
import { closeStack } from "./stack-close.js";

const cfg: Config = { apiKey: "msk_live_test", apiBase: "https://api.example.test" };
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("closeStack posts to the close route and names what stayed open when it fails", async () => {
  const seen: Array<{ url: string; method: string }> = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), method: init?.method ?? "GET" });
    return new Response(JSON.stringify({ closed: [13, 12], abandoned: true, deleted: true }), { status: 200 });
  };
  assert.deepEqual(await closeStack("stack-1", cfg), { closed: [13, 12], abandoned: true, deleted: true });
  assert.deepEqual(seen, [{ url: "https://api.example.test/api/v1/stacks/stack-1/close", method: "POST" }]);

  const failures: Array<[number, unknown, string, RegExp]> = [
    [502, { error: "github_close_failed", message: "failed to close #12", closed: [13], failed: [{ prNumber: 12, message: "Bad gateway" }] },
      "github_close_failed", /is not closed\. Still open: #12 \(Bad gateway\)\. Already closed: #13\. Run the command again/],
    [502, { error: "deletion_unconfirmed", message: "unconfirmed", closed: [12, 13] },
      "deletion_unconfirmed", /could not confirm that the stack is gone\. Already closed: #12, #13\. Check with mg stack sync stack-1/],
    [500, { error: "abandon_failed", message: "trunk delete refused", closed: [12] },
      "abandon_failed", /is not closed: trunk delete refused\. Already closed: #12\. Run the command again/],
  ];
  for (const [status, body, reason, message] of failures) {
    globalThis.fetch = async () => new Response(JSON.stringify(body), { status });
    await assert.rejects(() => closeStack("stack-1", cfg), (err: unknown) => {
      assert.ok(err instanceof CommandError);
      assert.equal(err.code, "stack_close_failed");
      assert.equal(err.exitCode, 1);
      assert.equal(err.reason, reason);
      assert.match(err.message, message);
      return true;
    });
  }

  globalThis.fetch = async () => new Response(JSON.stringify({ error: "stack_not_found" }), { status: 404 });
  await assert.rejects(() => closeStack("stack-1", cfg), (err: unknown) => err instanceof CommandError && err.code === "stack_not_found");
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "nothing_to_close", message: "no open PRs or live unit" }), { status: 422 });
  await assert.rejects(() => closeStack("stack-1", cfg), /no open PRs or live unit/);
});
