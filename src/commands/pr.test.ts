import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { CommandError, REVIEW_EXIT } from "../errors.js";
import { cmdPr, parsePrArgs } from "./pr.js";

type MockResponse = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

let advancePoll: ((ms: number) => void) | undefined;
let originalFetch: typeof globalThis.fetch | undefined;
let originalApiKey: string | undefined;
let originalApiUrl: string | undefined;

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = undefined;
  advancePoll = undefined;
  if (originalApiKey === undefined) delete process.env.MERGESTORM_API_KEY;
  else process.env.MERGESTORM_API_KEY = originalApiKey;
  if (originalApiUrl === undefined) delete process.env.MERGESTORM_API_URL;
  else process.env.MERGESTORM_API_URL = originalApiUrl;
  originalApiKey = undefined;
  originalApiUrl = undefined;
});

function withApiKey(): void {
  originalApiKey = process.env.MERGESTORM_API_KEY;
  originalApiUrl = process.env.MERGESTORM_API_URL;
  process.env.MERGESTORM_API_KEY = "msk_live_pr_test";
  process.env.MERGESTORM_API_URL = "https://api.example.test";
}

function review(status: string, headSha = "abc123def456", extra: object = {}): object {
  return {
    schema: "mergestorm.pr_review/v1",
    id: "review-1",
    owner: "acme",
    repo: "widgets",
    pr_number: 12,
    status,
    raw_status: status,
    phase: null,
    verdict: "approve",
    head_sha: headSha,
    review_count: 1,
    skip_reason: null,
    reviewed_at: "2026-09-01T00:00:00Z",
    finding_count: 0,
    findings: { inline: [], offDiff: [] },
    patch_policy: null,
    ...extra,
  };
}

function mockPrFetch(responses: MockResponse[]): {
  calls: () => string[];
} {
  originalFetch = globalThis.fetch;
  const urls: string[] = [];
  let index = 0;
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    const response = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    if (index > responses.length) advancePoll?.(Number(new URL(String(input)).searchParams.get("wait") ?? 0) * 1000);
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "Content-Type": "application/json", ...response.headers },
    });
  };
  return { calls: () => urls };
}

async function captureOutput(
  fn: () => Promise<void>,
): Promise<{ stdout: string[]; stderr: string[]; error: unknown }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
  try {
    await fn();
    return { stdout, stderr, error: null };
  } catch (error) {
    return { stdout, stderr, error };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function fakeClock() {
  let time = 0;
  advancePoll = (ms) => { time += ms; };
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}

describe("pr", { concurrency: false }, () => {
  test("parses both target forms and rejects invalid PR numbers", () => {
    assert.deepEqual(parsePrArgs(["acme/widgets#12"]), {
      owner: "acme",
      repo: "widgets",
      prNumber: 12,
      format: "json",
      wait: false,
      start: false,
      afterSha: undefined,
      pass: undefined,
      afterPass: undefined,
      timeoutMs: 480_000,
    });
    assert.equal(parsePrArgs(["acme/widgets", "12"]).prNumber, 12);
    assert.throws(() => parsePrArgs(["acme/widgets#0"]), /usage: mergestorm pr/);
    assert.throws(() => parsePrArgs(["acme/widgets"]), /usage: mergestorm pr/);
    assert.throws(() => parsePrArgs(["junk", "12"]), /usage: mergestorm pr/);
  });

  test("one-shot JSON uses only the PR review endpoint", async () => {
    withApiKey();
    const mock = mockPrFetch([{ status: 200, body: review("completed") }]);
    const captured = await captureOutput(() => cmdPr(["acme/widgets#12", "--json"]));
    assert.equal(captured.error, null);
    const envelope = JSON.parse(captured.stdout[0]!);
    assert.equal(envelope.schema, "mergestorm.pr_review/v1");
    assert.equal(mock.calls().length, 1);
    assert.equal(
      mock.calls()[0],
      "https://api.example.test/api/v1/stacks/pr-review?owner=acme&repo=widgets&pr_number=12",
    );
    assert.equal(mock.calls()[0]!.includes("/stacks/enrich"), false);
    assert.equal(mock.calls()[0]!.includes("/api/v1/reviews"), false);
  });

  test("pretty output renders inline finding bodies", async () => {
    withApiKey();
    mockPrFetch([
      {
        status: 200,
        body: review("completed", "abc123", {
          verdict: "request_changes",
          finding_count: 1,
          skip_reason: "nothing_new",
          findings: {
            inline: [
              {
                path: "src/a.ts",
                line: 4,
                severity: "high",
                body: "Guard this input.",
              },
            ],
            offDiff: [],
          },
        }),
      },
    ]);
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--pretty"]),
    );
    assert.equal(captured.error, null);
    const text = captured.stdout.join("\n");
    assert.match(text, /Status:\s+completed/);
    assert.match(text, /Head:\s+abc123/);
    assert.match(text, /Finding count:\s+1/);
    assert.match(text, /Skip reason:\s+nothing_new/);
    assert.match(text, /Guard this input\./);
  });

  test("the output names the commit the pull request moved on to after the review", async () => {
    withApiKey();
    const moved = { status: 200, body: review("completed", "dd3839c000", { newer_head_sha: "f581f86000" }) };
    mockPrFetch([moved, moved, { status: 200, body: review("completed", "dd3839c000") }]);
    const read = async (format: "--pretty" | "--json") => {
      const captured = await captureOutput(() => cmdPr(["acme/widgets#12", format]));
      assert.equal(captured.error, null);
      return captured.stdout.join("\n");
    };
    assert.match(await read("--pretty"), /Head:\s+dd3839c000\nNewer head:\s+f581f86000 \(this review does not cover it\)\n/);
    assert.equal(JSON.parse(await read("--json")).newer_head_sha, "f581f86000");
    assert.doesNotMatch(await read("--pretty"), /Newer head/);
  });

  test("pretty output says which setting kept auto-review off", async () => {
    withApiKey();
    mockPrFetch([{ status: 200, body: review("skipped", "abc123", { skip_reason: "auto_review_off", auto_review_off_for: "stack" }) }]);
    const captured = await captureOutput(() => cmdPr(["acme/widgets#12", "--pretty"]));
    assert.equal(captured.error, null);
    assert.match(captured.stdout.join("\n"), /Skip reason:\s+auto-review is off for this stack$/m);
  });

  test("wait stops when an in-progress pass completes", async () => {
    withApiKey();
    const mock = mockPrFetch([
      { status: 200, body: review("in_progress") },
      { status: 200, body: review("completed") },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait"], { poll: clock }),
    );
    assert.equal(captured.error, null);
    assert.equal(mock.calls().length, 2);
    assert.equal(JSON.parse(captured.stdout[0]!).status, "completed");
  });

  test("wait after-sha ignores a resting previous pass", async () => {
    withApiKey();
    const mock = mockPrFetch([
      { status: 200, body: review("completed", "oldold0") },
      { status: 200, body: review("completed", "abc123def456") },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(
        ["acme/widgets#12", "--json", "--wait", "--after-sha", "ABC123DEF"],
        { poll: clock },
      ),
    );
    assert.equal(captured.error, null);
    assert.equal(mock.calls().length, 2);
    assert.equal(
      new URL(mock.calls()[1]!).searchParams.get("after_sha"),
      "ABC123DEF",
    );
    assert.equal(JSON.parse(captured.stdout[0]!).head_sha, "abc123def456");
  });

  test("wait continues while the raw review status is in progress", async () => {
    withApiKey();
    const mock = mockPrFetch([
      {
        status: 200,
        body: review("failed", "abc123def456", { raw_status: "in_progress" }),
      },
      { status: 200, body: review("completed") },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait"], { poll: clock }),
    );
    assert.equal(captured.error, null);
    assert.equal(mock.calls().length, 2);
    assert.equal(JSON.parse(captured.stdout[0]!).status, "completed");
  });

  test("wait treats 404 as a pass not persisted yet", async () => {
    withApiKey();
    const mock = mockPrFetch([
      { status: 404, body: { error: "not_found" } },
      { status: 200, body: review("completed") },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait"], { poll: clock }),
    );
    assert.equal(captured.error, null);
    assert.equal(mock.calls().length, 2);
  });

  test("wait timeout exits with REVIEW_EXIT.timeout", async () => {
    withApiKey();
    mockPrFetch([{ status: 200, body: review("in_progress") }]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait", "--timeout", "0.01"], {
        poll: clock,
      }),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.exitCode, REVIEW_EXIT.timeout);
    assert.equal(captured.error.code, "review_timeout");
  });

  test("wait timeout with no review ever seen says none exists and what to do", async () => {
    withApiKey();
    mockPrFetch([{ status: 404, body: { error: "not_found" } }]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait", "--after-sha", "abc123def456", "--timeout", "0.01"], {
        poll: clock,
      }),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.exitCode, REVIEW_EXIT.timeout);
    assert.equal(captured.error.code, "review_timeout");
    assert.match(captured.error.message, /No Vortex review exists for acme\/widgets#12 at abc123def456 yet\./);
    assert.match(captured.error.message, /start it with mergestorm pr acme\/widgets#12 --start --head abc123def456 \(the MCP tool review_start_pr is the same start\), or review the branch locally with mg review/);
  });

  test("wait timeout after an in-progress review was seen keeps the plain timeout message", async () => {
    withApiKey();
    mockPrFetch([{ status: 200, body: review("in_progress") }]);
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait", "--timeout", "0.01"], { poll: fakeClock() }),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.message, "Timed out waiting for PR review acme/widgets#12");
  });

  test("wait timeout after exhausted API timeouts does not report no review", async () => {
    withApiKey();
    originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait", "--timeout", "10"], {
        poll: fakeClock(),
      }),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.code, "review_timeout");
    assert.equal(captured.error.message, "Timed out waiting for PR review acme/widgets#12");
    assert.equal(calls, 4);
  });

  test("wait maps exhausted 429 retries to rate_limited", async () => {
    withApiKey();
    mockPrFetch([
      { status: 429, body: { error: "rate_limited" } },
      { status: 429, body: { error: "rate_limited" } },
      { status: 429, body: { error: "rate_limited" } },
      {
        status: 429,
        body: { error: "rate_limited", retry_after_seconds: 2 },
        headers: { "Retry-After": "2" },
      },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(["acme/widgets#12", "--json", "--wait", "--timeout", "30"], {
        poll: { ...clock, random: () => 0 },
      }),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.exitCode, REVIEW_EXIT.rate_limited);
    assert.equal(captured.error.code, "rate_limited");
    assert.equal(captured.error.retryAfterSeconds, 2);
  });

  test("after-sha without wait is usage", () => {
    assert.throws(
      () => parsePrArgs(["acme/widgets#12", "--after-sha", "abc1234"]),
      (err: unknown) =>
        err instanceof CommandError && err.exitCode === REVIEW_EXIT.usage,
    );
  });

  test("after-sha requires a sufficiently specific prefix", () => {
    assert.throws(
      () => parsePrArgs(["acme/widgets#12", "--wait", "--after-sha", "abc123"]),
      /at least 7 characters/,
    );
  });

  test("after-sha requires hexadecimal characters", () => {
    assert.throws(
      () => parsePrArgs(["acme/widgets#12", "--wait", "--after-sha", "abcdefg"]),
      /only hexadecimal characters/,
    );
  });

  test("wait after-sha times out when only a different resting pass exists", async () => {
    withApiKey();
    mockPrFetch([{ status: 200, body: review("completed", "def456789abcdef") }]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(
        ["acme/widgets#12", "--json", "--wait", "--after-sha", "abc1234", "--timeout", "0.01"],
        { poll: clock },
      ),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.exitCode, REVIEW_EXIT.timeout);
    assert.equal(captured.error.code, "review_timeout");
  });

  test("MS-01: wait after-sha continues polling when newer_pass_pending is true", async () => {
    withApiKey();
    const mock = mockPrFetch([
      { status: 200, body: review("completed", "abc123def456", { newer_pass_pending: true }) },
      { status: 200, body: review("completed", "abc123def456", { newer_pass_pending: true }) },
      { status: 200, body: review("completed", "abc123def456", { pass: 2 }) },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(
        ["acme/widgets#12", "--json", "--wait", "--after-sha", "ABC123DEF"],
        { poll: clock },
      ),
    );
    assert.equal(captured.error, null);
    assert.equal(mock.calls().length, 3);
    const parsed = JSON.parse(captured.stdout[0]!);
    assert.equal(parsed.pass, 2);
    assert.equal(parsed.newer_pass_pending, undefined);
  });

  test("MS-01: wait after-sha times out when newer_pass_pending persists", async () => {
    withApiKey();
    mockPrFetch([
      { status: 200, body: review("completed", "abc123def456", { newer_pass_pending: true }) },
    ]);
    const clock = fakeClock();
    const captured = await captureOutput(() =>
      cmdPr(
        ["acme/widgets#12", "--json", "--wait", "--after-sha", "abc1234", "--timeout", "0.01"],
        { poll: clock },
      ),
    );
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.exitCode, REVIEW_EXIT.timeout);
    assert.equal(captured.error.code, "review_timeout");
  });
});

for (const flag of ["--pass", "--after-pass"]) {
  test(`${flag} parses both forms and rejects invalid selectors`, () => {
    const key = flag === "--pass" ? "pass" : "afterPass";
    const validArgs = ["acme/widgets#12", "--wait", "--after-sha", "abc123d"];
    assert.equal(parsePrArgs([...validArgs, flag, "2"])[key], 2);
    assert.equal(parsePrArgs([...validArgs, `${flag}=3`])[key], 3);
    for (const value of ["", "0", "-1", "1.5", "1e3", "two", "9007199254740992"]) {
      assert.throws(() => parsePrArgs([...validArgs, flag, value]), /positive integer/);
    }
    assert.throws(() => parsePrArgs([...validArgs, flag]), /positive integer/);
  });
}

test("pass selectors are exclusive", () => {
  assert.throws(() => parsePrArgs(["acme/widgets#12", "--pass=2", "--after-pass=1"]), /exclusive/);
});

for (const flag of ["--pass", "--after-pass"]) {
  test(`${flag} requires wait and after-sha`, () => {
    assert.throws(
      () => parsePrArgs(["acme/widgets#12", flag, "2"]),
      /require --wait --after-sha/,
    );
  });
}

for (const flag of ["--pass", "--after-pass"]) {
  test(`wait ${flag} ignores stale or missing pass and preserves the selector through retries`, async () => {
    withApiKey();
    const mock = mockPrFetch([
      { status: 200, body: review("completed") },
      { status: 200, body: review("completed", "abc123def456", { pass: 1 }) },
      { status: 404, body: { error: "not_found" } },
      { status: 200, body: review("in_progress", "abc123def456", { pass: 2 }) },
      { status: 200, body: review("completed", "abc123def456", { pass: 2, id: "pass-2" }) },
    ]);
    const value = flag === "--pass" ? "2" : "1";
    const captured = await captureOutput(() => cmdPr(
      ["acme/widgets#12", "--wait", "--after-sha", "abc123d", flag, value],
      { poll: fakeClock() },
    ));
    assert.equal(captured.error, null);
    assert.equal(mock.calls().length, 5);
    for (const url of mock.calls()) {
      const query = new URL(url).searchParams;
      assert.equal(query.get(flag === "--pass" ? "pass" : "after_pass"), value);
      assert.equal(query.get("after_sha"), "abc123d");
    }
    assert.equal(JSON.parse(captured.stdout[0]!).id, "pass-2");
  });
}

test("PR wait uses one held GET per slice and freezes SHA/pass selectors", async (t) => {
  const { pollPrVortexReview, PrReviewPollTimeoutError } = await import("./review-client.js");
  let time = 0;
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    urls.push(url);
    assert.equal(url.searchParams.get("wait"), "45");
    time += 45_000;
    return Response.json(review("in_progress", "abc1234", { pass: 3 }));
  });
  await assert.rejects(pollPrVortexReview({ apiKey: "test" }, "acme", "widgets", 12, {
    timeoutMs: 90_000, afterSha: "abc1234", afterPass: 2, now: () => time,
    sleep: async () => { assert.fail("normal long polling must not sleep"); },
  }), PrReviewPollTimeoutError);
  assert.equal(urls.length, 2);
  assert.ok(urls.every((url) => url.searchParams.get("after_sha") === "abc1234" && url.searchParams.get("after_pass") === "2"));
});

type StartRequest = { url: string; method: string; body: Record<string, unknown> };

function mockStartFetch(response: MockResponse): { requests: StartRequest[] } {
  originalFetch = globalThis.fetch;
  const requests: StartRequest[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), method: String(init?.method ?? "GET"), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "Content-Type": "application/json", ...response.headers },
    });
  };
  return { requests };
}

async function withChatId<T>(chatId: string | undefined, fn: () => Promise<T>): Promise<T> {
  const original = process.env.MERGESTORM_CHAT_ID;
  if (chatId === undefined) delete process.env.MERGESTORM_CHAT_ID;
  else process.env.MERGESTORM_CHAT_ID = chatId;
  try {
    return await fn();
  } finally {
    if (original === undefined) delete process.env.MERGESTORM_CHAT_ID;
    else process.env.MERGESTORM_CHAT_ID = original;
  }
}

describe("pr --start", { concurrency: false }, () => {
  test("parses --start and --head and refuses them with the read flags", () => {
    const parsed = parsePrArgs(["acme/widgets#12", "--start"]);
    assert.equal(parsed.start, true);
    assert.equal(parsed.head, undefined);
    assert.equal(parsePrArgs(["acme/widgets#12", "--start", "--head", "ABC1234"]).head, "abc1234");
    assert.equal(parsePrArgs(["acme/widgets#12", "--start", "--head=abc1234def"]).head, "abc1234def");
    for (const extra of [["--wait"], ["--timeout", "5"], ["--wait", "--after-sha", "abc1234"]]) {
      assert.throws(() => parsePrArgs(["acme/widgets#12", "--start", ...extra]), /--start starts a review and reads nothing/);
    }
    assert.throws(() => parsePrArgs(["acme/widgets#12", "--head", "abc1234"]), /--head requires --start/);
    assert.throws(() => parsePrArgs(["acme/widgets#12", "--start", "--head", "abc12"]), /--head must be at least 7 characters/);
    assert.throws(() => parsePrArgs(["acme/widgets#12", "--start", "--head", "xyz1234"]), /--head must contain only hexadecimal characters/);
  });

  test("sends the review_start_pr request with the chat id and prints the API's answer", async () => {
    withApiKey();
    const chatId = "0f4c2a8e-1b2d-4c3e-9f00-aa11bb22cc33";
    const mock = mockStartFetch({
      status: 202,
      body: { started: true, head_sha: "abc1234def", message: "Vortex review started on acme/widgets#12 at abc1234. Findings post on the pull request." },
    });
    const captured = await withChatId(chatId, () => captureOutput(() => cmdPr(["acme/widgets#12", "--start", "--head", "abc1234"])));
    assert.equal(captured.error, null);
    assert.deepEqual(mock.requests, [{
      url: "https://api.example.test/api/v1/agents/vortex/review",
      method: "POST",
      body: { owner: "acme", repo: "widgets", pr_number: 12, head_sha: "abc1234", chat_id: chatId },
    }]);
    assert.deepEqual(JSON.parse(captured.stdout[0]!), {
      status: 202,
      started: true,
      head_sha: "abc1234def",
      message: "Vortex review started on acme/widgets#12 at abc1234. Findings post on the pull request.",
    });
  });

  test("an already running review is a success and pretty output prints the message", async () => {
    withApiKey();
    const mock = mockStartFetch({ status: 200, body: { started: false, already_running: true, reason: "in_flight", message: "Vortex is already reviewing acme/widgets#12." } });
    const captured = await withChatId(undefined, () => captureOutput(() => cmdPr(["acme/widgets#12", "--start", "--pretty"])));
    assert.equal(captured.error, null);
    assert.deepEqual(mock.requests[0]!.body, { owner: "acme", repo: "widgets", pr_number: 12 });
    assert.deepEqual(captured.stdout, ["Vortex is already reviewing acme/widgets#12."]);
  });

  for (const [label, response, exitCode, code, message] of [
    ["a refusal", { status: 409, body: { error: "not_started", reason: "repo_disabled", message: "Vortex did not start a review of acme/widgets#12 (repo disabled)." } },
      REVIEW_EXIT.failed, "review_failed", "Vortex did not start a review of acme/widgets#12 (repo disabled)."],
    ["an unavailable Vortex", { status: 503, body: { error: "vortex_unavailable", message: "Vortex is unavailable right now. Nothing was started; try again shortly." } },
      REVIEW_EXIT.failed, "review_failed", "Vortex is unavailable right now. Nothing was started; try again shortly."],
    ["a 200 that started nothing", { status: 200, body: { started: false } },
      REVIEW_EXIT.failed, "review_failed", "Mergestorm answered 200 and did not say whether a review started."],
    ["an account out of credits", { status: 402, body: { error: "out_of_credits", message: "The account is out of credits." } },
      REVIEW_EXIT.quota, "review_quota", "The account is out of credits."],
    ["a server without the route", { status: 404, body: {} },
      REVIEW_EXIT.failed, "review_failed", "This Mergestorm server cannot start a PR review yet."],
  ] as const) {
    test(`${label} prints the API's answer and exits with its message`, async () => {
      withApiKey();
      mockStartFetch(response);
      const captured = await withChatId(undefined, () => captureOutput(() => cmdPr(["acme/widgets#12", "--start"])));
      assert.ok(captured.error instanceof CommandError);
      assert.equal(captured.error.exitCode, exitCode);
      assert.equal(captured.error.code, code);
      assert.equal(captured.error.message, message);
      assert.deepEqual(JSON.parse(captured.stdout[0]!), { status: response.status, ...response.body });
    });
  }

  test("a rate limit exits rate_limited with the retry time", async () => {
    withApiKey();
    mockStartFetch({ status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "30" } });
    const captured = await withChatId(undefined, () => captureOutput(() => cmdPr(["acme/widgets#12", "--start", "--pretty"])));
    assert.ok(captured.error instanceof CommandError);
    assert.equal(captured.error.exitCode, REVIEW_EXIT.rate_limited);
    assert.equal(captured.error.code, "rate_limited");
    assert.equal(captured.error.retryAfterSeconds, 30);
    assert.deepEqual(captured.stdout, []);
  });
});
