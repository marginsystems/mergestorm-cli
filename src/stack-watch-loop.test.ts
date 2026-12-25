import assert from "node:assert/strict";
import { test } from "node:test";
import {
  runStackWatch,
  STACK_WATCH_EXIT,
  STACK_WATCH_SLICE_MS,
  type RunStackWatchOptions,
} from "./stack-watch-loop.js";
import {
  pollStackWatch,
  StackWatchError,
  StackWatchTimeoutError,
  type PollStackWatchOptions,
  type StackWatchCursor,
  type StackWatchEnvelope,
} from "./stack-watch.js";
import { apiFetch, LandedQueueReadError } from "./api.js";
import { encodeCiFailureSeen } from "./stack-blockers.js";
import { stackWatchObligation } from "./stack-watch-obligation.js";
import type { StackDto, StackLayerDto } from "./stack-dto.js";

const stackId = "11111111-1111-4111-8111-111111111111";
const headA = "a".repeat(40);
const headB = "b".repeat(40);

function envelope(overrides: Partial<StackWatchEnvelope> = {}, terminal: "landed" | "closed" | "archived" | "not_found" | null = null): StackWatchEnvelope {
  const cursor: StackWatchCursor = overrides.cursor ?? { stackId, enrolledHeadSha: headA };
  const base: StackWatchEnvelope = {
    schema: "mergestorm.stack_watch/v1", status: "waiting", stackId, blocker: null, bounceKind: null,
    prNumber: 12, headSha: headA, cursor, issues: [], currentCandidate: null, assessment: "available",
    busy: [], actAfter: null, waitingOn: [], agents: null, repair: null, landGatePending: null,
    watch: stackWatchObligation({ stackId, terminal, cursor }),
  };
  return { ...base, ...overrides, cursor };
}

function attention(blocker: string, overrides: Partial<StackWatchEnvelope> = {}): StackWatchEnvelope {
  return envelope({ status: "attention", blocker, ...overrides });
}

type Step = StackWatchEnvelope | Error;

function harness(steps: Step[], opts: Partial<RunStackWatchOptions> = {}) {
  let clock = 0;
  const lines: string[] = [];
  const notes: string[] = [];
  const output: string[] = [];
  const calls: PollStackWatchOptions[] = [];
  const sleeps: number[] = [];
  const run = runStackWatch({}, stackId, {
    write: (line) => { lines.push(line); output.push(line); },
    writeNote: (line) => { notes.push(line); output.push(line); },
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    poll: async (_cfg, id, pollOpts = {}) => {
      assert.equal(id, stackId);
      calls.push(pollOpts);
      const step = steps.shift();
      if (!step) throw new Error("poll called more often than scripted");
      clock += 1_000;
      if (step instanceof Error) throw step;
      return step;
    },
    ...opts,
  });
  return { run, lines, notes, output, calls, sleeps };
}

test("stack watch stays silent across timeouts and exits 3 with one line on attention", async () => {
  const waiting = envelope({ status: "in_progress", busy: [{ prNumber: 12, headSha: headA, agent: "cyclone", blocker: "Conflict" }] });
  const repair = { kind: "restack_conflict" as const, prNumber: 12, headSha: headB, branch: "feat/a", liveParent: "mg-stack-9",
    files: ["a.ts"], steps: "Merge mg-stack-9" };
  const { run, lines, calls } = harness([
    new StackWatchTimeoutError(waiting),
    new StackWatchTimeoutError(envelope({ status: "waiting", actAfter: "agents_idle" })),
    attention("Conflict", { headSha: headB, repair }),
  ]);
  const result = await run;
  assert.equal(result.outcome, "attention");
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.equal(result.exitCode, 3);
  assert.deepEqual(lines, [`MS-WATCH ATTENTION pr=12 head=${headB} blocker="Conflict" repair=restack_conflict`]);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.equal(call.timeoutMs, STACK_WATCH_SLICE_MS);
  assert.ok(STACK_WATCH_SLICE_MS <= 300_000);
});

test("stack watch carries the cursor from each slice into the next call", async () => {
  const first: StackWatchCursor = { stackId, enrolledHeadSha: headA };
  const second: StackWatchCursor = { stackId, enrolledHeadSha: headA, afterFinishedAt: "2026-09-30T10:00:00.000Z", bounceId: "bounce-1" };
  const { run, calls } = harness([
    new StackWatchTimeoutError(envelope({ cursor: first })),
    new StackWatchTimeoutError(envelope({ cursor: second })),
    envelope({ cursor: second }, "landed"),
  ], { cursor: { stackId, enrolledHeadSha: headB } });
  await run;
  assert.deepEqual(calls.map((call) => call.cursor), [{ stackId, enrolledHeadSha: headB }, first, second]);
});

test("stack watch omits the cursor on the first call when none was given", async () => {
  const { run, calls } = harness([envelope({}, "landed")]);
  await run;
  assert.equal(calls[0]!.cursor, undefined);
});

test("stack watch prints MS-WATCH LANDED and exits 0 when the watch is done", async () => {
  const { run, lines } = harness([new StackWatchTimeoutError(envelope()), envelope({}, "landed")]);
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.equal(result.exitCode, 0);
  assert.match(lines[0]!, /This stack is landed/);
  assert.equal(lines[1], `MS-WATCH LANDED stack=${stackId} reason=landed`);
  assert.equal(lines.length, 2);
});

for (const terminal of ["not_found", "closed", "archived"] as const) {
  for (const throws of [false, true]) {
    test(`stack watch exits with attention for ${terminal} from ${throws ? "an error" : "a snapshot"}`, async () => {
      const done = envelope({ status: "failed", assessment: "unavailable" }, terminal);
      const step = throws ? new StackWatchError("Terminal stack", done) : done;
      const { run, lines, calls, sleeps } = harness([step], {
        until: "landed",
        ignore: [terminal],
        readLanded: async () => null,
      });
      const result = await run;
      assert.equal(result.outcome, "attention");
      assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
      assert.equal(result.envelope, done);
      assert.deepEqual(lines, [done.watch.message, `MS-WATCH ATTENTION stack=${stackId} reason=${terminal}`]);
      assert.equal(calls.length, 1);
      assert.deepEqual(sleeps, []);
    });
  }
}

test("stack watch retries one failed read, then keeps watching silently", async () => {
  const failed = envelope({ status: "failed", assessment: "unavailable" });
  const { run, lines, calls } = harness([
    new StackWatchError("Stack snapshot missing or invalid", failed),
    new StackWatchTimeoutError(envelope()),
    new StackWatchError("Stack snapshot missing or invalid", failed),
    envelope({}, "landed"),
  ]);
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.equal(calls.length, 4);
  assert.deepEqual(lines.filter((line) => line.includes("failed")), []);
});

test("stack watch exits 3 with MS-WATCH ATTENTION failed after a failed read and a failed retry", async () => {
  const failed = envelope({ status: "failed", assessment: "unavailable" });
  const { run, lines, calls, sleeps } = harness([
    new StackWatchError("Stack poll failed (HTTP 401)", failed),
    new StackWatchError("Stack poll failed (HTTP 403)", failed),
  ]);
  const result = await run;
  assert.equal(result.outcome, "failed");
  assert.equal(result.exitCode, 3);
  assert.equal(calls.length, 2);
  assert.equal(sleeps.length, 1);
  assert.deepEqual(lines, [`MS-WATCH ATTENTION failed stack=${stackId} error="Stack poll failed (HTTP 403)"`]);
});

test("stack watch rides out timeouts and 5xx reads, backing off, and keeps watching", async () => {
  const failed = envelope({ status: "failed", assessment: "unavailable" });
  const { run, lines, sleeps } = harness([
    new Error("Request timed out after 30s. Check network connectivity and API status."),
    new StackWatchError("Stack poll failed (HTTP 500)", failed),
    new Error("socket hang up"),
    new StackWatchError("Stack poll failed (HTTP 502)", failed),
    new Error("Request timed out after 30s. Check network connectivity and API status."),
    envelope({}, "landed"),
  ]);
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.deepEqual(lines.filter((line) => line.includes("failed")), []);
  assert.deepEqual(sleeps, [15_000, 30_000, 60_000, 60_000, 60_000]);
});

test("stack watch reads again after a request whose answer never ends, and goes on to its result", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({ text: () => new Promise(() => {}) }));
  let polls = 0;
  const { run, lines } = harness([], {
    poll: async () => {
      polls += 1;
      if (polls === 1) await apiFetch({ apiKey: "msk_live_test", ignoreEnv: true }, "/api/v1/stacks/enrich", { timeoutMs: 20 });
      return envelope({}, "landed");
    },
  });
  assert.equal((await run).outcome, "landed");
  assert.equal(polls, 2);
  assert.deepEqual(lines.filter((line) => line.includes("failed")), []);
});

test("stack watch reports a failed read once transient failures have lasted fifteen minutes", async () => {
  const steps: Step[] = Array.from({ length: 40 }, () => new Error("Request timed out after 30s. Check network connectivity and API status."));
  const { run, lines } = harness(steps);
  const result = await run;
  assert.equal(result.outcome, "failed");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^MS-WATCH ATTENTION failed /);
});

test("stack watch reports a failed read when whole slices end without any stack snapshot for fifteen minutes", async () => {
  const unread = envelope({ status: "failed", assessment: "unavailable", prNumber: null, headSha: null });
  const steps: Step[] = Array.from({ length: 1_000 }, () => new StackWatchTimeoutError(unread));
  const { run, lines, calls } = harness(steps);
  const result = await run;
  assert.equal(result.outcome, "failed");
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^MS-WATCH ATTENTION failed .*No stack read for 15 minutes/);
  assert.equal(calls.length, 900);
});

test("stack watch reports a failed read when the API rate-limits it for fifteen minutes", async () => {
  const limited = envelope({ status: "rate_limited", assessment: "unavailable" });
  const steps: Step[] = Array.from({ length: 40 }, () => new StackWatchError("Stack poll failed (HTTP 429)", limited, undefined, 60));
  const { run, lines } = harness(steps);
  const result = await run;
  assert.equal(result.outcome, "failed");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^MS-WATCH ATTENTION failed .*No stack read for 15 minutes: Stack poll failed \(HTTP 429\)/);
});

test("a rate limit after a stack read in the same slice does not count toward fifteen minutes without a read", async () => {
  const limited = envelope({ status: "rate_limited", assessment: "unavailable" });
  const steps: Step[] = [
    ...Array.from({ length: 40 }, () => new StackWatchError("Stack poll failed (HTTP 429)", limited, undefined, 60, true)),
    envelope({}, "landed"),
  ];
  const { run, lines } = harness(steps);
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.deepEqual(lines.filter((line) => line.includes("failed")), []);
});

test("a long Retry-After does not sleep past fifteen minutes without a read", async () => {
  const limited = envelope({ status: "rate_limited", assessment: "unavailable" });
  const steps: Step[] = Array.from({ length: 10 }, () => new StackWatchError("Stack poll failed (HTTP 429)", limited, undefined, 1_200));
  const { run, lines, sleeps } = harness(steps);
  const result = await run;
  assert.equal(result.outcome, "failed");
  assert.match(lines[0]!, /^MS-WATCH ATTENTION failed .*No stack read for 15 minutes/);
  assert.ok(sleeps.every((ms) => ms <= 15 * 60_000), JSON.stringify(sleeps));
  assert.ok(sleeps.reduce((a, b) => a + b, 0) < 16 * 60_000);
});

test("a slice that read the stack once keeps the watch silent however its later reads went", async () => {
  const readOnce = envelope({ status: "waiting", assessment: "unavailable" });
  const steps: Step[] = [...Array.from({ length: 20 }, () => new StackWatchTimeoutError(readOnce)), envelope({}, "landed")];
  const { run, lines } = harness(steps);
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.deepEqual(lines.filter((line) => line.includes("failed")), []);
});

test("stack watch confirms a landing when the stack is gone but its merge queue entry landed", async () => {
  const { run, lines } = harness([envelope({ prNumber: 4119 }, "not_found")], {
    readLanded: async () => ({ stackId, state: "landed", finishedAt: "2026-10-07T19:03:58Z", landedPrNumbers: [4119] }) as never,
  });
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.equal(result.exitCode, STACK_WATCH_EXIT.landed);
  assert.equal(result.envelope?.status, "landed");
  assert.equal(result.envelope?.assessment, "available");
  assert.match(lines[0]!, /merge queue landed #4119/);
  assert.equal(lines[1], `MS-WATCH LANDED stack=${stackId} reason=landed`);
});

test("stack watch confirms a landed entry only when it names a landed PR, and names a failed confirmation", async () => {
  for (const [readLanded, expectedOutcome, expectedReason] of [
    [async () => null, "attention", "not_found"],
    [async () => ({ stackId, state: "landed", finishedAt: "1969-12-31T23:00:00Z", landedPrNumbers: [12] }) as never, "landed", "landed"],
    [async () => ({ stackId, state: "landed", finishedAt: "2026-10-07T19:03:58Z", landedPrNumbers: [1] }) as never, "landed", "landed"],
    [async () => ({ stackId, state: "landed", finishedAt: "2026-10-07T19:03:58Z", landedPrNumbers: [], verifyHeadSha: headA }) as never, "attention", "not_found"],
    [async () => { throw new Error("queue read failed"); }, "attention", "landing_unconfirmed"],
  ] as const) {
    const { run, lines } = harness([envelope({}, "not_found")], { readLanded });
    const result = await run;
    assert.equal(result.outcome, expectedOutcome);
    assert.equal(
      lines.at(-1),
      `MS-WATCH ${expectedOutcome === "landed" ? "LANDED" : "ATTENTION"} stack=${stackId} reason=${expectedReason}`,
    );
  }
});

for (const [scenario, enrolledHeadSha, verifyHeadSha] of [
  ["its head never moved", headA, headA],
  ["its head moved after the watch started", headA, headB],
  ["the stack was gone before the watch started", null, headB],
] as const) {
  test(`stack watch confirms a landing within its first slice when ${scenario}`, async () => {
    const gone = envelope({ prNumber: null, headSha: null, cursor: { stackId, enrolledHeadSha } }, "not_found");
    const { run, lines } = harness([new StackWatchError("Stack not found or not owned by the current user", gone)], {
      readLanded: async () => ({ stackId, state: "landed", finishedAt: "2026-12-12T13:02:13Z", landedPrNumbers: [4], verifyHeadSha }) as never,
    });
    const result = await run;
    assert.equal(result.outcome, "landed");
    assert.equal(result.exitCode, STACK_WATCH_EXIT.landed);
    assert.equal(lines.at(-1), `MS-WATCH LANDED stack=${stackId} reason=landed`);
  });
}

test("stack watch confirms a landing by the land PR when it only saw a layer PR", async () => {
  const { run, lines } = harness([
    new StackWatchTimeoutError(envelope({ prNumber: 77 })),
    envelope({ prNumber: null }, "not_found"),
  ], {
    readLanded: async () => ({ stackId, state: "landed", finishedAt: "2026-10-07T19:03:58Z", landedPrNumbers: [80], verifyHeadSha: headB }) as never,
  });
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.equal(lines.at(-1), `MS-WATCH LANDED stack=${stackId} reason=landed`);
});

test("stack watch --json writes one fallback outcome document after two failed reads", async () => {
  const markers: string[] = [];
  const { run, lines } = harness([
    new Error("first read failed"),
    new Error("second read failed"),
  ], { json: true, writeMarker: (line) => markers.push(line) });
  assert.equal((await run).outcome, "failed");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines.join("\n")), { stackId, outcome: "failed" });
  assert.equal(markers.length, 1);
});

test("stack watch --json writes the last envelope after a failed retry", async () => {
  const failed = envelope({ status: "failed", assessment: "unavailable" });
  const markers: string[] = [];
  const { run, lines } = harness([
    new Error("first read failed"),
    new StackWatchError("second read failed", failed),
  ], { json: true, writeMarker: (line) => markers.push(line) });
  assert.equal((await run).outcome, "failed");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines.join("\n")), failed);
  assert.equal(markers.length, 1);
});

test("stack watch waits out a rate limit without counting it as a failure", async () => {
  const limited = envelope({ status: "rate_limited" });
  const failed = envelope({ status: "failed" });
  const { run, sleeps, lines } = harness([
    new StackWatchError("Stack poll failed (HTTP 500)", failed),
    new StackWatchError("Stack poll failed (HTTP 429)", limited, undefined, 12),
    envelope({}, "landed"),
  ]);
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.ok(sleeps.includes(12_000));
  assert.equal(lines.at(-1), `MS-WATCH LANDED stack=${stackId} reason=landed`);
});

test("stack watch --ignore stays silent on the handed-off blocker until it changes", async () => {
  const { run, lines, calls } = harness([
    attention("Seam findings"),
    attention("Seam findings"),
    new StackWatchTimeoutError(envelope()),
    attention("Seam findings"),
    attention("CI failed — lint"),
  ], { ignore: ["seam"] });
  const result = await run;
  assert.equal(result.outcome, "attention");
  assert.equal(calls.length, 5);
  assert.deepEqual(lines, [`MS-WATCH ATTENTION pr=12 head=${headA} blocker="CI failed — lint" repair=none`]);
});

test("stack watch --ignore keeps a timed blocker silent as its elapsed minutes grow", async () => {
  const pending = (minutes: number) =>
    attention(`CI pending for ${minutes}m — a check on this head has not finished, so Auto land will not queue it`);
  const { run, lines } = harness([pending(46), pending(48), pending(51), envelope({}, "landed")], { ignore: ["CI pending for"] });
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.deepEqual(lines, ["This stack is landed. The watch is done; stop calling stack_wait for it.", `MS-WATCH LANDED stack=${stackId} reason=landed`]);
});

test("stack watch --until landed reports a timed blocker once while its elapsed minutes grow", async () => {
  const pending = (minutes: number) => attention(`No green Vortex review for ${minutes}m — Auto land is waiting for an approving Vortex review at this head`);
  const { run, lines } = harness([pending(30), pending(31), envelope({}, "landed")], { until: "landed" });
  await run;
  assert.equal(lines.filter((line) => line.startsWith("MS-WATCH ATTENTION")).length, 1);
});

test("stack watch --ignore silences a distinct blocker for each repeated flag", async () => {
  const { run, lines } = harness([
    attention("Seam findings"),
    attention("Draft PR", { prNumber: 13 }),
    envelope({}, "landed"),
  ], { ignore: ["Seam", "Draft"] });
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.deepEqual(lines, ["This stack is landed. The watch is done; stop calling stack_wait for it.", `MS-WATCH LANDED stack=${stackId} reason=landed`]);
});

test("stack watch --ignore stops ignoring once the same blocker moves to a new head", async () => {
  const { run, lines } = harness([
    attention("Conflict"),
    attention("Conflict", { headSha: headB }),
  ], { ignore: ["Conflict"] });
  const result = await run;
  assert.equal(result.exitCode, 3);
  assert.deepEqual(lines, [`MS-WATCH ATTENTION pr=12 head=${headB} blocker="Conflict" repair=none`]);
});

test("stack watch pauses between polls while an ignored attention persists", async () => {
  const { run, sleeps } = harness([attention("Draft PR"), attention("Draft PR"), envelope({}, "landed")], { ignore: ["draft"] });
  await run;
  assert.equal(sleeps.length, 2);
  for (const ms of sleeps) assert.ok(ms >= 30_000);
});

test("stack watch --until landed prints each new attention once and exits 0 on landed", async () => {
  const { run, lines } = harness([
    attention("Conflict"),
    attention("Conflict"),
    attention("CI failed"),
    envelope({}, "landed"),
  ], { until: "landed" });
  const result = await run;
  assert.equal(result.exitCode, 0);
  assert.deepEqual(lines.filter((line) => line.startsWith("MS-WATCH")), [
    `MS-WATCH ATTENTION pr=12 head=${headA} blocker="Conflict" repair=none`,
    `MS-WATCH ATTENTION pr=12 head=${headA} blocker="CI failed" repair=none`,
    `MS-WATCH LANDED stack=${stackId} reason=landed`,
  ]);
});

test("stack watch --json writes only the envelope to stdout and the marker to the marker stream", async () => {
  const attn = attention("Conflict");
  const markers: string[] = [];
  const { run, lines } = harness([attn], { json: true, writeMarker: (line) => markers.push(line) });
  await run;
  assert.deepEqual(JSON.parse(lines.join("\n")), attn);
  assert.equal(markers.length, 1);
  assert.match(markers[0]!, /^MS-WATCH ATTENTION pr=12 /);
});

test("stack watch --json --until landed writes one JSON document for the landed envelope", async () => {
  const done = envelope({}, "landed");
  const markers: string[] = [];
  const { run, lines } = harness([attention("Conflict"), attention("CI failed"), done],
    { json: true, until: "landed", writeMarker: (line) => markers.push(line) });
  assert.equal((await run).exitCode, 0);
  assert.deepEqual(JSON.parse(lines.join("\n")), { ...done, status: "landed" });
  assert.deepEqual(markers, [
    `MS-WATCH ATTENTION pr=12 head=${headA} blocker="Conflict" repair=none`,
    `MS-WATCH ATTENTION pr=12 head=${headA} blocker="CI failed" repair=none`,
    `MS-WATCH LANDED stack=${stackId} reason=landed`,
  ]);
});

test("stack watch --json --max writes one outcome document on timeout", async () => {
  const markers: string[] = [];
  const { run, lines } = harness([new StackWatchTimeoutError(envelope()), new StackWatchTimeoutError(envelope())],
    { json: true, maxMs: 1_500, writeMarker: (line) => markers.push(line) });
  assert.equal((await run).exitCode, 5);
  assert.deepEqual(JSON.parse(lines.join("\n")), { stackId, outcome: "timeout" });
  assert.deepEqual(markers, [`MS-WATCH TIMEOUT stack=${stackId} after=0m`]);
});

test("stack watch --max stops with MS-WATCH TIMEOUT and exit 5", async () => {
  const { run, lines, calls } = harness([
    new StackWatchTimeoutError(envelope()),
    new StackWatchTimeoutError(envelope()),
  ], { maxMs: 1_500 });
  const result = await run;
  assert.equal(result.outcome, "timeout");
  assert.equal(result.exitCode, 5);
  assert.equal(calls[0]!.timeoutMs, 1_500);
  assert.deepEqual(lines, [`MS-WATCH TIMEOUT stack=${stackId} after=0m`]);
});

test("stack watch writes its closing sentence before the MS-WATCH line, so the marker is the last line of every exit", async () => {
  const failed = envelope({ status: "failed", assessment: "unavailable" });
  const cases: Array<{ steps: Step[]; opts?: Partial<RunStackWatchOptions>; sentence: RegExp | null; marker: RegExp }> = [
    { steps: [attention("Conflict")], sentence: /needs attention; it is not landed\.$/, marker: /^MS-WATCH ATTENTION pr=12 / },
    {
      steps: [new StackWatchError("Stack poll failed (HTTP 403)", failed), new StackWatchError("Stack poll failed (HTTP 403)", failed)],
      sentence: /^Stopped watching stack \S+: reads kept failing; it is not landed\.$/, marker: /^MS-WATCH ATTENTION failed /,
    },
    { steps: [envelope({}, "closed")], sentence: /needs attention; it is not landed\.$/, marker: /^MS-WATCH ATTENTION stack=\S+ reason=closed$/ },
    {
      steps: [envelope({}, "not_found")], opts: { readLanded: async () => null },
      sentence: /was not found; landing is unconfirmed/, marker: /^MS-WATCH ATTENTION stack=\S+ reason=not_found$/,
    },
    {
      steps: [envelope({}, "not_found")], opts: { readLanded: async () => { throw new Error("queue read failed"); } },
      sentence: /is gone, but landing is unconfirmed/, marker: /^MS-WATCH ATTENTION stack=\S+ reason=landing_unconfirmed$/,
    },
    { steps: [new StackWatchTimeoutError(envelope())], opts: { maxMs: 500 }, sentence: /after --max; it is not landed\.$/, marker: /^MS-WATCH TIMEOUT / },
    { steps: [envelope({}, "landed")], sentence: null, marker: /^MS-WATCH LANDED / },
  ];
  for (const { steps, opts, sentence, marker } of cases) {
    const { run, notes, output } = harness(steps, opts);
    const result = await run;
    assert.equal(result.closingPrinted, true, String(marker));
    assert.match(output.at(-1)!, marker);
    assert.equal(output.filter((line) => line.startsWith("MS-WATCH")).length, 1, String(marker));
    if (sentence) assert.match(notes.join("\n"), sentence);
    else assert.deepEqual(notes, []);
  }
});

test("stack watch --json and --until landed leave the closing sentence to the command", async () => {
  const markers: string[] = [];
  const json = harness([attention("Conflict")], { json: true, writeMarker: (line) => markers.push(line) });
  const result = await json.run;
  assert.equal(result.closingPrinted, false);
  assert.deepEqual(json.notes, []);
  const streaming = harness([attention("Conflict"), envelope({}, "landed")], { until: "landed" });
  await streaming.run;
  assert.deepEqual(streaming.notes, []);
  assert.match(streaming.output[0]!, /^MS-WATCH ATTENTION pr=12 /);
  assert.match(streaming.output.at(-1)!, /^MS-WATCH LANDED /);
});

test("stack watch --max clamps a failed-read retry to the remaining time", async () => {
  const failed = envelope({ status: "failed", assessment: "unavailable" });
  const { run, lines, sleeps } = harness([
    new StackWatchError("Stack poll failed (HTTP 500)", failed),
  ], { maxMs: 10_000 });
  const result = await run;
  assert.equal(result.outcome, "timeout");
  assert.equal(result.exitCode, 5);
  assert.deepEqual(sleeps, [9_000]);
  assert.deepEqual(lines, [`MS-WATCH TIMEOUT stack=${stackId} after=0m`]);
});

test("stack watch --json writes one outcome document when aborted", async () => {
  const controller = new AbortController();
  const lines: string[] = [];
  const result = await runStackWatch({}, stackId, {
    signal: controller.signal,
    json: true,
    write: (line) => lines.push(line),
    poll: async () => {
      controller.abort();
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    },
  });
  assert.equal(result.outcome, "aborted");
  assert.deepEqual(JSON.parse(lines.join("\n")), { stackId, outcome: "aborted" });
  assert.equal(lines.length, 1);
});

for (const error of [new LandedQueueReadError(429, 75), new LandedQueueReadError(503), new TypeError("fetch failed")]) {
  test(`landing confirmation recovers from ${error.message}`, async () => {
    let reads = 0;
    const { run, sleeps, calls, lines } = harness([envelope({}, "not_found")], {
      readLanded: async () => {
        if (++reads === 1) throw error;
        return { stackId, state: "landed", landedPrNumbers: [12] } as never;
      },
    });
    assert.equal((await run).outcome, "landed");
    assert.equal(reads, 2);
    assert.deepEqual(sleeps, [error instanceof LandedQueueReadError && error.status === 429 ? 75_000 : 15_000]);
    assert.equal(calls.length, 1);
    assert.equal(lines.filter((line) => line.startsWith("MS-WATCH")).length, 1);
  });
}

for (const error of [new LandedQueueReadError(403), new LandedQueueReadError(404), new Error("API key invalid or revoked")]) {
  test(`landing confirmation stops on permanent ${error.message}`, async () => {
    let reads = 0;
    const { run, sleeps } = harness([envelope({}, "not_found")], {
      readLanded: async () => { reads++; throw error; },
    });
    const result = await run;
    assert.equal(result.envelope?.watch.reason, "landing_unconfirmed");
    assert.ok(result.envelope?.watch.message.includes(error.message));
    assert.ok(result.envelope?.watch.message.includes("actual land PR merged into its land target"));
    assert.equal(reads, 1);
    assert.deepEqual(sleeps, []);
  });
}

test("landing confirmation exhausts its transient budget with one terminal marker", async () => {
  let reads = 0;
  const { run, sleeps, lines } = harness([envelope({}, "not_found")], {
    readLanded: async () => { reads++; throw new LandedQueueReadError(503); },
  });
  const result = await run;
  assert.equal(result.envelope?.watch.reason, "landing_unconfirmed");
  assert.ok(result.envelope?.watch.message.includes("retry budget exhausted"));
  assert.ok(result.envelope?.watch.message.includes("HTTP 503"));
  assert.ok(reads > 2);
  assert.equal(sleeps.reduce((sum, ms) => sum + ms, 0), 900_000);
  assert.equal(lines.filter((line) => line.startsWith("MS-WATCH")).length, 1);
});

test("landing confirmation preserves disappearance when the overall deadline cuts off retries", async () => {
  let reads = 0;
  const { run, sleeps } = harness([envelope({}, "not_found")], {
    maxMs: 10_000,
    readLanded: async (_cfg, _id, opts) => {
      reads++;
      assert.equal(opts?.timeoutMs, 9_000);
      throw new LandedQueueReadError(429, 600);
    },
  });
  const result = await run;
  assert.equal(result.outcome, "attention");
  assert.equal(result.envelope?.watch.reason, "landing_unconfirmed");
  assert.ok(result.envelope?.watch.message.includes("watch deadline"));
  assert.ok(result.envelope?.watch.message.includes("HTTP 429"));
  assert.equal(reads, 1);
  assert.deepEqual(sleeps, [9_000]);
});

test("landing confirmation preserves cancellation during the read", async () => {
  const controller = new AbortController();
  const { run, sleeps } = harness([envelope({}, "not_found")], {
    signal: controller.signal,
    readLanded: async (_cfg, _id, opts) => {
      assert.equal(opts?.signal, controller.signal);
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    },
  });
  assert.equal((await run).outcome, "aborted");
  assert.deepEqual(sleeps, []);
});

for (const terminalAsError of [false, true]) {
  test(`landing confirmation gets a fresh bounded window after a long poll outage (${terminalAsError ? "terminal error" : "terminal response"})`, async () => {
    const pollFailures = Array.from({ length: 15 }, () => new Error("fetch failed"));
    const gone = envelope({}, "not_found");
    let reads = 0;
    const { run, sleeps, calls } = harness([...pollFailures, terminalAsError ? new StackWatchError("Stack disappeared", gone) : gone], {
      readLanded: async (_cfg, _id, opts) => {
        reads++;
        assert.equal(opts?.timeoutMs, reads === 1 ? 30_000 : 1_000);
        if (reads === 1) throw new LandedQueueReadError(503, 899);
        return { stackId, state: "landed", landedPrNumbers: [12] } as never;
      },
    });
    assert.equal((await run).outcome, "landed");
    assert.equal(reads, 2);
    assert.equal(calls.length, 16);
    assert.equal(sleeps.at(-1), 899_000);
  });
}

for (const entry of [null, { stackId, state: "landed", landedPrNumbers: [], verifyHeadSha: headA }]) {
  test(`recovered landing confirmation rejects ${entry ? "an entry with no landed PR" : "a missing entry"}`, async () => {
    let reads = 0;
    const { run, lines } = harness([envelope({}, "not_found")], {
      readLanded: async () => {
        if (++reads === 1) throw new LandedQueueReadError(503);
        return entry as never;
      },
    });
    const result = await run;
    assert.equal(result.outcome, "attention");
    assert.equal(result.envelope?.watch.reason, "not_found");
    assert.equal(reads, 2);
    assert.ok(lines.every((line) => !line.includes("MS-WATCH LANDED")));
  });
}

test("landing confirmation aborts during its Retry-After wait", async () => {
  const controller = new AbortController();
  let reads = 0;
  const { run } = harness([envelope({}, "not_found")], {
    signal: controller.signal,
    readLanded: async () => { reads++; throw new LandedQueueReadError(429, 60); },
    sleep: async (_ms, signal) => {
      assert.equal(signal, controller.signal);
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    },
  });
  assert.equal((await run).outcome, "aborted");
  assert.equal(reads, 1);
});

test("landing confirmation retries preserve the JSON terminal contract", async () => {
  let reads = 0;
  const markers: string[] = [];
  const { run, lines } = harness([envelope({}, "not_found")], {
    json: true,
    writeMarker: (line) => markers.push(line),
    readLanded: async () => {
      if (++reads === 1) throw new LandedQueueReadError(429, 1);
      return { stackId, state: "landed", landedPrNumbers: [12] } as never;
    },
  });
  assert.equal((await run).outcome, "landed");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).watch.reason, "landed");
  assert.deepEqual(markers, [`MS-WATCH LANDED stack=${stackId} reason=landed`]);
});

test("landing confirmation cancellation writes one aborted JSON document", async () => {
  const controller = new AbortController();
  const markers: string[] = [];
  const { run, lines } = harness([envelope({}, "not_found")], {
    json: true,
    signal: controller.signal,
    writeMarker: (line) => markers.push(line),
    readLanded: async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    },
  });
  assert.equal((await run).outcome, "aborted");
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ stackId, outcome: "aborted" }]);
  assert.deepEqual(markers, []);
});

for (const terminal of ["landed", "closed", "archived"] as const) {
  test(`stack watch preserves known ${terminal} verdict at the deadline`, async () => {
    const { run } = harness([envelope({}, terminal)], { maxMs: 1_000 });
    const result = await run;
    assert.equal(result.outcome, terminal === "landed" ? "landed" : "attention");
    assert.equal(result.envelope?.watch.reason, terminal);
  });
}

test("landing confirmation preserves matching evidence received at the deadline", async () => {
  let clock = 0;
  const { run } = harness([envelope({}, "not_found")], {
    maxMs: 1_000,
    now: () => clock,
    readLanded: async (_cfg, _id, opts) => {
      assert.equal(opts?.timeoutMs, 1_000);
      clock = 1_000;
      return { stackId, state: "landed", landedPrNumbers: [12] } as never;
    },
  });
  const result = await run;
  assert.equal(result.outcome, "landed");
  assert.equal(result.envelope?.watch.reason, "landed");
});

test("known stack disappearance at the deadline performs no reads and reports unconfirmed landing", async () => {
  let reads = 0;
  const { run, lines } = harness([envelope({}, "not_found")], {
    maxMs: 1_000,
    readLanded: async () => { reads++; return null; },
  });
  const result = await run;
  assert.equal(result.outcome, "attention");
  assert.equal(result.envelope?.watch.reason, "landing_unconfirmed");
  assert.equal(result.envelope?.cursor?.enrolledHeadSha, headA);
  assert.ok(result.envelope?.watch.message.includes("watch deadline"));
  assert.ok(result.envelope?.watch.message.includes("do not report it landed"));
  assert.equal(reads, 0);
  assert.ok(lines.includes(`MS-WATCH ATTENTION stack=${stackId} reason=landing_unconfirmed`));
});

test("stack watch attention for a bounce prints the restart command that carries the bounce cursor", async () => {
  const cursor: StackWatchCursor = { stackId, enrolledHeadSha: headA, bounceId: "bounce-1", afterFinishedAt: "2026-10-18T10:00:00.000Z" };
  const { run, lines } = harness([attention("Auto land off after merge_failed bounce", { cursor })]);
  const result = await run;
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.deepEqual(lines, [`MS-WATCH ATTENTION pr=12 head=${headA} blocker="Auto land off after merge_failed bounce" repair=none ` +
    `restart="mg stack watch ${stackId} --bounce-id bounce-1 --after-finished-at 2026-10-18T10:00:00.000Z"`]);
});

test("#8884: stack watch attention for a stuck merge queue prints the restart command that carries --queue-stalled-seen", async () => {
  const cursor: StackWatchCursor = { stackId, enrolledHeadSha: headA, queueStalledSeenAt: "2026-12-10T14:18:23.000Z" };
  const blocker = "Merge queue stuck: Merge queue running for 50m: no reason recorded";
  const { run, lines } = harness([attention(blocker, { cursor })]);
  const result = await run;
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.deepEqual(lines, [`MS-WATCH ATTENTION pr=12 head=${headA} blocker="${blocker}" repair=none ` +
    `restart="mg stack watch ${stackId} --queue-stalled-seen 2026-12-10T14:18:23.000Z"`]);
});

function stack8Snapshot(): StackDto {
  const H1 = "332a61e".padEnd(40, "1");
  const H2 = "827099e".padEnd(40, "2");
  const H3 = "9c3b8f0".padEnd(40, "3");
  const review = (head: string) => ({ status: "done" as const, skip_reason: null, pass: 1, head_sha: head, phase: null,
    started_at: null, stoppable: false, source: "pr_reviews" as const });
  const layer = (prNumber: number, position: number, branch: string, parentBranch: string, headSha: string,
    extra: Partial<StackLayerDto> = {}): StackLayerDto => ({
    branch, parentBranch, prNumber, position, state: "clean",
    openedAt: null, mergedAt: null, closedAt: null, additions: null, deletions: null,
    openAdditions: null, openDeletions: null, title: null, htmlUrl: null,
    ciStatus: "success", reviewStatus: "approved", checks: null, vortexStatus: "all_clear",
    cycloneStatus: null, conflictDetail: null, lastRestackedSha: null,
    mergeable: true, mergeableState: "clean", headSha, mergeableHeadSha: headSha, vortexReview: review(headSha),
    ...extra,
  });
  const findings = (headSha: string, reviewStatus: StackLayerDto["reviewStatus"]): Partial<StackLayerDto> => ({
    vortexStatus: "findings", reviewStatus, agentRuns: [{ agent: "vortex", status: "findings", sha: headSha, findingCount: 2 }],
  });
  return {
    id: stackId, owner: "marginsystems", repo: "mergestorm-agent-mac", trunkBranch: "mg-stack-8", landTarget: "main",
    archivedAt: null, autoEnqueueWhenReady: true, autoPatchOverride: false, cyclonePatchOff: "stack_auto_patch_off",
    autoLandWait: { reason: "vortex_not_green", prNumber: 1088, headSha: H2, since: "2026-10-18T09:15:38Z", attempts: null, detail: null },
    layers: [
      layer(1087, 0, "mac/one", "mg-stack-8", H1),
      layer(1088, 1, "mac/two", "mac/one", H2, findings(H2, "changes_requested")),
      layer(1089, 2, "mac/three", "mg-park-8-g1", H3, findings(H3, "reviewed")),
    ],
  } as StackDto;
}

function stack8Poll(snapshots: StackDto[]): typeof pollStackWatch {
  return (cfg, id, pollOpts = {}) => {
    const snapshot = snapshots.length > 1 ? snapshots.shift()! : snapshots[0]!;
    return pollStackWatch(cfg, id, {
      ...pollOpts, timeoutMs: 0, now: () => Date.parse("2026-10-18T10:44:00Z"),
      fetch: async (_cfg, route) => ({
        status: 200,
        body: route.includes("/stacks/queue") ? { entries: [] } : { stacks: [snapshot] },
      }),
    });
  };
}

test("stack 8: the watcher exits with one ATTENTION line for layer 2's findings behind a clean candidate", async () => {
  const lines: string[] = [];
  const result = await runStackWatch({}, stackId, {
    write: (line) => lines.push(line), now: () => 0, sleep: async () => {}, poll: stack8Poll([stack8Snapshot()]),
  });
  assert.equal(result.outcome, "attention");
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.deepEqual(lines, [
    `MS-WATCH ATTENTION pr=1088 head=${"827099e".padEnd(40, "2")} blocker="Vortex findings need a person" repair=vortex_findings`,
  ]);
  assert.match(result.envelope?.watch.message ?? "", /First fix #1088 \(Vortex findings need a person\)/);
});

test("stack watch prints one ATTENTION line, the lowest blocked layer, when several layers are blocked", async () => {
  const snapshot = stack8Snapshot();
  snapshot.layers[2] = { ...snapshot.layers[2]!, vortexStatus: "all_clear", reviewStatus: "approved", agentRuns: [],
    ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "swift test" } };
  const lines: string[] = [];
  const result = await runStackWatch({}, stackId, {
    write: (line) => lines.push(line), now: () => 0, sleep: async () => {}, poll: stack8Poll([snapshot]),
  });
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.deepEqual(lines, [
    `MS-WATCH ATTENTION pr=1088 head=${"827099e".padEnd(40, "2")} blocker="Vortex findings need a person" repair=vortex_findings`,
  ]);
});

test("stack watch exits at once on the next layer after the first blocker clears", async () => {
  const first = stack8Snapshot();
  first.layers[2] = { ...first.layers[2]!, vortexStatus: "all_clear", reviewStatus: "approved", agentRuns: [],
    ciStatus: "failure", checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "swift test" } };
  const fixed = structuredClone(first);
  fixed.layers[1] = { ...fixed.layers[1]!, vortexStatus: "all_clear", reviewStatus: "approved", agentRuns: [] };
  fixed.autoLandWait = null;
  const lines: string[] = [];
  const result = await runStackWatch({}, stackId, {
    write: (line) => lines.push(line), now: () => 0, sleep: async () => {}, poll: stack8Poll([fixed]),
  });
  assert.equal(result.exitCode, STACK_WATCH_EXIT.attention);
  assert.deepEqual(lines, [
    `MS-WATCH ATTENTION pr=1089 head=${"9c3b8f0".padEnd(40, "3")} blocker="CI failed — swift test" repair=ci_failure restart="mg stack watch ${stackId} --ci-failure-seen ${encodeCiFailureSeen({
      headSha: "9c3b8f0".padEnd(40, "3"), seenAt: "2026-10-18T10:44:00.000Z", check: "swift test", failures: 1 })}"`,
  ]);
});
