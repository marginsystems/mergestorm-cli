import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { MergeQueueEntryDto } from "../api.js";
import { mergeQueueBounceLabel } from "../stack-dto.js";
import { CommandError } from "../errors.js";
import {
  initialLineTabsState,
  layoutLineTabs,
  type LineTab,
} from "../ui/line-tabs.js";
import { visibleWidth } from "../ui/width.js";
import {
  buildQueueListLines,
  buildQueueListWithAdvice,
  cmdQueue,
  QUEUE_USAGE,
  resolveQueueEntryId,
} from "./queue.js";
import { cmdStack } from "./stack.js";
import { ACME, GLOBEX, printed, signedIn, teamServer } from "../team-server.testkit.js";
import { withTeam } from "../team-choice.js";

const stackId = "11111111-1111-4111-8111-111111111111";
const entryId = "22222222-2222-4222-8222-222222222222";
const entry: MergeQueueEntryDto = {
  id: entryId,
  stackId,
  owner: "acme",
  repo: "widgets",
  state: "waiting",
  position: 1,
  waitReason: "ci_pending on #42",
  bounceReason: null,
  bounceDetail: null,
  enqueuedBy: "human",
  enqueuedVia: "cli",
  enqueuedAt: "2026-08-25T10:00:00Z",
  attempts: 1,
  landedPrNumbers: [],
  verifyHeadSha: null,
  verifyBaseSha: null,
  finishedAt: null,
};

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalApiKey = process.env.MERGESTORM_API_KEY;
const originalApiUrl = process.env.MERGESTORM_API_URL;

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  if (originalApiKey === undefined) delete process.env.MERGESTORM_API_KEY;
  else process.env.MERGESTORM_API_KEY = originalApiKey;
  if (originalApiUrl === undefined) delete process.env.MERGESTORM_API_URL;
  else process.env.MERGESTORM_API_URL = originalApiUrl;
});

function configureApi(): void {
  process.env.MERGESTORM_API_KEY = "msk_live_queue_test";
  process.env.MERGESTORM_API_URL = "https://api.example.test";
}

async function captureJson(run: () => Promise<void>): Promise<unknown> {
  const output: string[] = [];
  console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
  await run();
  assert.equal(output.length, 1);
  return JSON.parse(output[0]!);
}

async function captureLines(run: () => Promise<void>): Promise<string> {
  const output: string[] = [];
  console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
  await run();
  return output.join("\n");
}

const STRIP_ANSI = /\u001b\[[0-9;]*m/g;
const strip = (s: string): string => s.replace(STRIP_ANSI, "");

describe("queue commands", { concurrency: false }, () => {
  test("a row that runs alone says why on its own line", () => {
    const alone = { kind: "no_other_ready", text: "Running alone: no other pull request is ready" };
    const [plain] = buildQueueListLines([entry]);
    assert.deepEqual(buildQueueListLines([{ ...entry, alone }]).map(strip), [strip(plain!), `      ${alone.text}`]);
    const held = "held out of batches: is a multi-PR stack; runs alone once the 1 older entry ahead of it has landed or bounced";
    const queued = { ...entry, state: "queued" as const, waitReason: held };
    assert.match(buildQueueListLines([queued]).join("\n"), /held out of batches/);
    assert.doesNotMatch(buildQueueListLines([{ ...queued, alone }]).join("\n"), /held out of batches/);
  });

  test("a live row with no note names the CI job it waits for", () => {
    const now = Date.parse("2026-12-24T21:18:00Z");
    const checks = [{ name: "CI scope", state: "queued" as const, startedAt: "2026-12-24T21:02:00Z", completedAt: null }];
    const live = { ...entry, state: "running" as const, waitReason: null, ci: { sha: "abc", observedAt: "2026-12-24T21:17:00Z", checks } };
    assert.match(strip(buildQueueListLines([live], false, now)[0]!), /waiting on "CI scope", queued for 16m \(0 of 1 checks passed\)/);
    assert.match(strip(buildQueueListLines([{ ...live, waitReason: "updating #42 from main" }], false, now)[0]!), /updating #42 from main/);
    assert.doesNotMatch(strip(buildQueueListLines([{ ...live, state: "queued" }], false, now)[0]!), /CI scope/);
  });

  test("mg queue help describes live and bounced entries", async () => {
    const out = await captureLines(() => cmdQueue(["--help"]));
    assert.equal(out, QUEUE_USAGE);
    assert.match(out, /live and recent bounced merge-queue entries/);
  });

  test("mg queue --json lists live entries", async () => {
    configureApi();
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
      });
      assert.equal(
        (init?.headers as Record<string, string>).Authorization,
        "Bearer msk_live_queue_test",
      );
      return Response.json({ entries: [entry] });
    };

    const body = await captureJson(() => cmdQueue(["--json"]));
    assert.deepEqual(body, { entries: [entry], pauses: [] });
    assert.deepEqual(calls, [
      {
        url: "https://api.example.test/api/v1/stacks/queue",
        method: "GET",
      },
    ]);
  });

  const pause = { pausedAt: "2026-12-26T02:00:00Z", resumesAt: "2026-12-26T04:00:00Z", reason: "release day, see #123", pausedBy: "ada" };
  const repoPause = { owner: "acme", repo: "widgets", ...pause };

  test("mg queue --json has the paused repositories next to the entries", async () => {
    configureApi();
    globalThis.fetch = async () => Response.json({ entries: [], pauses: [repoPause], fingerprint: "f" });
    assert.deepEqual(await captureJson(() => cmdQueue(["--json"])), { entries: [], pauses: [repoPause] });
  });

  test("mg queue shows each paused repository once above the entries, and also when nothing is queued", async () => {
    configureApi();
    const waitReason = "Merge queue paused by ada since 2026-12-26 02:00 UTC, until 2026-12-26 04:00 UTC: release day, see #123";
    const held = { ...entry, waitReason, pause };
    const list = async (entries: MergeQueueEntryDto[]) => {
      globalThis.fetch = async () => Response.json({ entries, pauses: [repoPause] });
      return strip(await captureLines(() => cmdQueue([], { canBrowse: () => false })));
    };
    const queued = await list([held, { ...held, id: "q2", state: "queued" }]);
    assert.equal(queued.match(/Merge queue paused by ada/g)?.length, 1);
    assert.equal(queued.match(/#123/g)?.length, 1);
    assert.ok(queued.indexOf("mergestorm queue resume acme/widgets") < queued.indexOf("◐ waiting"), queued);
    assert.match(queued, /◐ waiting +acme\/widgets +\S+ {2}paused$/m);
    const empty = await list([]);
    assert.match(empty, /acme\/widgets: Merge queue paused by ada[\s\S]*Nothing queued/);
  });

  test("a row of a paused queue keeps why its entry left the queue", () => {
    const left = { ...entry, state: "bounced" as const, waitReason: null, bounceReason: null, pause,
      bounceDetail: { kind: "restack_conflict" as const, prNumber: 12, headSha: "abc1234567890", conflictPaths: ["a.txt"], message: "" } };
    assert.match(strip(buildQueueListLines([left])[0]!), /restack conflict — a\.txt {2}#12@abc1234/);
  });

  test("mg queue pause and resume go to their own commands, wherever --json stands", async () => {
    configureApi();
    const posted: Array<[string, unknown]> = [];
    globalThis.fetch = async (input, init) => {
      posted.push([String(input), JSON.parse(String(init?.body))]);
      return Response.json(String(input).endsWith("/pause") ? { pause } : { resumed: true });
    };
    assert.deepEqual(await captureJson(() => cmdQueue(["--json", "Pause", "acme/widgets", "--reason", "pause"])), { pause });
    assert.deepEqual(await captureJson(() => cmdQueue(["resume", "acme/widgets", "--json"])), { resumed: true });
    assert.deepEqual(posted, [
      ["https://api.example.test/api/v1/stacks/queue/pause", { owner: "acme", repo: "widgets", reason: "pause" }],
      ["https://api.example.test/api/v1/stacks/queue/resume", { owner: "acme", repo: "widgets" }],
    ]);
  });

  test("mg queue add posts the stack and preserves the JSON envelope", async () => {
    configureApi();
    let requestBody: unknown;
    globalThis.fetch = async (input, init) => {
      assert.equal(
        String(input),
        `https://api.example.test/api/v1/stacks/${stackId}/enqueue`,
      );
      assert.equal(init?.method, "POST");
      requestBody = JSON.parse(String(init?.body));
      return Response.json({ entry, duplicate: false }, { status: 202 });
    };

    const body = await captureJson(() =>
      cmdQueue(["add", stackId, "--json"]),
    );
    assert.deepEqual(requestBody, {});
    assert.deepEqual(body, { entry, duplicate: false });
  });

  test("mg queue add says that the queue is paused, and nothing about it when it is not or the API does not say", async () => {
    configureApi();
    const answerWith = (answer: Record<string, unknown>) => {
      globalThis.fetch = async () => Response.json({ entry, duplicate: false, ...answer });
    };
    const add = async (answer: Record<string, unknown>) => {
      answerWith(answer);
      return strip(await captureLines(() => cmdQueue(["add", stackId]))).replace(/\s+/g, " ").trim();
    };
    const queued = `Queued ${stackId} at position ${entry.position}`;
    const paused = "acme/widgets: Merge queue paused by ada since 2026-12-26 02:00 UTC, until 2026-12-26 04:00 UTC: release day, see #123 " +
      "Resume it: mergestorm queue resume acme/widgets";
    assert.equal(await add({ pause }), `${queued} ${paused}`);
    assert.equal(await add({ pause, duplicate: true }), `Already queued ${stackId} at position ${entry.position} ${paused}`);
    for (const answer of [{}, { pause: null }, { pause: {} }]) assert.equal(await add(answer), queued);
    answerWith({ pause });
    assert.deepEqual(await captureJson(() => cmdQueue(["add", stackId, "--json"])), { entry, duplicate: false, pause });
  });

  test("mg queue rm resolves a stack id to its live entry id", async () => {
    configureApi();
    const urls: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      urls.push(url);
      if (init?.method !== "POST") {
        return Response.json({ entries: [entry] });
      }
      assert.equal(
        url,
        `https://api.example.test/api/v1/stacks/queue/${entryId}/cancel`,
      );
      return Response.json({
        entry: { ...entry, state: "cancelled", finishedAt: "2026-08-25T10:01:00Z" },
      });
    };

    const body = await captureJson(() =>
      cmdQueue(["rm", stackId, "--json"]),
    ) as { entry: MergeQueueEntryDto };
    assert.equal(body.entry.id, entryId);
    assert.equal(body.entry.state, "cancelled");
    assert.deepEqual(urls, [
      "https://api.example.test/api/v1/stacks/queue",
      `https://api.example.test/api/v1/stacks/queue/${entryId}/cancel`,
    ]);
  });

  test("mg queue front posts the stack of an entry id or a stack id", async () => {
    configureApi();
    const front = `https://api.example.test/api/v1/stacks/${stackId}/queue-front`;
    for (const id of [entryId, stackId]) {
      const posted: string[] = [];
      globalThis.fetch = async (input, init) => {
        if (init?.method !== "POST") return Response.json({ entries: [{ ...entry, state: "queued" }] });
        posted.push(String(input));
        assert.deepEqual(JSON.parse(String(init.body)), {});
        return Response.json({ entry: { ...entry, state: "queued", frontRank: -1 } });
      };
      const body = await captureJson(() => cmdQueue(["front", id, "--json"])) as { entry: { frontRank: number } };
      assert.equal(body.entry.frontRank, -1);
      const said = strip(await captureLines(() => cmdQueue(["front", id])));
      assert.match(said, new RegExp(`Moved ${stackId} to the front of the merge queue. It is tested next, by itself`));
      assert.deepEqual(posted, [front, front]);
    }
  });

  test("mg queue front says why an entry stays where it is", async () => {
    configureApi();
    const refusals = [
      [409, { error: "already_testing", message: "The merge queue is already testing it, so it stays where it is.", entry }, "already_testing", /front of the merge queue: The merge queue is already testing it, so it stays where it is\.$/],
      [409, { error: "already_finished", entry: { ...entry, state: "landed" } }, "already_finished", /already_finished \(landed\)/],
      [404, { error: "entry_not_found" }, "entry_not_found", /^Merge queue entry not found$/],
    ] as const;
    for (const [status, refusal, code, words] of refusals) {
      globalThis.fetch = async (_input, init) =>
        init?.method === "POST" ? Response.json(refusal, { status }) : Response.json({ entries: [entry] });
      await assert.rejects(
        () => cmdQueue(["front", stackId, "--json"]),
        (err: unknown) => err instanceof CommandError && err.code === code && words.test(err.message),
      );
    }
    await assert.rejects(() => cmdQueue(["front"]), /usage: mergestorm queue front <entry-id\|stack-id>/);
    await assert.rejects(() => cmdQueue(["front", stackId, "extra"]), /usage: mergestorm queue front <entry-id\|stack-id>/);
  });

  test("the list says that a queued entry was moved until the queue gives the reason it runs alone", () => {
    const moved = { ...entry, state: "queued" as const, waitReason: null, movedToFront: true };
    const alone = { kind: "moved_to_front", text: "Will run alone: it was moved to the front, so it is tested by itself" };
    assert.deepEqual(buildQueueListLines([moved]).map(strip).slice(1), ["      Moved to the front"]);
    assert.deepEqual(buildQueueListLines([{ ...moved, alone }]).map(strip).slice(1), [`      ${alone.text}`]);
    assert.equal(buildQueueListLines([{ ...moved, state: "running" }]).length, 1);
    assert.equal(buildQueueListLines([{ ...moved, movedToFront: false }]).length, 1);
  });

  test("mg queue add maps a 404 stack_not_found error", async () => {
    configureApi();
    globalThis.fetch = async (input, init) => {
      assert.equal(
        String(input),
        `https://api.example.test/api/v1/stacks/${stackId}/enqueue`,
      );
      assert.equal(init?.method, "POST");
      return Response.json({ error: "stack_not_found" }, { status: 404 });
    };
    await assert.rejects(
      () => cmdQueue(["add", stackId, "--json"]),
      (err: unknown) =>
        err instanceof CommandError && err.message === "Stack not found",
    );
  });

  test("mg queue rm maps a 404 entry_not_found error", async () => {
    configureApi();
    globalThis.fetch = async (input, init) => {
      if (init?.method !== "POST") {
        return Response.json({ entries: [entry] });
      }
      assert.equal(
        String(input),
        `https://api.example.test/api/v1/stacks/queue/${entryId}/cancel`,
      );
      return Response.json({ error: "entry_not_found" }, { status: 404 });
    };
    await assert.rejects(
      () => cmdQueue(["rm", stackId, "--json"]),
      (err: unknown) =>
        err instanceof CommandError &&
        err.message === "Merge queue entry not found",
    );
  });

  test("mg queue list maps a generic 404 to the not-available message", async () => {
    configureApi();
    globalThis.fetch = async () =>
      Response.json({ error: "entry_not_found" }, { status: 404 });
    await assert.rejects(
      () => cmdQueue(["--json"]),
      (err: unknown) =>
        err instanceof CommandError &&
        err.message ===
          "Merge queue API is not available on this server yet. Deploy the API update or use the dashboard.",
    );
  });

  test("mg queue add prints the refusal for an unchanged conflict", async () => {
    configureApi();
    const message =
      "Not queued: #3267 still conflicts with main. The last queue attempt bounced: #3267 conflicts with main at f721498 in 4 files — merge main into mg-stack-86 (or Fix with Cyclone), push, then enqueue again. Neither #3267 (1287927) nor main (f721498) has moved since.";
    globalThis.fetch = async () =>
      Response.json(
        { error: "conflict_unchanged", message, conflict: { prNumber: 3267 } },
        { status: 409 },
      );
    await assert.rejects(
      () => cmdQueue(["add", stackId]),
      (err: unknown) => err instanceof CommandError && err.message === message,
    );
  });

  test("mg queue add prints the refusal for a PR with failing CI", async () => {
    configureApi();
    const message =
      "#3267 has failing CI on 1287927 (Core CI (Node 22)). The merge queue does not take a PR with red CI: fix it or re-run the check, then enqueue again.";
    globalThis.fetch = async () =>
      Response.json(
        { error: "ci_failed", message, ci: { prNumber: 3267, headSha: "1287927", failingCheck: "Core CI (Node 22)" } },
        { status: 409 },
      );
    await assert.rejects(
      () => cmdQueue(["add", stackId]),
      (err: unknown) => err instanceof CommandError && err.message === message,
    );
  });

  test("mg queue add prints the refusal for a head Vortex has not cleared", async () => {
    configureApi();
    const message =
      "Not queued: Vortex's review of #2254 at 7c60668 has 7 open findings. Fix the real ones and push, or record a wrong one with mg dismiss, then enqueue again. Nothing was enqueued.";
    globalThis.fetch = async () =>
      Response.json(
        {
          error: "vortex_not_green",
          message,
          review: { prNumber: 2254, headSha: "7c6066803a23a293fbdd183ff0e596ca73781c73", state: "not_clear", openFindings: 7 },
        },
        { status: 409 },
      );
    await assert.rejects(
      () => cmdQueue(["add", stackId]),
      (err: unknown) => err instanceof CommandError && err.message === message,
    );
  });

  test("mg queue add prints the refusal when the Vortex review cannot be read", async () => {
    configureApi();
    const message =
      "Not queued: Mergestorm could not read the Vortex review of #2254, so it cannot check the head being queued is cleared. Nothing was enqueued; try again.";
    globalThis.fetch = async () => Response.json({ error: "review_unreadable", message }, { status: 503 });
    await assert.rejects(
      () => cmdQueue(["add", stackId]),
      (err: unknown) => err instanceof CommandError && err.message === message,
    );
  });

  test("mg queue rm surfaces a 409 already_finished cancel", async () => {
    configureApi();
    globalThis.fetch = async (input, init) => {
      if (init?.method !== "POST") {
        return Response.json({ entries: [entry] });
      }
      return Response.json(
        { error: "already_finished", entry: { ...entry, state: "landed" } },
        { status: 409 },
      );
    };
    await assert.rejects(
      () => cmdQueue(["rm", stackId, "--json"]),
      (err: unknown) =>
        err instanceof CommandError &&
        err.message.startsWith("Failed to remove merge queue entry (HTTP 409)"),
    );
  });

  test("mg queue add prints Already queued for a duplicate without --json", async () => {
    configureApi();
    globalThis.fetch = async (input, init) => {
      assert.equal(
        String(input),
        `https://api.example.test/api/v1/stacks/${stackId}/enqueue`,
      );
      assert.equal(init?.method, "POST");
      return Response.json({ duplicate: true }, { status: 202 });
    };

    const out = strip(await captureLines(() => cmdQueue(["add", stackId])));
    assert.match(out, /Already queued/);
  });

  test("mg queue add prints Queued with the position for a fresh enqueue without --json", async () => {
    configureApi();
    globalThis.fetch = async (input, init) => {
      assert.equal(
        String(input),
        `https://api.example.test/api/v1/stacks/${stackId}/enqueue`,
      );
      assert.equal(init?.method, "POST");
      return Response.json({ entry, duplicate: false }, { status: 202 });
    };

    const out = strip(await captureLines(() => cmdQueue(["add", stackId])));
    assert.match(out, new RegExp(`Queued ${stackId} at position 1`));
  });

  test("mg queue rm prints the removed entry id without --json", async () => {
    configureApi();
    globalThis.fetch = async (input, init) => {
      if (init?.method !== "POST") {
        return Response.json({ entries: [entry] });
      }
      assert.equal(
        String(input),
        `https://api.example.test/api/v1/stacks/queue/${entryId}/cancel`,
      );
      return Response.json({ entry: { ...entry, state: "cancelled" } });
    };

    const out = strip(await captureLines(() => cmdQueue(["rm", stackId])));
    assert.match(out, new RegExp(`Removed ${entryId} from the merge queue`));
  });

  test("mg queue rm prints Cancel requested for a merging entry", async () => {
    configureApi();
    globalThis.fetch = async (_input, init) => {
      if (init?.method !== "POST") {
        return Response.json({ entries: [{ ...entry, state: "running" }] });
      }
      return Response.json(
        { entry: { ...entry, state: "running" }, cancelRequested: true },
        { status: 202 },
      );
    };

    const out = strip(await captureLines(() => cmdQueue(["rm", stackId])));
    assert.match(out, new RegExp(`Cancel requested for ${entryId}`));
    assert.doesNotMatch(out, /Removed/);
  });

  test("buildQueueListLines renders the empty-queue hint", () => {
    const lines = buildQueueListLines([]);
    assert.match(strip(lines.join("\n")), /Nothing queued/);
    assert.ok(lines.some((line) => line.includes("queue add")));
  });

  test("buildQueueListLines renders waitReason and falls back to bounceReason", () => {
    const withWait = strip(buildQueueListLines([entry]).join("\n"));
    assert.match(withWait, /ci_pending on #42/);
    assert.match(withWait, /◐\s+waiting/);
    assert.match(withWait, /acme\/widgets/);
    assert.match(withWait, /11111111/);
    assert.match(withWait, /by human/);
    const bounced = {
      ...entry,
      state: "bounced" as const,
      waitReason: null,
      bounceReason: "unit broke",
    };
    const withBounce = strip(buildQueueListLines([bounced]).join("\n"));
    assert.match(withBounce, /unit broke/);
    assert.match(withBounce, /×\s+bounced/);
  });

  test("the queue list names the PR an entry waits for, and does not take it for the entry's own PR", () => {
    const [row] = buildQueueListLines([{ ...entry, state: "queued", waitReason: "waits for the next batch: kept apart from #12" }]).map(strip);
    assert.match(row!, /waits for the next batch: kept apart from #12$/);
    assert.equal(row!.match(/#12/g)?.length, 1);
  });

  test("a queued row takes no number from its reason, which may name another PR (#12410)", () => {
    for (const waitReason of ["#12 was cancelled", "#11 head moved before it landed"]) {
      const row = strip(buildQueueListLines([{ ...entry, state: "queued", waitReason }])[0]!);
      assert.ok(row.includes(waitReason), row);
      assert.equal(row.match(/#\d+/g)?.length, 1, row);
    }
    const leftOut = strip(buildQueueListLines([{ ...entry, state: "queued", waitReason: "left out of merge queue batch abcd1234: #12 was cancelled" }])[0]!);
    assert.equal(leftOut.match(/#12/g)?.length, 2, leftOut);
    assert.equal(strip(buildQueueListLines([entry])[0]!).match(/#42/g)?.length, 2);
  });

  test("the queue list puts the stewardess's advice under its entry, within the width of the list", () => {
    const text = "Keep apart from #12 and #15: both change the function that claims the next entry. Goes well with #14: two parts of one export.";
    const advised = { ...entry, state: "queued" as const, stewardess: { text, at: "2026-12-24T20:00:00Z" } };
    const lines = buildQueueListWithAdvice([advised, entry]).map(strip);
    assert.match(lines[0]!, /○\s+queued/);
    assert.match(lines[lines.length - 1]!, /◐\s+waiting/);
    const said = lines.slice(1, -1);
    assert.ok(said.length > 1 && said.every((line) => line.startsWith("      ") && visibleWidth(line) <= 80), said.join("\n"));
    assert.equal(said.map((line) => line.trim()).join(" "), `Stewardess: ${text}`);
    assert.deepEqual(buildQueueListWithAdvice([]), buildQueueListLines([]));
  });

  test("mg queue list opens the Queue tabs browser when canBrowse", async () => {
    configureApi();
    globalThis.fetch = async () => Response.json({ entries: [entry] });
    let tabs: LineTab[] | undefined;
    await cmdQueue([], {
      canBrowse: () => true,
      runLineTabsBrowser: async (opts) => {
        tabs = opts.tabs;
      },
    });
    assert.equal(tabs?.length, 1);
    assert.equal(tabs?.[0]?.id, "queue");
    assert.equal(tabs?.[0]?.label, "Queue");
    const text = strip((tabs?.[0]?.lines ?? []).join("\n"));
    assert.match(text, /◐\s+waiting/);
    assert.match(text, /ci_pending on #42/);
    assert.match(text, /11111111/);
    assert.doesNotMatch(text, new RegExp(stackId));
  });

  test("mg queue list presents lines when not a TTY", async () => {
    configureApi();
    globalThis.fetch = async () => Response.json({ entries: [entry] });
    const out = strip(
      await captureLines(() =>
        cmdQueue([], { canBrowse: () => false }),
      ),
    );
    assert.match(out, /◐\s+waiting/);
    assert.match(out, /ci_pending on #42/);
    assert.match(out, new RegExp(stackId));
    assert.doesNotMatch(out, /"entries"/);
  });

  test("queue TUI layout fits rows within the boxed content width with state glyphs", () => {
    const longReason = "ci_pending on #42 please";
    const rows: MergeQueueEntryDto[] = [
      entry,
      { ...entry, id: "q2", state: "queued", waitReason: null, position: 2 },
      { ...entry, id: "q3", state: "running", waitReason: null, position: 3 },
      {
        ...entry,
        id: "q4",
        state: "bounced",
        waitReason: null,
        bounceReason: "ci_failure",
        position: 4,
      },
      { ...entry, id: "q5", waitReason: longReason, verifyHeadSha: "abc1234567890", position: 5 },
    ];
    const lines = buildQueueListLines(rows);
    const text = strip(lines.join("\n"));
    assert.match(text, /○\s+queued/);
    assert.match(text, /●\s+running/);
    assert.match(text, /◐\s+waiting/);
    assert.match(text, /×\s+bounced/);
    for (const line of lines) {
      assert.ok(
        visibleWidth(line) <= 80,
        `queue row is ${visibleWidth(line)} cells (content is 80 at 80 cols): ${strip(line)}`,
      );
    }
    const layout = layoutLineTabs(
      [{ id: "queue", label: "Queue", lines }],
      initialLineTabsState(1),
      80,
      16,
      false,
    );
    assert.match(strip(layout.lines.join("\n")), /\[Queue\]/);
    assert.match(strip(layout.lines.join("\n")), new RegExp(longReason));
    for (const row of layout.lines) {
      assert.ok(visibleWidth(row) <= 79, `layout row is ${visibleWidth(row)} cells`);
    }
  });

  test("entry id wins over a colliding stack id", () => {
    const collision = {
      ...entry,
      id: stackId,
      stackId: "33333333-3333-4333-8333-333333333333",
    };
    assert.equal(resolveQueueEntryId(stackId, [entry, collision]), stackId);
  });

  test("mg stack auto-promote is an unknown subcommand (#1505)", async () => {
    configureApi();
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return Response.json({});
    };
    await assert.rejects(
      () => cmdStack(["auto-promote", "on", stackId, "--json"]),
      /unknown stack subcommand: auto-promote/,
    );
    assert.equal(fetchCalled, false);
  });
});


test("queue bounced rows show the PR head and shared structured bounce label", () => {
  const bounced: MergeQueueEntryDto = {
    ...entry,
    state: "bounced",
    waitReason: null,
    bounceReason: "legacy reason",
    bounceDetail: {
      kind: "restack_conflict",
      prNumber: 12,
      headSha: "abc1234567890",
      conflictPaths: ["a.txt", "b.txt"],
      message: "restack guidance",
    },
    verifyHeadSha: "fffffff000000",
  };
  const text = strip(buildQueueListLines([bounced]).join("\n"));
  assert.match(text, /#12@abc1234/);
  assert.equal(mergeQueueBounceLabel(bounced), "restack conflict — a.txt, b.txt");
  assert.ok(text.includes("restack conflict — a.txt, b.txt"));
  assert.doesNotMatch(text, /restack guidance/);
  assert.doesNotMatch(text, /legacy reason|fffffff/);
});

test("queue waiting rows show the named PR at the verified head with the wait reason", () => {
  const waiting = { ...entry, verifyHeadSha: "abc1234567890" };
  const text = strip(buildQueueListLines([waiting]).join("\n"));
  assert.match(text, /#42@abc1234/);
  assert.ok(text.includes(entry.waitReason!));
});

test("queue rows without PR or SHA details do not invent an identity", () => {
  const text = strip(buildQueueListLines([{
    ...entry, waitReason: null, bounceReason: "legacy bounce", state: "bounced",
  }]).join("\n"));
  assert.match(text, /legacy bounce/);
  assert.doesNotMatch(text, /#|@|undefined|null/);
});

test("queue rows with a zero bounce PR do not invent an identity", () => {
  const text = strip(buildQueueListLines([{
    ...entry,
    state: "bounced",
    waitReason: null,
    bounceReason: null,
    bounceDetail: {
      kind: "ci_failure",
      prNumber: 0,
      headSha: "abc1234567890",
      failingCheck: "unit tests",
    },
  }]).join("\n"));
  assert.doesNotMatch(text, /#0|@abc1234/);
});

const ownQueue = (entries: unknown[]) => ({ entries, pauses: [] });

test("queue says which team it lists, in the text and the JSON", async (t) => {
  await signedIn(t);
  teamServer(t, { answer: () => ({ body: ownQueue([]) }) });
  await withTeam("Acme", async () => {
    assert.match(await printed(() => cmdQueue([], { canBrowse: () => false })), /Team {2}Acme \(member\)/);
    assert.deepEqual(JSON.parse(await printed(() => cmdQueue(["--json"]))), { ...ownQueue([]), workspace: { type: "team", ...ACME } });
  });
});

test("queue rm and front find an entry or stack of the person's teams by its id", async (t) => {
  await signedIn(t);
  const entry = { id: "aaaaaaaa-1111-4111-8111-111111111111", stackId: "bbbbbbbb-1111-4111-8111-111111111111", state: "queued" };
  const calls = teamServer(t, { answer: ({ method, team }) => ({ body: method === "GET" ? ownQueue(team === GLOBEX.id ? [entry] : []) : { ok: true } }) });
  assert.match(await printed(() => cmdQueue(["rm", entry.stackId])), /Team {2}Globex Labs \(admin\)/);
  assert.deepEqual([calls.at(-1)?.route, calls.at(-1)?.team], [`/api/v1/stacks/queue/${entry.id}/cancel`, GLOBEX.id]);
  assert.deepEqual(JSON.parse(await printed(() => cmdQueue(["front", entry.id, "--json"]))), { ok: true, workspace: { type: "team", ...GLOBEX } });
  assert.deepEqual([calls.at(-1)?.route, calls.at(-1)?.team], [`/api/v1/stacks/${entry.stackId}/queue-front`, GLOBEX.id]);
  calls.length = 0;
  await withTeam("Acme", () => printed(() => cmdQueue(["rm", entry.id])));
  assert.ok(calls.every(({ route, team }) => route === "/api/v1/teams" || team === ACME.id));
});
