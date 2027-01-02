import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { buildConfigRows } from "./browse.js";
import { CommandError } from "../errors.js";
import { repoNotConnectedMessage } from "../repo-not-connected.js";
import {
  cmdSettings,
  formatSettingsLines,
  parseSettingsArgs,
  SETTINGS_FLAGS,
} from "./settings.js";
import { ACME, GLOBEX, printed, signedIn, teamServer } from "../team-server.testkit.js";
import { withTeam } from "../team-choice.js";

const STRIP_ANSI = /\u001b\[[0-9;]*m/g;
const stripAnsi = (s: string): string => s.replace(STRIP_ANSI, "");

const SETTINGS_BODY = {
  ignored_bot_logins: ["renovate"],
  cyclone_patch_bot_logins: ["mergestorm-vortex"],
  vortex_bot_skip_check: "none" as const,
  vortex_findings_check: "neutral" as const,
  vortex_review_language: "en" as const,
  cyclone_patch_failure_check: "failure" as const,
  auto_review_enabled: true,
  auto_patch_enabled: false,
  auto_resolve_conflicts_enabled: false,
  auto_fix_ci_enabled: false,
  cyclone_connected: false,
  github_connected: true,
  vortex_show_thinking_traces: true,
  repo_overview_enabled: false,
  review_unit_land_prs_enabled: true,
  cyclone_skip_ci_enabled: true,
  cyclone_patch_unverified_languages: false,
  cyclone_patch_human_reviews: false,
  vortex_auto_overflow_enabled: false,
  vortex_skip_all_clear_comments: false,
  vortex_show_secondary_findings: true,
  vortex_seam_specialist_enabled: true,
  vortex_governance_specialist_enabled: false,
  vortex_swarm_mode: "off" as const,
  vortex_swarm_max_enabled: false,
  vortex_swarm_trials_enabled: true,
  auto_land_default: false,
  auto_land_ignored_bots: false,
  auto_land_settle_seconds: 60,
  merge_queue_batch_enabled: false,
  merge_queue_batch_size: 4,
  merge_queue_lands_alone_paths: ["**/migrations/**", "db/migrate/**", ".github/workflows/**"],
  merge_queue_overdrive: false,
  merge_queue_stewardess: false,
  merge_queue_merge_commits: false,
  issue_review_enabled: false,
  issue_auto_review_enabled: true,
  comment_requests_from_writers: true,
};

// --- parseSettingsArgs --------------------------------------------------------

test("parseSettingsArgs maps each flag, in both value forms, to its settings patch", () => {
  const rows: Array<[string[], "all" | "patch" | "repo", unknown]> = [
    [["--auto-patch", "off"], "all", { json: false, patch: { auto_patch_enabled: false } }],
    [["--auto-resolve-conflicts", "on", "--auto-fix-ci=off"], "all",
      { json: false, patch: { auto_resolve_conflicts_enabled: true, auto_fix_ci_enabled: false } }],
    [["--cyclone-skip-ci", "off"], "all", { json: false, patch: { cyclone_skip_ci_enabled: false } }],
    [["--cyclone-skip-ci=on"], "patch", { cyclone_skip_ci_enabled: true }],
    [["--cyclone-patch-unverified", "on"], "all", { json: false, patch: { cyclone_patch_unverified_languages: true } }],
    [["--cyclone-patch-unverified=off"], "patch", { cyclone_patch_unverified_languages: false }],
    [["--patch-human-reviews", "on"], "all", { json: false, patch: { cyclone_patch_human_reviews: true } }],
    [["--comment-requests", "off"], "all", { json: false, patch: { comment_requests_from_writers: false } }],
    [["--auto-land", "on"], "all", { json: false, patch: { auto_land_default: true } }],
    [["--auto-land=off"], "patch", { auto_land_default: false }],
    [["--auto-land-bots", "on"], "all", { json: false, patch: { auto_land_ignored_bots: true } }],
    [["--auto-land-bots=off"], "patch", { auto_land_ignored_bots: false }],
    [["--repo", "acme/app", "--auto-land-bots", "on"], "repo", { owner: "acme", repo: "app", patch: { auto_land_ignored_bots: true } }],
    [["--repo=acme/app", "--auto-land-bots=inherit"], "repo", { owner: "acme", repo: "app", patch: { auto_land_ignored_bots: null } }],
    [["--merge-queue-batch", "on", "--merge-queue-batch-size", "6"], "all",
      { json: false, patch: { merge_queue_batch_enabled: true, merge_queue_batch_size: 6 } }],
    [["--merge-queue-batch=off"], "patch", { merge_queue_batch_enabled: false }],
    [["--merge-queue-batch-size=2"], "patch", { merge_queue_batch_size: 2 }],
    [["--merge-queue-batch-size", "10"], "patch", { merge_queue_batch_size: 10 }],
    [["--merge-queue-overdrive", "on"], "patch", { merge_queue_overdrive: true }],
    [["--merge-queue-overdrive=off"], "patch", { merge_queue_overdrive: false }],
    [["--merge-queue-stewardess", "on"], "patch", { merge_queue_stewardess: true }],
    [["--merge-queue-stewardess=off"], "patch", { merge_queue_stewardess: false }],
    [["--repo", "acme/app", "--merge-queue-stewardess", "on"], "repo", { owner: "acme", repo: "app", patch: { merge_queue_stewardess: true } }],
    [["--repo=acme/app", "--merge-queue-stewardess=inherit"], "repo", { owner: "acme", repo: "app", patch: { merge_queue_stewardess: null } }],
    [["--merge-queue-merge-commits", "on"], "patch", { merge_queue_merge_commits: true }],
    [["--merge-queue-merge-commits=off"], "patch", { merge_queue_merge_commits: false }],
    [["--repo", "acme/app", "--merge-queue-merge-commits", "on"], "repo", { owner: "acme", repo: "app", patch: { merge_queue_merge_commits: true } }],
    [["--repo=acme/app", "--merge-queue-merge-commits=inherit"], "repo", { owner: "acme", repo: "app", patch: { merge_queue_merge_commits: null } }],
    [["--issue-review", "on"], "patch", { issue_review_enabled: true }],
    [["--issue-review=off"], "patch", { issue_review_enabled: false }],
    [["--merge-queue-lands-alone", "db/migrate/**, **/*.sql"], "patch", { merge_queue_lands_alone_paths: ["db/migrate/**", "**/*.sql"] }],
    [["--merge-queue-lands-alone=default"], "patch",
      { merge_queue_lands_alone_paths: ["**/migrations/**", "db/migrate/**", ".github/workflows/**"] }],
    [["--merge-queue-lands-alone", "none"], "patch", { merge_queue_lands_alone_paths: [] }],
    [["--repo", "acme/app", "--merge-queue-lands-alone", "none", "--merge-queue-batch-size", "6", "--merge-queue-batch", "inherit"], "repo",
      { owner: "acme", repo: "app", patch: { merge_queue_lands_alone_paths: [], merge_queue_batch_size: 6, merge_queue_batch_enabled: null } }],
    [["--auto-land-settle", "30"], "all", { json: false, patch: { auto_land_settle_seconds: 30 } }],
    [["--auto-land-settle=300"], "patch", { auto_land_settle_seconds: 300 }],
    [["--auto-land-settle", "15"], "patch", { auto_land_settle_seconds: 15 }],
    [["--vortex-skip-all-clear", "on"], "patch", { vortex_skip_all_clear_comments: true }],
    [["--vortex-skip-all-clear=off"], "patch", { vortex_skip_all_clear_comments: false }],
    [["--vortex-secondary-findings", "off"], "patch", { vortex_show_secondary_findings: false }],
    [["--vortex-secondary-findings=on"], "patch", { vortex_show_secondary_findings: true }],
    [["--vortex-skip-check", "neutral", "--vortex-findings=failure", "--cyclone-fail-check", "neutral"], "patch",
      { vortex_bot_skip_check: "neutral", vortex_findings_check: "failure", cyclone_patch_failure_check: "neutral" }],
    [["--vortex-findings", "success"], "patch", { vortex_findings_check: "success" }],
    [["--review-language", "ja"], "all", { json: false, patch: { vortex_review_language: "ja" } }],
    [["--review-language=pt-BR"], "patch", { vortex_review_language: "pt-BR" }],
    [["--review-language", "pt-br"], "patch", { vortex_review_language: "pt-BR" }],
    [["--review-language=ZH-HANS"], "patch", { vortex_review_language: "zh-Hans" }],
    [["--repo", "acme/app", "--review-language", "de"], "repo", { owner: "acme", repo: "app", patch: { vortex_review_language: "de" } }],
    [["--repo=acme/app", "--review-language=PT-br"], "repo", { owner: "acme", repo: "app", patch: { vortex_review_language: "pt-BR" } }],
    [["--repo=acme/app", "--review-language", "inherit"], "repo", { owner: "acme", repo: "app", patch: { vortex_review_language: null } }],
    [["--swarm", "on"], "patch", { vortex_swarm_mode: "on" }],
    [["--swarm=off"], "patch", { vortex_swarm_mode: "off" }],
    [["--swarm-max", "on"], "patch", { vortex_swarm_max_enabled: true }],
    [["--swarm-max=off"], "patch", { vortex_swarm_max_enabled: false }],
    [["--swarm-trials", "off"], "patch", { vortex_swarm_trials_enabled: false }],
  ];
  for (const [args, part, expected] of rows) {
    const parsed = parseSettingsArgs(args);
    assert.deepEqual(part === "all" ? parsed : parsed[part], expected, args.join(" "));
  }
});

test("parseSettingsArgs rejects bad values, out-of-range numbers, and unknown or read-only flags with a usage error", () => {
  const usage = (pattern: RegExp) => (err: unknown) => err instanceof CommandError && err.code === "usage" && pattern.test(err.message);
  const message = (pattern: RegExp) => (err: unknown) => err instanceof Error && pattern.test(err.message);
  const batchSize = message(/^--merge-queue-batch-size takes a whole number from 2 through 10\.$/);
  const landsAlone = message(/--merge-queue-lands-alone takes a comma-separated list of path patterns, default, or none\./);
  const settle = usage(/15 through 300/);
  const onOff = usage(/takes on or off/);
  const anyUsage = usage(/./);
  const language = usage(/^--review-language takes a language code\. Codes: en, ar, .*pt-BR, .*vi\.$/);
  const repoLanguage = usage(/^--review-language takes a language code, or inherit, with --repo\. Codes: en, ar, .*vi\.$/);
  const rows: Array<[string[], (err: unknown) => boolean]> = [
    [["--merge-queue-batch-size"], batchSize],
    [["--merge-queue-batch-size", "1"], batchSize],
    [["--merge-queue-batch-size", "11"], batchSize],
    [["--merge-queue-batch-size", "on"], batchSize],
    [["--merge-queue-batch-size", "3.5"], batchSize],
    [["--merge-queue-batch-size="], batchSize],
    [["--merge-queue-batch", "4"], message(/--merge-queue-batch takes on or off\./)],
    [["--merge-queue-lands-alone"], landsAlone],
    [["--merge-queue-lands-alone", "--json"], landsAlone],
    [["--merge-queue-lands-alone", "a b"], landsAlone],
    [["--repo", "acme/app", "--merge-queue-batch-size", "11"], message(/from 2 through 10, or inherit, with --repo/)],
    [["--auto-land-settle"], settle],
    [["--auto-land-settle", "14"], settle],
    [["--auto-land-settle", "301"], settle],
    [["--auto-land-settle", "on"], settle],
    [["--auto-land-settle", "30.5"], settle],
    [["--auto-land-settle", "-30"], settle],
    [["--auto-land-settle="], settle],
    [["--auto-review", "true"], onOff],
    [["--auto-review=yes"], onOff],
    [["--auto-review"], onOff],
    ...["--cyclone-connected", "--github-connected", "--definitely-not-a-setting"].map((flag): [string[], (err: unknown) => boolean] =>
      [[flag, "on"], (err: unknown) => err instanceof CommandError && err.code === "usage" && err.message.includes(flag)]),
    [["--vortex-findings", "none"], anyUsage],
    [["--vortex-skip-check", "on"], anyUsage],
    [["--cyclone-fail-check"], anyUsage],
    [["--cyclone-fail-check", "success"], anyUsage],
    [["--review-language"], language],
    [["--review-language="], language],
    [["--review-language", "japanese"], language],
    [["--review-language", "inherit"], language],
    [["--repo", "acme/app", "--review-language"], repoLanguage],
    [["--repo", "acme/app", "--review-language", "on"], repoLanguage],
    [["--swarm", "max"], anyUsage],
    [["--swarm"], anyUsage],
  ];
  for (const [args, rejects] of rows) assert.throws(() => parseSettingsArgs(args), rejects, args.join(" "));
});

test("formatSettingsLines prints the batch size as a plain number and the settle wait in seconds", () => {
  const text = formatSettingsLines({ ...SETTINGS_BODY, merge_queue_batch_enabled: true, merge_queue_batch_size: 6 }).join("\n");
  assert.match(text, /Merge queue batch size \(pull requests\)\s+6\n/);
  assert.doesNotMatch(text, /Merge queue batch size \(pull requests\)\s+6s/);
  assert.match(text, /Auto land settle \(seconds\)\s+60s/);
});

test("human settings print the Auto land settle seconds", () => {
  const text = formatSettingsLines({ ...SETTINGS_BODY, auto_land_settle_seconds: 30 }).join("\n");
  assert.match(text, /Auto land settle \(seconds\)\s+30s/);
});

test("parseSettingsArgs collects every flag with both value forms", () => {
  const parsed = parseSettingsArgs([
    "--auto-review",
    "off",
    "--auto-patch=off",
    "--vortex-thinking",
    "on",
    "--repo-overview=on",
    "--cyclone-skip-ci",
    "off",
    "--cyclone-patch-unverified=on",
    "--vortex-skip-all-clear=on",
    "--vortex-seam=on",
    "--vortex-governance",
    "on",
    "--auto-land",
    "on",
    "--json",
  ]);
  assert.equal(parsed.json, true);
  assert.deepEqual(parsed.patch, {
    auto_review_enabled: false,
    auto_patch_enabled: false,
    vortex_show_thinking_traces: true,
    repo_overview_enabled: true,
    cyclone_skip_ci_enabled: false,
    cyclone_patch_unverified_languages: true,
    vortex_skip_all_clear_comments: true,
    vortex_seam_specialist_enabled: true,
    vortex_governance_specialist_enabled: true,
    auto_land_default: true,
  });
});

test("SETTINGS_FLAGS covers only the writable allowlist", () => {
  const keys = Object.values(SETTINGS_FLAGS);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(!keys.includes("cyclone_connected" as never));
  assert.ok(!keys.includes("github_connected" as never));
});

// --- formatSettingsLines ------------------------------------------------------

test("formatSettingsLines prints on/off toggles and connected flags", () => {
  const text = stripAnsi(formatSettingsLines(SETTINGS_BODY).join("\n"));
  assert.match(text, /Auto review\s+on/);
  assert.match(text, /Auto patch\s+off/);
  assert.match(text, /Patch languages we cannot typecheck\s+off/);
  assert.match(text, /Cyclone\s+not connected/);
  assert.match(text, /GitHub\s+connected/);
});

test("formatSettingsLines prints Swarm mode once, and says when the plan does not allow it", () => {
  const off = stripAnsi(formatSettingsLines(SETTINGS_BODY).join("\n"));
  assert.equal(off.match(/Swarm mode/g)?.length, 1);
  assert.match(off, /Swarm mode\s+off$/m);
  assert.match(off, /Swarm Max\s+off$/m);
  const on = stripAnsi(formatSettingsLines({ ...SETTINGS_BODY, vortex_swarm_mode: "on", vortex_swarm_allowed: true }).join("\n"));
  assert.equal(on.match(/Swarm mode/g)?.length, 1);
  assert.match(on, /Swarm mode\s+on$/m);
  const refused = stripAnsi(formatSettingsLines({ ...SETTINGS_BODY, vortex_swarm_allowed: false }).join("\n"));
  assert.match(refused, /Swarm mode\s+off  \(needs a paid plan, or pack credits that remain\)$/m);
});

test("formatSettingsLines is unchanged when the server sends no stacks_ready", () => {
  const text = stripAnsi(formatSettingsLines(SETTINGS_BODY).join("\n"));
  assert.doesNotMatch(text, /Stacks, merge queue, Auto land/);
  assert.doesNotMatch(text, /auto patch\)/);
  assert.deepEqual(
    buildConfigRows(SETTINGS_BODY).filter((row) => !row.writable),
    [
      { key: "cyclone_connected", label: "Cyclone", value: false, writable: false },
      { key: "github_connected", label: "GitHub", value: true, writable: false },
    ],
  );
});

test("formatSettingsLines says whether stacks, the merge queue and Auto land are ready and labels Cyclone as auto patch", () => {
  const ready = stripAnsi(formatSettingsLines({ ...SETTINGS_BODY, stacks_ready: true }).join("\n"));
  assert.match(ready, /Stacks, merge queue, Auto land\s+ready$/m);
  assert.match(ready, /Cyclone \(auto patch\)\s+not connected$/m);
  assert.match(ready, /GitHub\s+connected$/m);

  const notReady = stripAnsi(
    formatSettingsLines({ ...SETTINGS_BODY, cyclone_connected: true, stacks_ready: false }).join("\n"),
  );
  assert.match(notReady, /Stacks, merge queue, Auto land\s+not ready \(install Mergestorm Surge\)$/m);
  assert.match(notReady, /Cyclone \(auto patch\)\s+connected$/m);

  const rows = buildConfigRows({ ...SETTINGS_BODY, stacks_ready: true });
  assert.deepEqual(
    rows.filter((row) => !row.writable).map((row) => row.key),
    ["stacks_ready", "cyclone_connected", "github_connected"],
  );
});

// --- cmdSettings (piped) ------------------------------------------------------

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

function useTestEnv(): void {
  originalApiKey = process.env.MERGESTORM_API_KEY;
  process.env.MERGESTORM_API_KEY = "msk_live_test_key";
  originalApiUrl = process.env.MERGESTORM_API_URL;
  process.env.MERGESTORM_API_URL = "https://api.example.test";
}

async function captureLog(run: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  try {
    await run();
  } finally {
    console.log = originalLog;
  }
  return stripAnsi(out.join("\n"));
}

test("cmdSettings with no flags GETs /api/v1/settings and prints the shape", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    urls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response(JSON.stringify(SETTINGS_BODY), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const text = await captureLog(() => cmdSettings([]));
  assert.deepEqual(urls, ["GET https://api.example.test/api/v1/settings"]);
  assert.match(text, /Auto review\s+on/);
  assert.match(text, /GitHub\s+connected/);
});

test("cmdSettings with a flag PATCHes and prints the returned settings as JSON", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    urls.push(`${init?.method ?? "GET"} ${String(input)}`);
    assert.deepEqual(JSON.parse(String(init?.body)), { auto_patch_enabled: false });
    return new Response(
      JSON.stringify({ ...SETTINGS_BODY, auto_patch_enabled: false }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const text = await captureLog(() => cmdSettings(["--auto-patch", "off", "--json"]));
  assert.deepEqual(urls, ["PATCH https://api.example.test/api/v1/settings"]);
  assert.deepEqual(JSON.parse(text), { ...SETTINGS_BODY, auto_patch_enabled: false });
});

test("cmdSettings surfaces the API message when a PATCH is rejected", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "cyclone_not_connected",
        message: "Connect Cyclone to enable auto-patch.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  await assert.rejects(
    () => cmdSettings(["--auto-patch", "on"]),
    (err: unknown) =>
      err instanceof CommandError &&
      err.message === "Connect Cyclone to enable auto-patch.",
  );
});

test("ignore bot parser requires an operation and valid login", () => {
  for (const args of [["on"], ["add"], ["remove", "--json"], ["add", "invalid_login"], ["add", " "]]) {
    assert.throws(() => parseSettingsArgs(["--ignore-bot", ...args]), (e: unknown) => e instanceof CommandError && e.code === "usage");
  }
});

test("human settings show stored enums and comma-separated or empty lists", () => {
  const text = formatSettingsLines({ ...SETTINGS_BODY, ignored_bot_logins: ["renovate", "dependabot"] }).join("\n");
  assert.match(text, /Ignored bot logins\s+renovate, dependabot/);
  assert.match(text, /Vortex bot skip check\s+none/);
  assert.match(text, /Vortex findings check\s+neutral/);
  assert.match(text, /Review language\s+en$/m);
  assert.match(formatSettingsLines({ ...SETTINGS_BODY, vortex_review_language: "pt-BR" }).join("\n"), /Review language\s+pt-BR$/m);
  assert.match(text, /Cyclone patch failure check\s+failure/);
  assert.match(formatSettingsLines({ ...SETTINGS_BODY, ignored_bot_logins: [] }).join("\n"), /Ignored bot logins\s+\(empty\)/);
  assert.match(text, /Bots Cyclone patches\s+mergestorm-vortex/);
});

test("human settings mark newer kind rows missing from an older API as unavailable", () => {
  const olderSettings = { ...SETTINGS_BODY } as Partial<typeof SETTINGS_BODY>;
  delete olderSettings.ignored_bot_logins;
  delete olderSettings.vortex_bot_skip_check;
  delete olderSettings.vortex_findings_check;
  delete olderSettings.vortex_review_language;
  delete olderSettings.cyclone_patch_failure_check;
  const text = formatSettingsLines(olderSettings as Parameters<typeof formatSettingsLines>[0]).join("\n");
  assert.match(text, /Ignored bot logins\s+\(unavailable\)/);
  assert.match(text, /Vortex bot skip check\s+\(unavailable\)/);
  assert.match(text, /Vortex findings check\s+\(unavailable\)/);
  assert.match(text, /Review language\s+\(unavailable\)/);
  assert.match(text, /Cyclone patch failure check\s+\(unavailable\)/);
  assert.doesNotMatch(text, /Ignored bot logins\s+off/);
});

for (const [args, expected, methods] of [
  [["add", " Dependabot[BOT] "], ["renovate", "dependabot"], ["GET", "PATCH"]],
  [["add", " Renovate[BOT] "], ["renovate"], ["GET", "PATCH"]],
  [["remove", " Renovate[BOT] "], [], ["GET", "PATCH"]],
  [["clear"], [], ["PATCH"]],
] as const) {
  test(`ignore bot ${args.join(" ")} patches the full canonical list`, async () => {
    useTestEnv();
    originalFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = async (_input, init) => {
      const method = init?.method ?? "GET";
      seen.push(method);
      if (method === "PATCH") assert.deepEqual(JSON.parse(String(init?.body)), { ignored_bot_logins: expected });
      return Response.json({ ...SETTINGS_BODY, ...(method === "PATCH" ? { ignored_bot_logins: expected } : {}) });
    };
    const text = await captureLog(() => cmdSettings(["--ignore-bot", ...args, "--json"]));
    assert.deepEqual(seen, methods);
    assert.deepEqual(JSON.parse(text).ignored_bot_logins, expected);
  });
}

for (const [args, expected, methods] of [
  [["add", "CodeRabbitAI[bot]"], ["mergestorm-vortex", "coderabbitai"], ["GET", "PATCH"]],
  [["remove", "mergestorm-vortex[bot]"], [], ["GET", "PATCH"]],
  [["clear"], [], ["PATCH"]],
] as const) {
  test(`cyclone patch bot ${args.join(" ")} patches only cyclone_patch_bot_logins`, async () => {
    useTestEnv();
    originalFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = async (_input, init) => {
      const method = init?.method ?? "GET";
      seen.push(method);
      if (method === "PATCH") assert.deepEqual(JSON.parse(String(init?.body)), { cyclone_patch_bot_logins: expected });
      return Response.json({ ...SETTINGS_BODY, ...(method === "PATCH" ? { cyclone_patch_bot_logins: expected } : {}) });
    };
    const text = await captureLog(() => cmdSettings(["--cyclone-patch-bot", ...args, "--json"]));
    assert.deepEqual(seen, methods);
    assert.deepEqual(JSON.parse(text).cyclone_patch_bot_logins, expected);
    assert.deepEqual(JSON.parse(text).ignored_bot_logins, ["renovate"]);
  });
}

test("ignore bot add does not write when GET is unavailable", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    assert.equal(init?.method ?? "GET", "GET");
    return Response.json({}, { status: 404 });
  };
  await assert.rejects(() => cmdSettings(["--ignore-bot", "add", "renovate", "--json"]), /Settings are not available/);
});

test("ignore bot operations discard legacy invalid stored logins", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = async (_input, init) => {
    const method = init?.method ?? "GET";
    methods.push(method);
    if (method === "PATCH") {
      assert.deepEqual(JSON.parse(String(init?.body)), { ignored_bot_logins: ["renovate", "dependabot"] });
      return Response.json({ ...SETTINGS_BODY, ignored_bot_logins: ["renovate", "dependabot"] });
    }
    return Response.json({ ...SETTINGS_BODY, ignored_bot_logins: ["legacy_login", "renovate"] });
  };
  await cmdSettings(["--ignore-bot", "add", "dependabot", "--json"]);
  assert.deepEqual(methods, ["GET", "PATCH"]);
});

test("Config tab excludes enum and login rows", () => {
  const rows = buildConfigRows(SETTINGS_BODY);
  for (const key of ["ignored_bot_logins", "vortex_bot_skip_check", "vortex_findings_check", "vortex_review_language", "cyclone_patch_failure_check"]) {
    assert.ok(!rows.some((row) => row.key === key));
  }
  assert.ok(rows.some((row) => row.key === "vortex_skip_all_clear_comments"));
  assert.ok(rows.some((row) => row.key === "vortex_show_secondary_findings"));
});

const REPO_BODY = {
  owner: "acme",
  repo: "app",
  auto_patch_enabled: false,
  auto_review_enabled: null,
  auto_land_default: null,
};

test("parseSettingsArgs with --repo reads on, off and inherit for the three repository switches", () => {
  assert.deepEqual(
    parseSettingsArgs(["--repo", "acme/app", "--auto-patch", "off", "--auto-review=inherit", "--auto-land", "on"]),
    {
      json: false,
      patch: {},
      repo: {
        owner: "acme",
        repo: "app",
        patch: { auto_patch_enabled: false, auto_review_enabled: null, auto_land_default: true },
      },
    },
  );
  assert.deepEqual(parseSettingsArgs(["--auto-patch", "off", "--repo=acme/app", "--json"]), {
    json: true,
    patch: {},
    repo: { owner: "acme", repo: "app", patch: { auto_patch_enabled: false } },
  });
});

test("parseSettingsArgs with --repo refuses account-only flags, bad values and a bad repository", () => {
  for (const [args, words] of [
    [["--repo", "acme/app", "--auto-fix-ci", "off"], /--auto-fix-ci is an account setting/],
    [["--repo", "acme/app", "--auto-patch", "default"], /--auto-patch takes on, off or inherit with --repo/],
    [["--repo", "acme"], /--repo takes <owner>\/<repo>/],
    [["--repo"], /--repo takes <owner>\/<repo>/],
    [["--repos", "--auto-patch", "off"], /--repos lists repository settings/],
  ] as const) {
    assert.throws(() => parseSettingsArgs([...args]), (err: unknown) => err instanceof CommandError && words.test(err.message));
  }
});

test("parseSettingsArgs with --repo sets or clears that repository's merge queue overdrive", () => {
  assert.deepEqual(parseSettingsArgs(["--repo", "acme/app", "--merge-queue-overdrive", "on"]).repo, {
    owner: "acme",
    repo: "app",
    patch: { merge_queue_overdrive: true },
  });
  assert.deepEqual(parseSettingsArgs(["--repo=acme/app", "--merge-queue-overdrive=inherit"]).repo?.patch, {
    merge_queue_overdrive: null,
  });
  assert.throws(
    () => parseSettingsArgs(["--repo", "acme/app", "--auto-fix-ci", "on"]),
    /--merge-queue-lands-alone, --merge-queue-overdrive, --merge-queue-stewardess, --merge-queue-merge-commits, --issue-review, --issue-auto-review, --comment-requests and --review-language can be set\./,
  );
});

test("parseSettingsArgs with --repo sets or clears that repository's issue reviews", () => {
  assert.deepEqual(parseSettingsArgs(["--repo", "acme/app", "--issue-review", "on"]).repo, {
    owner: "acme",
    repo: "app",
    patch: { issue_review_enabled: true },
  });
  assert.deepEqual(parseSettingsArgs(["--repo=acme/app", "--issue-review=off"]).repo?.patch, { issue_review_enabled: false });
  assert.deepEqual(parseSettingsArgs(["--repo=acme/app", "--issue-review=inherit"]).repo?.patch, { issue_review_enabled: null });
  assert.throws(() => parseSettingsArgs(["--repo", "acme/app", "--issue-review", "maybe"]), /takes on, off or inherit with --repo/);
});

test("inherit is not a value for an account setting", () => {
  assert.throws(() => parseSettingsArgs(["--auto-patch", "inherit"]), /--auto-patch takes on or off/);
});

test("cmdSettings --repo with a flag PATCHes that repository and prints the stored values", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    urls.push(`${init?.method ?? "GET"} ${String(input)}`);
    assert.deepEqual(JSON.parse(String(init?.body)), { auto_patch_enabled: false });
    return new Response(JSON.stringify({ ...REPO_BODY, auto_land_ignored_bots: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const text = stripAnsi(await captureLog(() => cmdSettings(["--repo", "acme/app", "--auto-patch", "off"])));
  assert.deepEqual(urls, ["PATCH https://api.example.test/api/v1/settings/repos/acme/app"]);
  assert.match(text, /acme\/app/);
  assert.match(text, /Auto patch\s+off/);
  assert.match(text, /Auto review\s+inherit \(follows the account\)/);
  assert.match(text, /Auto land ignored bots without a review\s+on/);
});

test("cmdSettings --repo sets or clears that repository's review language and prints it", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  const sent: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    return Response.json({ ...REPO_BODY, ...body });
  };
  const set = await captureLog(() => cmdSettings(["--repo", "acme/app", "--review-language", "pt-br"]));
  assert.match(set, /Review language\s+pt-BR/);
  const cleared = await captureLog(() => cmdSettings(["--repo", "acme/app", "--review-language", "inherit"]));
  assert.match(cleared, /Review language\s+inherit \(follows the account\)/);
  assert.deepEqual(sent, [{ vortex_review_language: "pt-BR" }, { vortex_review_language: null }]);
});

test("cmdSettings --repo without a flag shows only that repository", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    urls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response(
      JSON.stringify({ repos: [REPO_BODY, { ...REPO_BODY, repo: "other", auto_patch_enabled: null }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const text = await captureLog(() => cmdSettings(["--repo", "Acme/App", "--json"]));
  assert.deepEqual(urls, [
    "GET https://api.example.test/api/v1/settings?owner=Acme&repo=App",
    "GET https://api.example.test/api/v1/settings/repos",
  ]);
  assert.deepEqual(JSON.parse(text), REPO_BODY);
});

test("cmdSettings --repos lists every connected repository", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ repos: [REPO_BODY] }), { status: 200, headers: { "Content-Type": "application/json" } });
  const text = await captureLog(() => cmdSettings(["--repos", "--json"]));
  assert.deepEqual(JSON.parse(text), { repos: [REPO_BODY] });
});

test("cmdSettings --repo surfaces the API message when the account did not connect the repository", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ error: "repo_not_connected", message: "acme/app is not connected to this account." }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    );
  await assert.rejects(
    cmdSettings(["--repo", "acme/app", "--auto-patch", "off"]),
    (err: unknown) => err instanceof CommandError && /acme\/app is not connected to this account/.test(err.message),
  );
});

test("cmdSettings --repo says how to connect a repository missing from the list", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ repos: [REPO_BODY] }), { status: 200, headers: { "Content-Type": "application/json" } });
  await assert.rejects(
    cmdSettings(["--repo", "acme/missing"]),
    (err: unknown) => err instanceof CommandError && err.message === repoNotConnectedMessage("acme", "missing"),
  );
});

test("cmdSettings --repos fails on a reply without a repository list instead of showing none", async () => {
  useTestEnv();
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  await assert.rejects(
    cmdSettings(["--repos", "--json"]),
    (err: unknown) => err instanceof CommandError && /unexpected shape/.test(err.message),
  );
});

test("settings and its repository list say which team they belong to", async (t) => {
  await signedIn(t);
  teamServer(t, { answer: ({ route }) => ({ body: route.endsWith("/repos") ? { repos: [REPO_BODY] } : SETTINGS_BODY }) });
  await withTeam("Acme", async () => {
    for (const args of [[], ["--repos"]]) {
      assert.match(await printed(() => cmdSettings(args)), /Team {2}Acme \(member\)$/);
      const shown = JSON.parse(await printed(() => cmdSettings([...args, "--json"]))) as { workspace: unknown };
      assert.deepEqual(shown.workspace, { type: "team", ...ACME });
    }
  });
});

test("cmdSettings --repo reads the repository in the team that has it", async (t) => {
  await signedIn(t);
  const calls = teamServer(t, {
    ownerOf: ({ route }) => (route.includes("owner=acme") ? GLOBEX.id : null),
    answer: ({ route, team }) => ({ body: route.endsWith("/repos") ? { repos: team === GLOBEX.id ? [REPO_BODY] : [] } : SETTINGS_BODY }),
  });
  assert.deepEqual(JSON.parse(await printed(() => cmdSettings(["--repo", "acme/app", "--json"]))), REPO_BODY);
  assert.equal(calls.find(({ route }) => route.endsWith("/repos"))?.team, GLOBEX.id);
  await assert.rejects(cmdSettings(["--repo", "initech/app"]), (err: unknown) => err instanceof CommandError && /choose the team: Acme, Globex Labs/.test(err.message));
});
