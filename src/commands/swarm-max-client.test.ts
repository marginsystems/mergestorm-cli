import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { CommandError, REVIEW_EXIT } from "../errors.js";
import { reviewRefusalMessage } from "./review-client.js";
import { collectSwarmMaxInput, submitSwarmMaxReview, type SwarmMaxInput } from "./swarm-max-client.js";
import { GLOBEX, signedIn, teamServer } from "../team-server.testkit.js";

const cfg = { apiKey: "msk_test", apiBase: "https://api.example.test" };
const originalFetch = globalThis.fetch;
let root = "";
let repo = "";
let input: SwarmMaxInput;
let settingsReads = 0;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "mg-swarm-max-"));
  repo = path.join(root, "repo");
  await mkdir(path.join(repo, "nested"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(repo, "nested", "caller.ts"), "unchanged caller\n");
  await writeFile(path.join(repo, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-q", "-b", "feature");
  await writeFile(path.join(repo, "a.txt"), "two\n");
  git("commit", "-qam", "change");
  await writeFile(path.join(repo, "a.txt"), "not committed\n");
  input = (await collectSwarmMaxInput("main", "HEAD", repo))!;
});

after(() => rm(root, { recursive: true, force: true }));
afterEach(() => {
  globalThis.fetch = originalFetch;
  settingsReads = 0;
});

type Reply = { status: number; body: unknown };
type Sent = { route: string; method: string; json?: Record<string, unknown>; upload?: Buffer; contentType?: string };

const ALLOWED: Reply = { status: 200, body: { vortex_swarm_allowed: true } };

function api(answer: (sent: Sent, calls: Sent[]) => Reply | Error, settings: Reply | Error = ALLOWED): Sent[] {
  const calls: Sent[] = [];
  globalThis.fetch = async (url, init) => {
    const route = String(url).slice(cfg.apiBase.length);
    const sent: Sent = {
      route,
      method: init?.method ?? "GET",
      contentType: (init?.headers as Record<string, string>)["Content-Type"],
      ...(typeof init?.body === "string" ? { json: JSON.parse(init.body) } : {}),
      ...(init?.body instanceof Uint8Array ? { upload: Buffer.from(init.body) } : {}),
    };
    const isSettings = route === "/api/v1/settings";
    if (isSettings) settingsReads += 1;
    else calls.push(sent);
    const reply = isSettings ? settings : answer(sent, calls);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
  };
  return calls;
}

const isLookup = (sent: Sent) => sent.route.startsWith("/api/v1/reviews?");
const isUpload = (sent: Sent) => sent.route === "/api/v1/reviews/checkouts";
const keyOf = (sent: Sent) => new URL(sent.route, cfg.apiBase).searchParams.get("idempotency_key");
const UPLOADED: Reply = { status: 201, body: { checkout_id: "checkout-1", bytes: 1, expires_at: "x" } };
const QUEUED: Reply = { status: 202, body: { job_id: "job-1", status: "queued", swarm_max: true } };
const NONE: Reply = { status: 200, body: { items: [] } };

test("uploads the committed repository and submits it without a diff or files", async () => {
  const calls = api((sent) => (isLookup(sent) ? NONE : isUpload(sent) ? UPLOADED : QUEUED));
  const submitted = await submitSwarmMaxReview(cfg, input, { context: "why" });
  assert.equal(submitted.status, 202);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.route.split("?")[0]}`), [
    "GET /api/v1/reviews", "POST /api/v1/reviews/checkouts", "POST /api/v1/reviews",
  ]);
  assert.equal(calls[1]!.contentType, "application/gzip");
  const tar = gunzipSync(calls[1]!.upload!).toString("latin1");
  for (const held of ["-one\n+two\n", "head/a.txt\0", "head/nested/caller.ts\0", "unchanged caller"]) assert.ok(tar.includes(held), held);
  assert.ok(!tar.includes("not committed"));
  assert.deepEqual(calls[2]!.json, {
    thread: "local/feature", branch: "feature", base_label: "main", head_label: "HEAD",
    checkout_id: "checkout-1", swarm_max: true, idempotency_key: keyOf(calls[0]!), context: "why",
  });
});

test("an account without Swarm Max is refused before anything is packed or uploaded", async () => {
  const progress: string[] = [];
  const calls = api(() => NONE, { status: 200, body: { vortex_swarm_allowed: false } });
  const submitted = await submitSwarmMaxReview(cfg, input, { onProgress: (line) => progress.push(line) });
  assert.equal(submitted.status, 402);
  assert.match(reviewRefusalMessage(submitted) ?? "", /^Swarm Max needs a paid plan or pack credits\..*Nothing was uploaded\.$/);
  assert.equal(calls.length, 1);
  assert.ok(isLookup(calls[0]!));
  assert.deepEqual(progress, []);
});

test("the review endpoint still decides when the settings cannot be read or do not say", async () => {
  for (const settings of [{ status: 503, body: {} }, { status: 200, body: {} }, new TypeError("fetch failed")]) {
    const calls = api((sent) => (isLookup(sent) ? NONE : isUpload(sent) ? UPLOADED : QUEUED), settings);
    assert.equal((await submitSwarmMaxReview(cfg, input)).status, 202);
    assert.equal(calls.length, 3);
  }
});

test("the key follows the change, the commit and the context, and is the same when nothing changed", async () => {
  const keys: (string | null)[] = [];
  api((sent) => {
    if (isLookup(sent)) keys.push(keyOf(sent));
    return isLookup(sent) ? NONE : isUpload(sent) ? UPLOADED : QUEUED;
  });
  await submitSwarmMaxReview(cfg, input);
  await submitSwarmMaxReview(cfg, input);
  await submitSwarmMaxReview(cfg, { ...input, headCommit: `${input.headCommit}^{commit}` });
  await submitSwarmMaxReview(cfg, { ...input, diff: Buffer.from("other") });
  await submitSwarmMaxReview(cfg, input, { context: "why" });
  await submitSwarmMaxReview(cfg, input, { idempotencyKey: "mine" });
  assert.match(keys[0]!, /^mg-auto-[0-9a-f]{64}$/);
  assert.equal(keys[1], keys[0]);
  assert.equal(new Set(keys).size, 5);
  assert.equal(keys[5], "mine");
});

test("a review with the same key is read in full and followed without an upload", async () => {
  const findings = { inline: [{ path: "a.txt", severity: "critical", body: "broken" }] };
  for (const status of ["in_progress", "completed"]) {
    const calls = api((sent) => isLookup(sent)
      ? { status: 200, body: { items: [{ job_id: "job-0", status, idempotency_key: keyOf(sent) }] } }
      : { status: 200, body: { job_id: "job-0", status, findings } });
    const submitted = await submitSwarmMaxReview(cfg, input);
    assert.equal(submitted.status, 200);
    assert.deepEqual(submitted.row, { job_id: "job-0", status, findings });
    assert.deepEqual(calls.map((call) => `${call.method} ${call.route.split("?")[0]}`), ["GET /api/v1/reviews", "GET /api/v1/reviews/job-0"]);
  }
  assert.equal(settingsReads, 0);
});

test("nothing is uploaded when the earlier review cannot be looked up or read", async () => {
  const refusals: Reply[] = [
    { status: 500, body: { error: "reviews_unavailable" } },
    { status: 429, body: { error: "rate_limited", retry_after_seconds: 9 } },
    { status: 200, body: "<html>" },
    { status: 200, body: {} },
  ];
  for (const refusal of refusals) {
    const found = (sent: Sent): Reply => ({ status: 200, body: { items: [{ job_id: "job-0", status: "completed", idempotency_key: keyOf(sent) }] } });
    for (const answer of [() => refusal, (sent: Sent) => (isLookup(sent) ? found(sent) : refusal)]) {
      const calls = api(answer);
      const submitted = await submitSwarmMaxReview(cfg, input);
      assert.equal(submitted.status, refusal.status === 200 ? 502 : refusal.status);
      assert.equal(submitted.retryAfterSeconds, refusal.status === 429 ? 9 : undefined);
      assert.ok(calls.every((call) => call.method === "GET"));
    }
  }
});

test("a failed review is submitted again under the next key, but not under a key the caller chose", async () => {
  const failedOnce = (sent: Sent, calls: Sent[]): Reply =>
    isLookup(sent)
      ? calls.length === 1 ? { status: 200, body: { items: [{ job_id: "job-0", status: "failed", idempotency_key: keyOf(sent) }] } } : NONE
      : sent.method === "GET" ? { status: 200, body: { job_id: "job-0", status: "failed" } }
      : isUpload(sent) ? UPLOADED : QUEUED;
  const calls = api(failedOnce);
  assert.equal((await submitSwarmMaxReview(cfg, input)).row.job_id, "job-1");
  assert.equal(calls.filter(isUpload).length, 1);
  const [first, second] = calls.filter(isLookup).map(keyOf);
  assert.notEqual(second, first);
  assert.equal(calls.at(-1)!.json!.idempotency_key, second);

  const chosen = api(failedOnce);
  assert.equal((await submitSwarmMaxReview(cfg, input, { idempotencyKey: "mine" })).row.job_id, "job-0");
  assert.equal(chosen.length, 2);
});

test("an API that ignores the key filter never makes the client follow another review", async () => {
  const calls = api((sent) => isLookup(sent) ? { status: 200, body: { items: [{ job_id: "someone", status: "completed" }] } } : isUpload(sent) ? UPLOADED : QUEUED);
  assert.equal((await submitSwarmMaxReview(cfg, input)).row.job_id, "job-1");
  assert.equal(calls.length, 3);
});

test("a busy submit is sent again with the same upload, two times at most", async () => {
  const busy: Reply = { status: 429, body: { error: "too_many_in_flight_jobs", message: "busy", retry_after_seconds: 400 } };
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  let posts = 0;
  const calls = api((sent) => (isLookup(sent) ? NONE : isUpload(sent) ? UPLOADED : (posts += 1) < 2 ? busy : QUEUED));
  assert.equal((await submitSwarmMaxReview(cfg, input, { sleep })).status, 202);
  assert.deepEqual(waits, [60_000]);
  assert.equal(calls.filter(isUpload).length, 1);

  const refused = api((sent) => (isLookup(sent) ? NONE : isUpload(sent) ? UPLOADED : busy));
  const submitted = await submitSwarmMaxReview(cfg, input, { sleep });
  assert.equal(submitted.status, 429);
  assert.equal(submitted.retryAfterSeconds, 400);
  assert.equal(refused.filter((sent) => sent.route === "/api/v1/reviews").length, 3);
  assert.equal(refused.filter(isUpload).length, 1);
});

test("a refused upload is returned with its status and nothing is submitted", async () => {
  const calls = api((sent) => isLookup(sent) ? NONE : { status: 429, body: { error: "too_many_checkouts", message: "You already have 5 uploaded checkouts.", retry_after_seconds: 60 } });
  const submitted = await submitSwarmMaxReview(cfg, input);
  assert.equal(submitted.status, 429);
  assert.equal(submitted.retryAfterSeconds, 60);
  assert.equal(calls.length, 2);
});

test("a lookup or an upload that cannot reach the API says that no review was started", async () => {
  for (const [broken, message] of [[isLookup, /earlier review/], [isUpload, /upload the repository/]] as const) {
    api((sent) => (broken(sent) ? new TypeError("fetch failed") : NONE));
    await assert.rejects(submitSwarmMaxReview(cfg, input), (error: unknown) =>
      error instanceof CommandError && error.exitCode === REVIEW_EXIT.failed && message.test(error.message) && /No review was started/.test(error.message));
  }
});

test("collectSwarmMaxInput reads the whole change from a nested directory and finds no change on the base", async () => {
  const nested = (await collectSwarmMaxInput("main", "HEAD", path.join(repo, "nested")))!;
  assert.deepEqual(nested.diff, input.diff);
  assert.equal(await collectSwarmMaxInput("main", "main", repo), null);
  for (const [base, head] of [["no-such-branch", "HEAD"], ["main", "--since=1"], ["main", "--output=written"], ["--output=written", "HEAD"]] as const) {
    await assert.rejects(collectSwarmMaxInput(base, head, repo), /Could not diff/, `${base} ${head}`);
  }
});

test("the repository root has to be inside the sandbox root", async () => {
  assert.ok(await collectSwarmMaxInput("main", "HEAD", repo, root));
  assert.ok(await collectSwarmMaxInput("main", "HEAD", repo, repo));
  await assert.rejects(
    collectSwarmMaxInput("main", "HEAD", path.join(repo, "nested"), path.join(repo, "nested")),
    (error: unknown) => error instanceof CommandError && error.code === "usage" && /repository root must be inside/.test(error.message),
  );
});

test("the lookup names the repository, and the account it finds keeps the whole review", async (t) => {
  await signedIn(t);
  const calls = teamServer(t, {
    ownerOf: ({ route }) => (route.includes("repo=acme%2Fapp") ? GLOBEX.id : null),
    answer: ({ route, method }) =>
      route.startsWith("/api/v1/reviews/checkouts") ? UPLOADED : route.startsWith("/api/v1/settings") ? ALLOWED : method === "POST" ? QUEUED : NONE,
  });
  const submitted = await submitSwarmMaxReview(cfg, { ...input, repo: "acme/app" });
  assert.equal(submitted.status, 202);
  assert.deepEqual(calls.map(({ method, route, team }) => [`${method} ${route.split("?")[0]}`, team]), [
    ["GET /api/v1/reviews", null],
    ["GET /api/v1/settings", GLOBEX.id],
    ["POST /api/v1/reviews/checkouts", GLOBEX.id],
    ["POST /api/v1/reviews", GLOBEX.id],
  ]);
});
