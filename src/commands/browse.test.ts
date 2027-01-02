import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { SWARM_NOT_ALLOWED_NOTE, buildConfigRows, buildStatusTabLines, configTogglePatch, formatJobDetailLines, openTabsBrowser } from "./browse.js";
import type { SettingsResponse } from "../api.js";

const STRIP_ANSI = /\u001b\[[0-9;]*m/g;
const stripAnsi = (s: string): string => s.replace(STRIP_ANSI, "");

let originalFetch: typeof globalThis.fetch | undefined;
let originalApiKey: string | undefined;
let originalApiUrl: string | undefined;

afterEach(() => {
  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = undefined;
  }
  if (originalApiKey === undefined) delete process.env.MERGESTORM_API_KEY;
  else process.env.MERGESTORM_API_KEY = originalApiKey;
  originalApiKey = undefined;
  if (originalApiUrl === undefined) delete process.env.MERGESTORM_API_URL;
  else process.env.MERGESTORM_API_URL = originalApiUrl;
  originalApiUrl = undefined;
});

test("buildStatusTabLines puts credits in the body, not a reachability bullet", () => {
  const lines = buildStatusTabLines({
    account: "mark",
    keyPrefix: "msk_live_abcd",
    keyName: "laptop",
    plan: "maelstrom",
    apiBase: "https://api.example.test",
    reachable: true,
    keyInvalid: false,
    used: 25,
    limit: 100,
    remaining: 75,
    resetsAt: "2026-09-05T10:53:00.000Z",
    now: new Date("2026-08-25T03:00:00.000Z"),
  });
  const text = stripAnsi(lines.join("\n"));
  assert.match(text, /25 \/ 100 used · 75 left/);
  assert.match(text, /11 days left/);
  assert.doesNotMatch(text, /API reachable/);
  assert.doesNotMatch(text, /●/);
});

test("buildStatusTabLines renders an invalid-key status line", () => {
  const lines = buildStatusTabLines({
    keyPrefix: "msk_live_dead",
    keyName: null,
    plan: null,
    apiBase: "https://api.example.test",
    reachable: false,
    keyInvalid: true,
  });
  const text = stripAnsi(lines.join("\n"));
  assert.match(text, /invalid or revoked/);
  assert.doesNotMatch(text, /unreachable/);
  assert.doesNotMatch(text, /●/);
});

test("openTabsBrowser surfaces a revoked key instead of claiming the API is unreachable", async () => {
  originalApiKey = process.env.MERGESTORM_API_KEY;
  process.env.MERGESTORM_API_KEY = "msk_live_dead_key";
  originalApiUrl = process.env.MERGESTORM_API_URL;
  process.env.MERGESTORM_API_URL = "https://api.example.test";
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/v1/me")) {
      return new Response(JSON.stringify({ error: "auth_invalid" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  };

  const out: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  try {
    await openTabsBrowser("status");
  } finally {
    console.log = originalLog;
  }
  const text = stripAnsi(out.join("\n"));
  assert.match(text, /invalid or revoked/);
  assert.doesNotMatch(text, /API unreachable/);
});

test("formatJobDetailLines shows how many files a partial review read", () => {
  const coverage = { total: 42, read: 40, partial: 0, unread: 2, partial_paths: [], unread_paths: ["a.ts", "b.ts"] };
  const lines = formatJobDetailLines({ job_id: "a", status: "completed", truncated: true, findings: { coverage } }).map(stripAnsi);
  assert.ok(lines.includes("  Files    40 of 42 read in full, 2 not read"));
  const whole = formatJobDetailLines({ job_id: "a", status: "completed", truncated: false }).map(stripAnsi);
  assert.equal(whole.some((line) => line.startsWith("  Files")), false);
});

test("formatJobDetailLines shows the swarm and skips it when the job had none", () => {
  const swarm = formatJobDetailLines({
    job_id: "job_swarm",
    status: "completed",
    swarm_mode: "normal",
    swarm_models: ["model-a", "model-b"],
  }).map(stripAnsi);
  assert.ok(swarm.includes("  Swarm    on"));
  assert.equal(swarm.some((line) => /model-a|model-b/.test(line)), false);
  const plain = formatJobDetailLines({ job_id: "job_plain", status: "completed", router_mode: null }).map(stripAnsi);
  assert.equal(plain.some((line) => /Swarm|Router|Asked/.test(line)), false);
});

test("formatJobDetailLines puts lower-confidence findings last under their own line and says which ones an owner held back", () => {
  const body = "first\nsecond";
  const lines = formatJobDetailLines({
    job_id: "a",
    status: "completed",
    findings: {
      inline: [
        { path: "a.ts", line: 1, severity: "info", title: "Listed", body, listed: true },
        { path: "a.ts", line: 2, severity: "warning", title: "Real", body, specialist: "security", ownerDecision: {} },
      ],
      off_diff: [
        { path: "b.ts", severity: "info", body: "far", listed: true, ownerDecision: {} },
        { path: "c.ts", severity: "warning", body: "near" },
      ],
    },
  }).map(stripAnsi);
  assert.deepEqual(lines.slice(lines.indexOf("")), [
    "", "  [warning][security] a.ts:2 · Real (held back: owner decision)", "  first", "  second",
    "", "  [warning] off-diff c.ts", "  near",
    "", "  More findings (lower confidence):",
    "", "  [info] a.ts:1 · Listed", "  first", "  second",
    "", "  [info] off-diff b.ts (held back: owner decision)", "  far",
  ]);
  const clean = formatJobDetailLines({ job_id: "b", status: "completed", findings: { inline: [], off_diff: [] } }).map(stripAnsi);
  assert.deepEqual(clean.slice(-2), ["", "  No findings."]);
});

const CONFIG_SETTINGS = { vortex_swarm_mode: "off", vortex_governance_specialist_enabled: false, cyclone_connected: false, github_connected: true } as unknown as SettingsResponse;

test("buildConfigRows shows Swarm mode as an on/off row after the Governance specialist, once", () => {
  const rows = buildConfigRows(CONFIG_SETTINGS);
  const keys = rows.map((row) => row.key);
  assert.equal(keys.filter((key) => key === "vortex_swarm_mode").length, 1);
  assert.equal(keys.indexOf("vortex_swarm_mode"), keys.indexOf("vortex_governance_specialist_enabled") + 1);
  assert.deepEqual(rows.find((row) => row.key === "vortex_swarm_mode"), { key: "vortex_swarm_mode", label: "Swarm mode", value: false, writable: true });
  const on = buildConfigRows({ ...CONFIG_SETTINGS, vortex_swarm_mode: "on", vortex_swarm_allowed: true });
  assert.deepEqual(on.find((row) => row.key === "vortex_swarm_mode"), { key: "vortex_swarm_mode", label: "Swarm mode", value: true, writable: true });
  assert.equal(keys.includes("auto_land_settle_seconds"), false);
});

test("buildConfigRows shows Swarm Max as its own switch right after Swarm mode", () => {
  const row = (settings: Record<string, unknown>) =>
    buildConfigRows({ ...CONFIG_SETTINGS, ...settings } as SettingsResponse).find((entry) => entry.key === "vortex_swarm_max_enabled");
  const keys = buildConfigRows(CONFIG_SETTINGS).map((entry) => entry.key);
  assert.equal(keys.indexOf("vortex_swarm_max_enabled"), keys.indexOf("vortex_swarm_mode") + 1);
  assert.deepEqual(row({}), { key: "vortex_swarm_max_enabled", label: "Swarm Max", value: false, writable: true });
  assert.deepEqual(row({ vortex_swarm_mode: "on", vortex_swarm_max_enabled: true, vortex_swarm_allowed: true }), { key: "vortex_swarm_max_enabled", label: "Swarm Max", value: true, writable: true });
  assert.equal(row({ vortex_swarm_allowed: false })?.note, SWARM_NOT_ALLOWED_NOTE);
});

test("buildConfigRows says so on the Swarm rows when the plan does not allow Swarm", () => {
  const refused = buildConfigRows({ ...CONFIG_SETTINGS, vortex_swarm_allowed: false });
  assert.deepEqual(refused.find((row) => row.key === "vortex_swarm_mode"), { key: "vortex_swarm_mode", label: "Swarm mode", value: false, writable: true, note: SWARM_NOT_ALLOWED_NOTE });
  assert.equal(SWARM_NOT_ALLOWED_NOTE, "needs a paid plan, or pack credits that remain");
  assert.equal(refused.filter((row) => row.note !== undefined).length, 2);
});

test("configTogglePatch sends Swarm mode as on or off and every other row as its boolean", () => {
  assert.deepEqual(configTogglePatch("vortex_swarm_mode", true), { vortex_swarm_mode: "on" });
  assert.deepEqual(configTogglePatch("vortex_swarm_mode", false), { vortex_swarm_mode: "off" });
  assert.deepEqual(configTogglePatch("vortex_swarm_max_enabled", true), { vortex_swarm_max_enabled: true });
  assert.deepEqual(configTogglePatch("auto_review_enabled", true), { auto_review_enabled: true });
  assert.deepEqual(configTogglePatch("auto_patch_enabled", false), { auto_patch_enabled: false });
});

test("the Status tab names the team in use", () => {
  const input = { account: "mark", keyPrefix: "msk_live_abcd", keyName: null, plan: null, apiBase: "https://api.example.test", reachable: true, keyInvalid: false };
  const team = { type: "team" as const, id: "t1", name: "Acme", role: "admin" };
  assert.match(stripAnsi(buildStatusTabLines({ ...input, workspace: team }).join("\n")), /Account {1}mark\n {2}Team {4}Acme \(admin\)\n {2}Key/);
  assert.doesNotMatch(buildStatusTabLines(input).join("\n"), /Team/);
});
