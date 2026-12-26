import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { CommandError } from "../errors.js";
import { visibleWidth } from "../ui/width.js";
import { cmdQueuePause, cmdQueueResume, parseQueuePauseArgs, queuePauseLines } from "./queue-pause.js";

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalEnv = { key: process.env.MERGESTORM_API_KEY, url: process.env.MERGESTORM_API_URL };
const widgets = { owner: "acme", repo: "widgets" };
const pause = { pausedAt: "2026-12-26T02:00:00Z", resumesAt: "2026-12-26T04:00:00Z", reason: "release day", pausedBy: "ada" };

let said: string[] = [];
let asked: unknown[] = [];

beforeEach(() => {
  said = [];
  asked = [];
  process.env.MERGESTORM_API_KEY = "msk_live_queue_test";
  process.env.MERGESTORM_API_URL = "https://api.example.test";
  console.log = (...args: unknown[]) => said.push(args.map(String).join(" "));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  if (originalEnv.key === undefined) delete process.env.MERGESTORM_API_KEY;
  else process.env.MERGESTORM_API_KEY = originalEnv.key;
  if (originalEnv.url === undefined) delete process.env.MERGESTORM_API_URL;
  else process.env.MERGESTORM_API_URL = originalEnv.url;
});

function answer(body: unknown): void {
  globalThis.fetch = async (_input, init) => {
    asked.push(JSON.parse(String(init?.body)));
    return Response.json(body);
  };
}

function spoken(): string {
  return said.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}

test("--for takes minutes, hours or days, and both forms of an option work", () => {
  const minutes = { "1m": 1, "90m": 90, "2h": 120, "1d": 1440, "30d": 43_200, "720h": 43_200 };
  for (const [given, expected] of Object.entries(minutes)) {
    assert.deepEqual(parseQueuePauseArgs("pause", ["acme/widgets", "--for", given]), { ...widgets, json: false, minutes: expected });
    assert.deepEqual(parseQueuePauseArgs("pause", [`--for=${given}`, "acme/widgets"]), { ...widgets, json: false, minutes: expected });
  }
  assert.deepEqual(parseQueuePauseArgs("pause", ["acme/widgets"]), { ...widgets, json: false });
  assert.deepEqual(parseQueuePauseArgs("pause", ["acme/widgets", "--json", "--reason= a=b\n c "]), { ...widgets, json: true, reason: "a=b c" });
});

test("a wrong pause or resume is a usage error that says what is allowed, and sends nothing", async () => {
  answer({ pause });
  const needsTime = /--for takes a whole number with m, h or d.*from 1 minute to 30 days/;
  const needsRepository = /name one repository as <owner\/repo>/;
  const wrongPauses: Array<[string[], RegExp]> = [
    ...["0m", "31d", "721h", "43201m", "90", "1.5h", "-1h", "2w", "soon"].map((given): [string[], RegExp] => [["acme/widgets", "--for", given], needsTime]),
    [["acme/widgets", "--for"], /--for needs a value/],
    [["acme/widgets", "--for="], /--for needs a value/],
    [["acme/widgets", "--for", "--json"], /--for needs a value/],
    [["acme/widgets", "--reason", " "], /--reason needs a value/],
    [["acme/widgets", "--reason", "x".repeat(201)], /--reason takes a text of 1 to 200 characters/],
    [["acme/widgets", "--until", "2h"], /unknown queue pause option: --until/],
    [["acme/widgets", "--json=1"], /unknown queue pause option: --json/],
    [["acme/widgets", "--reason", "release", "day"], /takes one repository; put a text with spaces in quotes/],
    [[], needsRepository],
    [["widgets"], needsRepository],
    [["acme/widgets#12"], needsRepository],
    [["acme/widgets/tree"], needsRepository],
  ];
  const wrongResumes: Array<[string[], RegExp]> = [
    [[], needsRepository],
    [["acme/widgets", "--for", "2h"], /unknown queue resume option: --for/],
  ];
  const refused = (command: string, words: RegExp) => (err: unknown) =>
    err instanceof CommandError && err.exitCode === 2 && err.code === "usage" &&
    words.test(err.message) && err.message.includes(`usage: mergestorm queue ${command} <owner/repo>`);
  for (const [args, words] of wrongPauses) await assert.rejects(() => cmdQueuePause(args), refused("pause", words), args.join(" "));
  for (const [args, words] of wrongResumes) await assert.rejects(() => cmdQueueResume(args), refused("resume", words), args.join(" "));
  assert.deepEqual(asked, []);
});

test("a reason of 200 characters counts each character once", () => {
  const reason = "🚀".repeat(200);
  assert.deepEqual(parseQueuePauseArgs("pause", ["acme/widgets", "--reason", reason]), { ...widgets, json: false, reason });
});

test("a pause says until when, what stops and how to resume", async () => {
  answer({ pause });
  await cmdQueuePause(["acme/widgets", "--reason", "release day", "--for", "2h"]);
  assert.deepEqual(asked, [{ ...widgets, reason: "release day", minutes: 120 }]);
  assert.match(spoken().replace(/\s+/g, " "), /acme\/widgets: Merge queue paused by ada since 2026-12-26 02:00 UTC, until 2026-12-26 04:00 UTC: release day/);
  assert.match(spoken(), /no test and no landing starts\. Pull requests can still join/);
  assert.match(spoken(), /Resume it: mergestorm queue resume acme\/widgets$/m);
});

test("a resume says that the queue goes on, or that it was not paused", async () => {
  answer({ resumed: true });
  await cmdQueueResume(["acme/widgets"]);
  assert.match(spoken(), /Resumed the merge queue of acme\/widgets\. It goes on where it was/);
  said = [];
  answer({ resumed: false });
  await cmdQueueResume(["acme/widgets"]);
  assert.match(spoken(), /The merge queue of acme\/widgets was not paused/);
});

test("--json prints the server's answer", async () => {
  answer({ pause });
  await cmdQueuePause(["acme/widgets", "--json"]);
  assert.deepEqual(JSON.parse(spoken()), { pause });
  said = [];
  answer({ resumed: false });
  await cmdQueueResume(["acme/widgets", "--json"]);
  assert.deepEqual(JSON.parse(spoken()), { resumed: false });
});

test("--help prints the usage and sends nothing", async () => {
  answer({ pause });
  await cmdQueuePause(["--help"]);
  await cmdQueueResume(["-h"]);
  assert.match(spoken(), /queue pause <owner\/repo>.*\n.*queue resume <owner\/repo>/);
  assert.deepEqual(asked, []);
});

test("the lines of a paused repository fit the list and carry no control characters", () => {
  const lines = queuePauseLines([{ ...widgets, ...pause, reason: `${"release ".repeat(24)}\u0007day` }]);
  assert.ok(lines.every((line) => visibleWidth(line) <= 80), lines.join("\n"));
  assert.doesNotMatch(lines.join("\n"), /\u0007/);
  assert.deepEqual(queuePauseLines([]), []);
});
