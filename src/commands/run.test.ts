import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { patternMatcher } from "../boxes/file-pattern.js";
import { STATUS_FRAME, STDERR_FRAME, STDOUT_FRAME, encodeFrame } from "../boxes/frames.js";
import { systemClock } from "../boxes/retry.js";
import { CommandError } from "../errors.js";
import { KILL_WAIT_MS, cmdRun, parseRunArgs } from "./run.js";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.MERGESTORM_HOME = mkdtempSync(path.join(tmpdir(), "mg-run-home-"));
process.on("exit", () => rmSync(process.env.MERGESTORM_HOME!, { recursive: true, force: true }));

function git(cwd: string, args: string[], input?: Buffer): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28 });
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal);
  } catch (error) {
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

type FakeRun = { child: ChildProcess; output: Buffer; state: string; exitCode: number | null; signal: string | null; request: Record<string, unknown>; changed: EventEmitter };

class FakeBox {
  readonly folder: string;
  readonly source: string;
  readonly calls: string[] = [];
  readonly packObjects: number[] = [];
  readonly runs = new Map<string, FakeRun>();
  readonly signals: string[] = [];
  snapshots: { commit: string; tree: string }[] = [];
  boxes = 1;
  requests: Record<string, unknown>[] = [];
  boxFields: Record<string, unknown> = {};
  intercept: (call: string, res: ServerResponse) => boolean = () => false;
  cutReads = 0;
  url = "";

  constructor(folder: string) {
    this.folder = folder;
    this.source = path.join(folder, "source");
    this.reset();
  }

  reset(): void {
    rmSync(this.source, { recursive: true, force: true });
    mkdirSync(this.source, { recursive: true });
    git(this.source, ["init", "-q"]);
    this.snapshots = [];
  }

  box(): Record<string, unknown> {
    return { id: `box${this.boxes}`, workspace_key: "k", label: "l", size: 2, state: "running", waiting_for: null, requested_at: "2026-12-23T00:00:00Z", end_reason: null, ...this.boxFields };
  }

  async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const body = Buffer.concat(parts);
    const url = new URL(req.url!, "http://box");
    const route = url.pathname.replace("/api/v1/boxes", "").replace(/^\/box\d+/, "/:id").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, ":run");
    const call = `${req.method} ${route || "/"}`;
    this.calls.push(call);
    if (this.intercept(call, res)) return;
    const json = (status: number, value: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const runId = /\/runs\/([^/]+)/.exec(url.pathname)?.[1];
    if (call === "POST /") {
      this.requests.push(JSON.parse(body.toString()));
      return json(200, { box: this.box() });
    }
    if (call === "GET /:id" || call === "POST /:id/stop") return json(200, { box: this.box() });
    if (call === "GET /:id/http/state") return json(200, { snapshots: this.snapshots, runs: [...this.runs.keys()] });
    if (call === "POST /:id/http/sync") return this.sync(url.searchParams.get("snapshot")!, url.searchParams.get("head")!, body, json);
    if (call === "POST /:id/http/runs") return this.start(JSON.parse(body.toString()), json);
    if (call === "POST /:id/http/runs/:run/stop") {
      const { signal } = JSON.parse(body.toString()) as { signal: NodeJS.Signals };
      const { child } = this.runs.get(runId!)!;
      this.signals.push(signal);
      signalGroup(child, signal);
      return json(200, { run: { id: runId, state: "running" } });
    }
    if (call === "GET /:id/http/runs/:run") return this.read(this.runs.get(runId!)!, Number(url.searchParams.get("since")), res);
    if (call === "GET /:id/http/files") {
      const names = git(this.source, ["ls-files", "-co", "-z"]).split("\0").filter((name) => name && patternMatcher(url.searchParams.get("pattern")!)(name));
      return json(200, { files: names.map((name) => ({ path: name, size: statSync(path.join(this.source, name)).size, mode: statSync(path.join(this.source, name)).mode })) });
    }
    if (call === "GET /:id/http/file") return void res.end(readFileSync(path.join(this.source, url.searchParams.get("path")!)));
    json(404, { error: "not_found" });
  }

  private sync(snapshot: string, head: string, pack: Buffer, json: (status: number, value: unknown) => void): void {
    if (pack.length) {
      this.packObjects.push(pack.readUInt32BE(8));
      git(this.source, ["index-pack", "--stdin"], pack);
    }
    writeFileSync(path.join(this.source, ".git/shallow"), `${head}\n`);
    try {
      git(this.source, ["rev-list", "--objects", `${snapshot}^{tree}`, `${head}^{tree}`]);
    } catch {
      return json(409, { missing: true });
    }
    git(this.source, ["update-ref", "--no-deref", "HEAD", head]);
    git(this.source, ["read-tree", "--reset", "-u", snapshot]);
    git(this.source, ["clean", "-fdq"]);
    if (!this.snapshots.some((known) => known.commit === snapshot)) this.snapshots.push({ commit: snapshot, tree: "" });
    json(200, { snapshot });
  }

  private start(request: Record<string, unknown>, json: (status: number, value: unknown) => void): void {
    const id = request.operation_id as string;
    if (!this.runs.has(id)) {
      const child = spawn("sh", ["-c", request.command as string], {
        cwd: path.join(this.source, request.cwd as string),
        env: { PATH: process.env.PATH, ...(request.env as Record<string, string>) },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const run: FakeRun = { child, output: Buffer.alloc(0), state: "running", exitCode: null, signal: null, request, changed: new EventEmitter() };
      const add = (type: number) => (chunk: Buffer) => {
        run.output = Buffer.concat([run.output, encodeFrame(type, chunk)]);
        run.changed.emit("change");
      };
      child.stdout!.on("data", add(STDOUT_FRAME));
      child.stderr!.on("data", add(STDERR_FRAME));
      child.on("close", (code, signal) => {
        Object.assign(run, { state: "exited", exitCode: code, signal });
        run.changed.emit("change");
      });
      this.runs.set(id, run);
    }
    json(200, { run: { id, state: "running" } });
  }

  private async read(run: FakeRun, since: number, res: ServerResponse): Promise<void> {
    if (run.output.length <= since && run.state === "running") await once(run.changed, "change");
    const output = run.output.subarray(since);
    if (this.cutReads > 0 && output.length > 0) {
      this.cutReads -= 1;
      res.write(output.subarray(0, output.length - 2), () => res.destroy());
      return;
    }
    res.write(output);
    res.end(encodeFrame(STATUS_FRAME, Buffer.from(JSON.stringify({ state: run.state, exit_code: run.exitCode, signal: run.signal, next: since + output.length }))));
  }
}

async function startBox(t: TestContext): Promise<FakeBox> {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-fake-box-")));
  const box = new FakeBox(folder);
  const server = createServer((req, res) => {
    box.answer(req, res).catch((error: unknown) => res.writeHead(500).end(JSON.stringify({ message: String(error) })));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  box.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const run of box.runs.values()) if (run.state === "running") signalGroup(run.child, "SIGKILL");
    rmSync(folder, { recursive: true, force: true });
  });
  return box;
}

function worktree(t: TestContext, files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-run-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-q", "-b", "main"]);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "first"]);
  return root;
}

function start(box: { url: string }, cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, stdout?: Writable, killWaitMs = 20) {
  const text = { out: "", err: "" };
  const changed = new EventEmitter();
  const sink = (name: "out" | "err") =>
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        text[name] += chunk.toString();
        changed.emit("change");
        done();
      },
    });
  const signals = new EventEmitter();
  const exits: number[] = [];
  const clock = { now: systemClock.now, sleep: (ms: number, signal?: AbortSignal) => systemClock.sleep(ms === KILL_WAIT_MS ? killWaitMs : Math.min(ms, 20), signal) };
  const done = cmdRun(args, {
    loadConfig: async () => ({ apiKey: "msk_live_test", apiBase: box.url, ignoreEnv: true }),
    cwd,
    env,
    stdout: stdout ?? sink("out"),
    stderr: sink("err"),
    signals,
    clock,
    exit: (code) => exits.push(code),
  }).then(
    () => 0,
    (error: unknown) => {
      if (error instanceof CommandError && error.alreadyPrinted) return error.exitCode;
      throw error;
    },
  );
  const seen = async (part: string) => {
    while (!text.out.includes(part)) await once(changed, "change");
  };
  return { text, signals, exits, done, seen };
}

test("options are read before --, and everything after it is the command", () => {
  const parsed = parseRunArgs(["--size", "full", "--env", "CI", "--env=TOKEN", "--timeout", "60", "--wait=5", "--fetch", "dist/**", "--setup", "make deps", "--json", "--", "npm", "test", "--", "--json", "a b"]);
  assert.deepEqual(parsed, {
    help: false,
    command: "npm test -- --json 'a b'",
    slots: 4,
    machine: "linux",
    sizeGiven: true,
    setup: "make deps",
    env: ["CI", "TOKEN"],
    timeoutSeconds: 60,
    waitSeconds: 5,
    fetch: ["dist/**"],
    json: true,
  });
  const plain = parseRunArgs(["--", "npm test && echo ok"]);
  assert.deepEqual([plain.command, plain.slots, plain.setup, plain.timeoutSeconds, plain.waitSeconds], ["npm test && echo ok", 2, null, 3600, 1800]);
  assert.equal(parseRunArgs(["--no-setup", "--", "ls"]).setup, false);
  const nvidia = parseRunArgs(["--size", "nvidia", "--", "ls"]);
  assert.deepEqual([nvidia.slots, nvidia.machine, nvidia.sizeGiven], [2, "nvidia", true]);
  assert.throws(() => parseRunArgs(["--size", "huge", "--", "ls"]), /--size is large \(4 vCPU\), full \(8 vCPU\) or nvidia \(Windows with an NVIDIA L4, 4 vCPU\)/);
  for (const args of [[], ["--"], ["npm", "test"], ["--size", "huge", "--", "ls"], ["--env", "A=b", "--", "ls"], ["--timeout", "0", "--", "ls"], ["--timeout", "1.5", "--", "ls"], ["--fetch", "--", "ls"], ["--nope", "--", "ls"], ["--setup", "a", "--no-setup", "--", "ls"]]) {
    assert.throws(() => parseRunArgs(args), (error: unknown) => error instanceof CommandError && error.exitCode === 2, args.join(" "));
  }
});

test("a run sends the worktree, prints both streams and exits with the command's code", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { ".gitignore": "cache/\n", "app/a.txt": "old", "app/gone.txt": "x", ".env": "HEAD=1" });
  writeFileSync(path.join(root, "app/a.txt"), "edited");
  writeFileSync(path.join(root, "app/new.txt"), "new");
  writeFileSync(path.join(root, ".env"), "LOCAL_SECRET=1");
  writeFileSync(path.join(root, "server.key"), "LOCAL_KEY");
  rmSync(path.join(root, "app/gone.txt"));
  const status = git(root, ["status", "--porcelain"]);

  const run = start(box, path.join(root, "app"), ["--env", "GREETING", "--timeout", "9", "--", "cat a.txt new.txt; ls; cat ../.env; ls ..; echo \"$GREETING\" >&2; git status --porcelain; exit 7"], { GREETING: "it's me" });
  assert.equal(await run.done, 7);
  assert.equal(run.text.out, "editednewa.txt\nnew.txt\nHEAD=1app\nM  app/a.txt\nD  app/gone.txt\nA  app/new.txt\n");
  assert.match(run.text.err, /it's me\n/);
  assert.match(run.text.err, /mergestorm: \.env looks like a secret and differs from HEAD/);
  assert.match(run.text.err, /mergestorm: server\.key looks like a secret and is not in HEAD, so it was not sent/);
  assert.equal(git(root, ["status", "--porcelain"]), status);
  for (const file of ["app/a.txt", "app/new.txt", ".env", "server.key"]) {
    const object = git(root, ["hash-object", file]).trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", object], { cwd: root }).status, 0, file);
  }
  for (const secret of [".env", "server.key"]) {
    const blob = git(root, ["hash-object", secret]).trim();
    assert.equal(spawnSync("git", ["cat-file", "-e", blob], { cwd: box.source }).status === 0, false, secret);
  }
  const [{ request }] = [...box.runs.values()] as [FakeRun];
  assert.deepEqual([request.cwd, request.setup, request.timeout_seconds, request.env], ["app", null, 9, { GREETING: "it's me" }]);
  assert.match(String(box.requests[0]!.workspace_key), /^[0-9a-f]{64}$/);
  assert.equal(box.requests[0]!.label, path.basename(root));
});

test("the next run sends only what changed, says nothing, keeps ignored files and can go back", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { ".gitignore": "cache/\n", "a.txt": "one", "b.txt": "b", "c/d.txt": "d" });
  assert.equal(await start(box, root, ["--", "mkdir -p cache && echo kept > cache/x && echo stray > stray.txt"]).done, 0);
  writeFileSync(path.join(root, "a.txt"), "two");
  const second = start(box, root, ["--", "cat a.txt cache/x; ls"]);
  assert.equal(await second.done, 0);
  assert.equal(second.text.out, "twokept\na.txt\nb.txt\nc\ncache\n");
  assert.equal(second.text.err, "");
  assert.equal(box.packObjects.length, 2);
  assert.ok(box.packObjects[0]! > 4);
  assert.equal(box.packObjects[1], 4);
  writeFileSync(path.join(root, "a.txt"), "one");
  const back = start(box, root, ["--json", "--", "cat a.txt"]);
  assert.equal(await back.done, 0);
  assert.equal(back.text.out, "one");
  assert.equal(box.packObjects.length, 2);
  const summary = JSON.parse(back.text.err.trim().split("\n").at(-1)!) as Record<string, unknown>;
  assert.deepEqual([summary.box_id, summary.exit_code, summary.started, summary.bytes_sent], ["box1", 0, true, 0]);
  for (const key of ["waiting_seconds", "syncing_seconds", "running_seconds"]) assert.equal(typeof summary[key], "number");
});

test("a box whose old snapshot is gone gets a full pack", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "one", "b.txt": "b" });
  await start(box, root, ["--", "true"]).done;
  const { snapshots } = box;
  box.reset();
  box.snapshots = snapshots;
  writeFileSync(path.join(root, "a.txt"), "two");
  const run = start(box, root, ["--", "cat a.txt b.txt"]);
  assert.equal(await run.done, 0);
  assert.equal(run.text.out, "twob");
  assert.deepEqual(box.packObjects, [5, 4, 7]);
});

test("a dropped read neither loses nor repeats output", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  box.cutReads = 3;
  const run = start(box, root, ["--", "for i in 1 2 3 4 5 6; do echo line$i; sleep 0.05; done"]);
  assert.equal(await run.done, 0);
  assert.equal(run.text.out, "line1\nline2\nline3\nline4\nline5\nline6\n");
  assert.equal(box.cutReads, 0);
  assert.equal(box.runs.size, 1);
});

test("a stop during config loading prevents the first request and removes the signal listeners", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const run = start(box, root, ["--", "true"]);
    run.signals.emit(signal);
    assert.equal(await run.done, code);
    assert.match(run.text.err, /stopped before the command ran/);
    assert.deepEqual(run.signals.eventNames(), []);
  }
  assert.deepEqual(box.calls, []);
});

test("the status frame distinguishes a remote timeout from exit 124", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  for (const state of ["timed_out", "exited"]) {
    box.intercept = (call, res) => {
      if (call !== "GET /:id/http/runs/:run") return false;
      res.end(encodeFrame(STATUS_FRAME, Buffer.from(JSON.stringify({ state, exit_code: 124, signal: null, next: 0 }))));
      return true;
    };
    const run = start(box, root, ["--json", "--", "exit 124"]);
    assert.equal(await run.done, 124);
    const summary = JSON.parse(run.text.err.trim().split("\n").at(-1)!);
    assert.equal(summary.timed_out, state === "timed_out");
  }
});

test("the first Ctrl-C is passed on and the output goes on until the command ends", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const run = start(box, root, ["--", "trap 'echo cleaning; exit 5' INT; echo ready; while :; do sleep 0.05; done"]);
  await run.seen("ready");
  run.signals.emit("SIGINT");
  assert.equal(await run.done, 5);
  assert.equal(run.text.out, "ready\ncleaning\n");
  assert.deepEqual([box.signals, run.exits], [["SIGINT"], []]);
  const ended = start(box, root, ["--", "echo ready; exec sleep 30"]);
  await ended.seen("ready");
  ended.signals.emit("SIGTERM");
  assert.equal(await ended.done, 143);
});

test("the second Ctrl-C kills the command and exits at once with 130", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const run = start(box, root, ["--", "trap '' INT; echo ready; while :; do sleep 0.05; done"], {}, undefined, 60_000);
  await run.seen("ready");
  run.signals.emit("SIGINT");
  run.signals.emit("SIGINT");
  assert.equal(await run.done, 130);
  assert.deepEqual(run.exits, [130]);
  assert.equal(box.signals.at(-1), "SIGKILL");
  assert.equal(run.signals.listenerCount("SIGINT"), 0);
});

test("the second Ctrl-C kills a command whose start is still on its way", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const answer = box.answer.bind(box);
  let asked = () => {};
  const startAsked = new Promise<void>((resolve) => (asked = resolve));
  box.answer = async (req, res) => {
    if (req.method === "POST" && req.url!.endsWith("/http/runs")) {
      asked();
      await new Promise((resolve) => setTimeout(resolve, 300));
    } else if (req.url!.endsWith("/stop")) await new Promise((resolve) => setTimeout(resolve, 300));
    return answer(req, res);
  };
  const run = start(box, root, ["--", "trap '' INT; while :; do sleep 0.05; done"], {}, undefined, 60_000);
  await startAsked;
  run.signals.emit("SIGINT");
  run.signals.emit("SIGINT");
  assert.equal(await run.done, 130);
  const [{ child }] = [...box.runs.values()];
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  assert.equal(child.signalCode, "SIGKILL");
});

test("a reader that closes the output early stops the command", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const closed = new Writable({ write: (_chunk, _encoding, done) => done(new Error("EPIPE")) });
  const run = start(box, root, ["--", "echo ready; exec sleep 30"], {}, closed);
  assert.equal(await run.done, 141);
  assert.deepEqual(box.signals, ["SIGTERM"]);
});

test("Ctrl-C while waiting for a machine stops asking and leaves the box to other runs of the worktree", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  box.boxFields = { state: "waiting", waiting_for: "slot" };
  const run = start(box, root, ["--", "true"]);
  while (!run.text.err.includes("waiting for a free machine")) await new Promise((resolve) => setTimeout(resolve, 5));
  run.signals.emit("SIGINT");
  assert.equal(await run.done, 130);
  assert.equal(box.calls.includes("POST /:id/stop"), false);
  assert.match(run.text.err, /stopped before the command ran/);
  assert.equal(box.runs.size, 0);
});

test("admission retries only the request and starts the command exactly once", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const errors = ["too_many_boxes", "box_queue_full"];
  box.intercept = (call, res) => {
    if (call !== "POST /" || !errors.length) return false;
    res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: errors.shift() }));
    return true;
  };
  const run = start(box, root, ["--", "cat a.txt"]);
  assert.equal(await run.done, 0);
  assert.equal(run.text.out, "a");
  assert.match(run.text.err, /waiting for space in the machine queue/);
  assert.equal(box.calls.filter(call => call === "POST /").length, 3);
  assert.equal(box.calls.filter(call => call === "POST /:id/http/runs").length, 1);
});

test("Ctrl-C while the queue is full stops before the command starts", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  box.intercept = (_call, res) => {
    res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: "box_queue_full" }));
    return true;
  };
  const run = start(box, root, ["--wait", "5", "--", "true"]);
  while (!run.text.err.includes("waiting for space")) {
    if (await Promise.race([run.done.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5))])) break;
  }
  run.signals.emit("SIGINT");
  assert.equal(await run.done, 130);
  assert.match(run.text.err, /stopped before the command ran/);
  assert.ok(box.calls.every(call => call === "POST /"));
});

test("without a machine the command does not run anywhere and the exit is 75", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const command = ["--", `touch ${path.join(root, "ran-here")}`];
  box.boxFields = { state: "waiting", waiting_for: "server" };
  const late = start(box, root, ["--wait", "0", ...command]);
  assert.equal(await late.done, 75);
  assert.match(late.text.err, /No machine was free within 0 seconds[\s\S]*the command did not run/);
  assert.equal(box.calls.includes("POST /:id/stop"), false);

  box.boxFields = { state: "ended", end_reason: "server_lost" };
  const ended = start(box, root, ["--json", ...command]);
  assert.equal(await ended.done, 75);
  assert.match(ended.text.err, /server_lost/);
  assert.equal((JSON.parse(ended.text.err.trim().split("\n").at(-1)!) as { started: boolean }).started, false);

  box.intercept = (_call, res) => {
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "boxes_not_available" }));
    return true;
  };
  const refused = start(box, root, command);
  assert.equal(await refused.done, 75);
  assert.match(refused.text.err, /paid plan, a paid-plan trial or a minute pack, and the account owner's key[\s\S]*the command did not run/);

  box.intercept = (_call, res) => {
    const message = "This account can have 2 Mergestorm machines at once, and every place is taken.";
    res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: "too_many_boxes", message }));
    return true;
  };
  const full = start(box, root, ["--wait", "0", ...command]);
  assert.equal(await full.done, 75);
  assert.match(full.text.err, /No machine was free within 0 seconds[\s\S]*the command did not run/);
  assert.equal(existsSync(path.join(root, "ran-here")), false);
  assert.equal(box.runs.size, 0);
});

test("a box that ended before the start is replaced once, and one lost during the run is not", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const gone = (res: ServerResponse) => {
    res.writeHead(410, { "content-type": "application/json" }).end(JSON.stringify({ error: "box_ended", message: "It is over." }));
    return true;
  };
  box.intercept = (call, res) => {
    if (call !== "GET /:id/http/state" || box.boxes > 1) return false;
    box.boxes += 1;
    return gone(res);
  };
  const replaced = start(box, root, ["--", "cat a.txt"]);
  assert.equal(await replaced.done, 0);
  assert.equal(replaced.text.out, "a");
  assert.equal(box.requests.length, 2);

  box.intercept = (call, res) => call === "GET /:id/http/state" && gone(res);
  const twice = start(box, root, ["--", "true"]);
  assert.equal(await twice.done, 75);
  assert.equal(box.requests.length, 4);

  box.boxFields = { end_reason: "server_lost" };
  box.intercept = (call, res) => call === "GET /:id/http/runs/:run" && gone(res);
  const lost = start(box, root, ["--", "true"]);
  assert.equal(await lost.done, 75);
  assert.equal(box.requests.length, 5);
  assert.match(lost.text.err, /the box was lost while the command ran \(server_lost\)[\s\S]*the state of the command is unknown/);

  box.boxFields = { end_reason: "silent" };
  const silent = start(box, root, ["--", "true"]);
  assert.equal(await silent.done, 75);
  assert.equal(box.requests.length, 6);
  assert.match(silent.text.err, /stopped answering[^\n]*its machine was fine[^\n]*used all the memory[\s\S]*the state of the command is unknown/);

  box.intercept = (call, res) => call === "POST /:id/http/runs" && gone(res);
  const unclear = start(box, root, ["--", "true"]);
  assert.equal(await unclear.done, 75);
  assert.equal(box.requests.length, 7);
  assert.match(unclear.text.err, /unknown/);
});

test("a command killed by the end of its machine names the reason, and any other kill keeps 137", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const killed = ["--json", "--", "echo began; kill -9 $$"];
  const asked = () => box.calls.filter((call) => call === "GET /:id").length;

  box.boxFields = { end_reason: "stopped" };
  const stopped = start(box, root, killed);
  assert.equal(await stopped.done, 75);
  assert.equal(stopped.text.out, "began\n");
  assert.match(stopped.text.err, /`mergestorm box stop` ended this machine while the command ran[\s\S]*the state of the command is unknown/);
  assert.equal(asked(), 1);

  const fetched = start(box, root, ["--fetch", "made.txt", "--", "echo made > made.txt; kill -9 $$"]);
  assert.equal(await fetched.done, 75);
  assert.equal(readFileSync(path.join(root, "made.txt"), "utf8"), "made\n");
  assert.match(fetched.text.err, /brought back 1 file[\s\S]*`mergestorm box stop` ended this machine/);

  box.boxFields = { end_reason: "max_age" };
  const aged = start(box, root, killed);
  assert.equal(await aged.done, 75);
  assert.match(aged.text.err, /the box was lost while the command ran \(max_age\)/);

  box.boxFields = {};
  const alone = start(box, root, killed);
  assert.equal(await alone.done, 137);
  assert.doesNotMatch(alone.text.err, /unknown/);

  box.boxFields = { end_reason: "stopped" };
  box.intercept = (call, res) => call === "GET /:id" && Boolean(res.writeHead(500).end());
  const unanswered = start(box, root, killed);
  assert.equal(await unanswered.done, 137);

  box.intercept = () => false;
  const before = asked();
  const other = start(box, root, ["--", "exit 1"]);
  assert.equal(await other.done, 1);
  const interrupted = start(box, root, ["--", "trap 'kill -9 $$' INT; echo ready; while :; do sleep 0.05; done"]);
  await interrupted.seen("ready");
  interrupted.signals.emit("SIGINT");
  assert.equal(await interrupted.done, 137);
  assert.equal(asked(), before);
});

test("a start whose answer was lost is repeated as the same run", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  let dropped = 0;
  const answer = box.answer.bind(box);
  box.answer = async (req, res) => {
    if (req.method === "POST" && req.url!.endsWith("/http/runs") && dropped === 0) {
      dropped += 1;
      const end = res.end.bind(res);
      res.end = (() => {
        res.end = end;
        res.destroy();
        return res;
      }) as typeof res.end;
    }
    await answer(req, res);
  };
  const run = start(box, root, ["--", "echo once"]);
  assert.equal(await run.done, 0);
  assert.equal(run.text.out, "once\n");
  assert.equal(box.calls.filter((call) => call === "POST /:id/http/runs").length, 2);
  assert.equal(box.runs.size, 1);
});

test("--fetch brings matching files back whatever the exit code, relative to the current folder", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "app/a.txt": "a" });
  const run = start(box, path.join(root, "app"), ["--fetch", "dist/**", "--fetch", "nothing", "--", "mkdir dist; echo built > dist/out.js; echo other > other.txt; exit 3"]);
  assert.equal(await run.done, 3);
  assert.equal(readFileSync(path.join(root, "app/dist/out.js"), "utf8"), "built\n");
  assert.equal(existsSync(path.join(root, "app/other.txt")), false);
  assert.match(run.text.err, /brought back 1 file/);
  assert.match(run.text.err, /no file in the box matches app\/nothing \(for a folder: app\/nothing\/\*\*\)/);

  box.intercept = (call, res) => {
    if (call !== "GET /:id/http/files") return false;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ files: [{ path: "../evil", size: 1, mode: 33188 }] }));
    return true;
  };
  const evil = start(box, root, ["--fetch", "**", "--", "true"]);
  assert.equal(await evil.done, 75);
  assert.match(evil.text.err, /did not bring back "\.\.\/evil": its path leaves the worktree/);
  assert.equal(existsSync(path.join(root, "../evil")), false);
});

test("wrong input is refused before anything is asked of the server", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  for (const args of [["--env", "NOT_SET_HERE", "--", "ls"], ["--fetch", "../x", "--", "ls"]]) {
    await assert.rejects(start(box, root, args).done, (error: unknown) => error instanceof CommandError && error.exitCode === 2);
  }
  const plain = realpathSync(mkdtempSync(path.join(tmpdir(), "mg-plain-")));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  const outside = start(box, plain, ["--", "ls"]);
  assert.equal(await outside.done, 75);
  assert.match(outside.text.err, /not inside a git worktree[\s\S]*the command did not run/);
  assert.deepEqual(box.calls, []);
});

test("a box of another size is named only when a size was asked for", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const asked = start(box, root, ["--size", "full", "--", "true"]);
  assert.equal(await asked.done, 0);
  assert.equal(box.requests[0]!.size, 4);
  assert.match(asked.text.err, /already runs with 4 vCPU/);
  box.boxFields = { size: 4 };
  const silent = start(box, root, ["--", "true"]);
  await silent.done;
  assert.equal(silent.text.err, "");
});

test("a worktree has a Linux box and an NVIDIA box, each with its own key", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  assert.equal(await start(box, root, ["--", "true"]).done, 0);
  box.boxFields = { machine: "nvidia" };
  const nvidia = start(box, root, ["--size", "nvidia", "--", "cat a.txt"]);
  assert.equal(await nvidia.done, 0);
  assert.deepEqual([nvidia.text.out, nvidia.text.err], ["a", ""]);
  const [linux, card] = box.requests as [Record<string, unknown>, Record<string, unknown>];
  assert.deepEqual(Object.keys(linux).sort(), ["label", "size", "workspace_key"]);
  assert.deepEqual([card.size, card.machine, card.label], [2, "nvidia", linux.label]);
  assert.match(String(card.workspace_key), /^[0-9a-f]{64}$/);
  assert.notEqual(card.workspace_key, linux.workspace_key);
});

test("a server or an account without NVIDIA machines runs nothing", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const older = start(box, root, ["--size", "nvidia", "--", "touch ran-here"]);
  assert.equal(await older.done, 75);
  assert.match(older.text.err, /The server has no NVIDIA machines yet[\s\S]*the command did not run/);
  assert.deepEqual(box.calls, ["POST /", "POST /:id/stop"]);
  box.intercept = (_call, res) => {
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "nvidia_not_available" }));
    return true;
  };
  const refused = start(box, root, ["--size", "nvidia", "--", "touch ran-here"]);
  assert.equal(await refused.done, 75);
  assert.match(refused.text.err, /Machines with an NVIDIA card are not available on this account\.[\s\S]*the command did not run/);
  assert.equal(box.runs.size, 0);
});

test("the installed command passes on a real Ctrl-C and exits with the command's code", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), cli, "run", "--", "trap 'echo cleaning; exit 5' INT; echo ready; while :; do sleep 0.05; done"], {
    cwd: root,
    env: { ...process.env, MERGESTORM_API_KEY: "msk_live_test", MERGESTORM_API_URL: box.url },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  child.stdout.on("data", (chunk: Buffer) => {
    if (!out && chunk.toString().includes("ready")) child.kill("SIGINT");
    out += chunk.toString();
  });
  const [code] = (await once(child, "close")) as [number | null];
  assert.equal(code, 5, err);
  assert.equal(out, "ready\ncleaning\n");
  assert.equal(err, "");
});

function runThatNeverHearsBack(root: string, api: string, flags: string[] = [], temp = tmpdir()) {
  const script = `
    import { cmdRun } from ${JSON.stringify(new URL("./run.ts", import.meta.url).href)};
    const never = () => new Promise(() => {});
    const box = { id: "box1", workspace_key: "k", label: "l", size: 2, state: "running", waiting_for: null, requested_at: "", end_reason: null };
    const base = { request: async () => box, get: async () => box, state: async () => ({ snapshots: [], runs: [] }), sync: async () => {}, startRun: never, stopRun: never };
    cmdRun(${JSON.stringify([...flags, "--", "true"])}, { loadConfig: async () => ({}), createApi: () => ({ ...base, ${api} }) }).catch((error) => {
      process.exitCode = error.exitCode ?? 1;
    });
  `;
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], { cwd: root, encoding: "utf8", env: { ...process.env, TMPDIR: temp } });
}

test("forced exit and a stalled request release the pending snapshot without waiting for the server", (t) => {
  const root = worktree(t, { "a.txt": "a" });
  writeFileSync(path.join(root, "local.txt"), "unsent content");
  const temp = mkdtempSync(path.join(tmpdir(), "mg-shutdown-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const [request, code] of [
    ["never", 75],
    ['() => { process.emit("SIGINT"); process.emit("SIGINT"); return never(); }', 130],
  ] as const) {
    const result = runThatNeverHearsBack(root, `request: ${request}`, [], temp);
    assert.equal(result.status, code, result.stderr);
    assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("mergestorm-run-")), []);
  }
});

test("a run whose process has nothing left to wait for exits with 75, never 0", (t) => {
  const root = worktree(t, { "a.txt": "a" });
  const waiting = runThatNeverHearsBack(root, `request: async () => ({ ...box, state: "waiting", waiting_for: "slot" }), get: never`);
  assert.equal(waiting.status, 75, waiting.stderr);
  assert.match(waiting.stderr, /waiting for a free machine\nmergestorm: this run stopped before it had a result\nmergestorm: the command did not run\n$/);

  const started = runThatNeverHearsBack(root, "", ["--json"]);
  assert.equal(started.status, 75, started.stderr);
  assert.match(started.stderr, /mergestorm: the state of the command is unknown\n/);
  const summary = JSON.parse(started.stderr.trim().split("\n").at(-1)!) as { exit_code: number; started: boolean };
  assert.deepEqual([summary.exit_code, summary.started], [75, true]);
});

test("a finished run leaves no exit guard behind", async (t) => {
  const box = await startBox(t);
  const root = worktree(t, { "a.txt": "a" });
  const before = process.listenerCount("beforeExit");
  assert.equal(await start(box, root, ["--", "true"]).done, 0);
  assert.equal(await start(box, root, ["--", "exit 3"]).done, 3);
  assert.equal(process.listenerCount("beforeExit"), before);
});
