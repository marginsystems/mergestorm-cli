import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { BoxApiError, createBoxApi, type BoxApi, type BoxMachine, type BoxSlots, type SetupChoice } from "../boxes/box-api.js";
import { fetchFiles, snapshotFiles, type SnapshotFiles } from "../boxes/fetch-files.js";
import { patternFromRoot } from "../boxes/file-pattern.js";
import { OutputClosedError, exitCodeOf, followRun, runTimedOut } from "../boxes/follow-run.js";
import { getBox } from "../boxes/get-box.js";
import { Interrupts, SIGNAL_EXIT, type SignalSource } from "../boxes/interrupts.js";
import { systemClock, withRetry, type Clock } from "../boxes/retry.js";
import { shellCommand } from "../boxes/shell-command.js";
import { findWorktree, takeSnapshot, type Snapshot } from "../boxes/snapshot.js";
import { syncSource } from "../boxes/sync.js";
import { boxKey, workspaceLabel } from "../boxes/workspace.js";
import { loadConfig, type Config } from "../config.js";
import { CommandError, NO_BOX_RESULT_EXIT, REVIEW_EXIT, plainServerText } from "../errors.js";
import { rejectOnAbort } from "../limited-fetch.js";

export const RUN_USAGE = [
  "mergestorm run [options] -- <command>  Run tests or builds on Mergestorm Cloud",
  "  Linux requires an active paid plan, a paid-plan trial or a minute pack from $5, and the owner's key. NVIDIA access is restricted.",
  "  Linux uses 2 Surge minutes per billed minute (full uses 4). The initial hold is 20 or 40 Surge minutes.",
  "  Setup counts. Queue time is free. Unused holds are released. See https://mergestorm.ai/docs#mergestorm-cloud",
  "  Sends uncommitted changes. Git-ignored untracked files stay local. Tracked files can upload even when ignored.",
  "  Recognized secret files use the HEAD version. Check the checkout and committed files for secrets first.",
  "  Prints the command's output as it arrives and exits with its exit code; one machine per worktree. Stop it with mergestorm box stop when the work is done, unless another session still uses this worktree; it ends 2 minutes after its last use (6 for nvidia)",
  "  [--size large|full|nvidia] 4 vCPU (default), 8 vCPU, or Windows with an NVIDIA L4 and 4 vCPU  [--timeout <seconds>] (default 3600)  [--wait <seconds>] for a machine (default 1800)",
  "  [--setup <command>] replaces the automatic dependency install, [--no-setup] skips it",
  "  [--env NAME]… passes this variable's local value",
  "  [--fetch <pattern>]… brings back files the command wrote, relative to this folder; * ? and ** (dist/**)",
  "  [--json] prints a summary as the last line of stderr, so stdout stays the command's own",
  "  Exits 75 when the command did not run or its result is unknown, 124 on --timeout; it never runs the command on this computer",
];

export const BOX_SIZES = {
  large: { slots: 2, machine: "linux" },
  full: { slots: 4, machine: "linux" },
  nvidia: { slots: 2, machine: "nvidia" },
} as const satisfies Record<string, { slots: BoxSlots; machine: BoxMachine }>;
const VCPUS_PER_SLOT = 2;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const KILL_WAIT_MS = 2000;
const CLOSED_OUTPUT_EXIT = 141;
const KILLED_EXIT = 137;
const NAMED_FILES = 5;

export type RunOptions = {
  command: string;
  slots: BoxSlots;
  machine: BoxMachine;
  sizeGiven: boolean;
  setup: SetupChoice;
  env: string[];
  timeoutSeconds: number;
  waitSeconds: number;
  fetch: string[];
};

export type ParsedRunArgs = RunOptions & { help: boolean; json: boolean };

export function runOptions(command: string): RunOptions {
  return { command, ...BOX_SIZES.large, sizeGiven: false, setup: null, env: [], timeoutSeconds: 3600, waitSeconds: 1800, fetch: [] };
}

function isBoxSize(name: string): name is keyof typeof BOX_SIZES {
  return Object.hasOwn(BOX_SIZES, name);
}

function usage(message: string): CommandError {
  return new CommandError(`${message}\nusage: ${RUN_USAGE.join("\n")}`, REVIEW_EXIT.usage, "usage");
}

function seconds(flag: string, raw: string, least: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < least) throw usage(`${flag} needs a whole number of seconds, ${least} or more`);
  return value;
}

export function parseRunArgs(args: string[]): ParsedRunArgs {
  const split = args.indexOf("--");
  const flags = split < 0 ? args : args.slice(0, split);
  const words = split < 0 ? [] : args.slice(split + 1);
  const parsed: ParsedRunArgs = { ...runOptions(shellCommand(words.length ? words : [""])), help: false, json: false };
  let setupFlags = 0;
  for (let i = 0; i < flags.length; i += 1) {
    const [flag = "", inline] = flags[i]!.startsWith("--") && flags[i]!.includes("=") ? [flags[i]!.slice(0, flags[i]!.indexOf("=")), flags[i]!.slice(flags[i]!.indexOf("=") + 1)] : [flags[i]!];
    const value = (): string => {
      const raw = inline ?? flags[++i];
      if (raw === undefined || raw === "" || (inline === undefined && raw.startsWith("--"))) throw usage(`${flag} needs a value`);
      return raw;
    };
    if (flag === "--size") {
      const size = value();
      if (!isBoxSize(size)) throw usage("--size is large (4 vCPU), full (8 vCPU) or nvidia (Windows with an NVIDIA L4, 4 vCPU)");
      Object.assign(parsed, BOX_SIZES[size], { sizeGiven: true });
    } else if (flag === "--setup") {
      parsed.setup = value();
      setupFlags += 1;
    } else if (flag === "--env") {
      const name = value();
      if (!ENV_NAME.test(name)) throw usage("--env takes the name of a variable and sends its local value");
      parsed.env.push(name);
    } else if (flag === "--timeout") parsed.timeoutSeconds = seconds(flag, value(), 1);
    else if (flag === "--wait") parsed.waitSeconds = seconds(flag, value(), 0);
    else if (flag === "--fetch") parsed.fetch.push(value());
    else if (inline !== undefined) throw usage(`unknown option ${flag}=`);
    else if (flag === "--no-setup") {
      parsed.setup = false;
      setupFlags += 1;
    } else if (flag === "--json") parsed.json = true;
    else if (flag === "--help" || flag === "-h") parsed.help = true;
    else if (flag.startsWith("-")) throw usage(`unknown option ${flag}`);
    else throw usage(`put the command after --, for example: mergestorm run -- ${shellCommand(flags.slice(i))}`);
  }
  if (setupFlags > 1) throw usage("pass --setup or --no-setup once");
  if (!parsed.help && !parsed.command.trim()) throw usage("name the command to run after --");
  return parsed;
}

export type RunProgress = {
  boxId: string | null;
  releaseSnapshot?: () => Promise<void>;
  started: boolean;
  starting: Promise<unknown>;
  commandExit: number | null;
  timedOut?: boolean;
  failure: string | null;
  waitingSeconds: number;
  syncingSeconds: number;
  runningSeconds: number;
  bytesSent: number;
};

class BoxEndedDuringRunError extends Error {
  constructor(readonly reason: string) {
    super(goneText(reason));
    this.name = "BoxEndedDuringRunError";
  }
}

export function newRunProgress(): RunProgress {
  return { boxId: null, started: false, starting: Promise.resolve(), commandExit: null, failure: null, waitingSeconds: 0, syncingSeconds: 0, runningSeconds: 0, bytesSent: 0 };
}

export type RunOnBoxDeps = {
  loadConfig?: () => Promise<Config>;
  createApi?: (cfg: Config) => BoxApi;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: Writable;
  stderr: Writable;
  signals: SignalSource;
  clock?: Clock;
  say: (line: string) => void;
  progress: RunProgress;
};

export type RunDeps = Partial<Omit<RunOnBoxDeps, "say" | "progress">> & { exit?: (code: number) => void };

export type RunOnBoxResult = { exitCode: number; abandoned: boolean };

type Session = {
  parsed: RunOptions;
  api: BoxApi;
  clock: Clock;
  interrupts: Interrupts;
  progress: RunProgress;
  operationId: string;
  stdout: Writable;
  stderr: Writable;
  say: (line: string) => void;
};

function localValues(names: string[], env: NodeJS.ProcessEnv): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value === undefined) throw usage(`--env ${name}: ${name} is not set here`);
    values[name] = value;
  }
  return values;
}

function rootPatterns(patterns: string[], prefix: string): string[] {
  return patterns.map((pattern) => {
    const fromRoot = patternFromRoot(pattern, prefix);
    if (fromRoot === null) throw usage(`--fetch ${pattern}: a pattern is a relative path inside the worktree`);
    return fromRoot;
  });
}

function someOf(names: string[]): string {
  const more = names.length - NAMED_FILES;
  return names.slice(0, NAMED_FILES).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

function warnAboutSnapshot(snapshot: Snapshot, say: Session["say"]): void {
  for (const secret of snapshot.withheld) {
    say(
      secret.reason === "left_out"
        ? `${secret.path} looks like a secret and is not in HEAD, so it was not sent`
        : `${secret.path} looks like a secret and differs from HEAD: the box gets the HEAD version, your local edit was not sent`,
    );
  }
  if (snapshot.submodules.length) say(`submodules are not sent: ${someOf(snapshot.submodules)}`);
  if (snapshot.lfsFiles.length) say(`Git LFS content is not sent, the box gets the pointer files: ${someOf(snapshot.lfsFiles)}`);
}

async function timed<T>(clock: Clock, add: (secondsTaken: number) => void, work: () => Promise<T>): Promise<T> {
  const startedAt = clock.now();
  try {
    return await work();
  } finally {
    add((clock.now() - startedAt) / 1000);
  }
}

async function within(clock: Clock, ms: number, work: Promise<unknown>): Promise<void> {
  const done = new AbortController();
  await Promise.race([work.catch(() => {}), clock.sleep(ms, done.signal).catch(() => {})]);
  done.abort();
}

async function prepareBox(session: Session, snapshot: Snapshot): Promise<string> {
  const { parsed, api, clock, interrupts, progress, say } = session;
  const signal = interrupts.beforeRunSignal;
  const { machine } = parsed;
  const workspace = {
    workspace_key: await boxKey(snapshot.root, machine),
    label: await workspaceLabel(snapshot.root),
    size: parsed.slots,
    ...(machine === "linux" ? {} : { machine }),
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const box = await timed(clock, (taken) => (progress.waitingSeconds += taken), () =>
        getBox({
          api,
          workspace,
          waitSeconds: parsed.waitSeconds,
          clock,
          signal,
          say,
          onBox: (seen) => {
            progress.boxId = seen.id;
          },
        }),
      );
      if (parsed.sizeGiven && box.size !== parsed.slots) {
        say(`this worktree's box already runs with ${box.size * VCPUS_PER_SLOT} vCPU; \`mergestorm box stop\` ends it so the next run can have ${parsed.slots * VCPUS_PER_SLOT}`);
      }
      progress.bytesSent += await timed(clock, (taken) => (progress.syncingSeconds += taken), () =>
        syncSource({ api, boxId: box.id, source: snapshot, clock, signal, say }),
      );
      return box.id;
    } catch (error) {
      const boxWentAway = error instanceof BoxApiError && error.status === 410;
      if (!boxWentAway || attempt > 1) throw error;
      say("the box ended, getting a new one");
    }
  }
}

async function runInBox(session: Session, boxId: string, request: { cwd: string; env: Record<string, string> }): Promise<number> {
  const { parsed, api, clock, interrupts, progress, operationId } = session;
  const signal = interrupts.signal;
  interrupts.beginRun();
  progress.started = true;
  let requests = 0;
  try {
    const start = withRetry(
      () => {
        requests += 1;
        return api.startRun(
          boxId,
          { operation_id: operationId, command: parsed.command, cwd: request.cwd, env: request.env, setup: parsed.setup, timeout_seconds: parsed.timeoutSeconds },
          signal,
        );
      },
      { clock, signal },
    );
    progress.starting = start.catch(() => {});
    await start;
  } catch (error) {
    const refused = error instanceof BoxApiError && error.status >= 400 && error.status < 500 && error.status !== 410;
    if (refused && requests === 1) progress.started = false;
    throw error;
  }
  interrupts.forwardTo((stopSignal) => {
    void withRetry(() => api.stopRun(boxId, operationId, stopSignal, signal), { clock, signal }).catch(() => {});
  });
  try {
    const status = await followRun({ api, boxId, runId: operationId, stdout: session.stdout, stderr: session.stderr, clock, signal });
    progress.timedOut = runTimedOut(status);
    return exitCodeOf(status);
  } catch (error) {
    if (error instanceof OutputClosedError) await api.stopRun(boxId, operationId, "SIGTERM", signal).catch(() => {});
    throw error;
  } finally {
    interrupts.endRun();
  }
}

async function endReasonAfter(exitCode: number, session: Session, boxId: string): Promise<string | null> {
  const { api, interrupts } = session;
  if (exitCode !== KILLED_EXIT || interrupts.first) return null;
  const box = await api.get(boxId, 0, interrupts.signal).catch(() => null);
  return box?.end_reason || null;
}

async function bringFilesBack(session: Session, boxId: string, snapshot: Snapshot, patterns: string[], sent: SnapshotFiles): Promise<boolean> {
  const { api, clock, interrupts, say } = session;
  const keepLocal = new Set(snapshot.withheld.map((secret) => secret.path));
  try {
    const result = await fetchFiles({ api, boxId, root: snapshot.root, sent, patterns, keepLocal, clock, signal: interrupts.signal });
    for (const pattern of result.emptyPatterns) say(`no file in the box matches ${pattern}${/[*?]/.test(pattern) ? "" : ` (for a folder: ${pattern}/**)`}`);
    if (result.keptSecrets.length) say(`kept your own ${someOf(result.keptSecrets)}`);
    if (result.written) say(`brought back ${result.written} ${result.written === 1 ? "file" : "files"}`);
    for (const failure of result.failed.slice(0, NAMED_FILES)) say(`did not bring back ${JSON.stringify(failure.path)}: ${failure.reason}`);
    if (result.failed.length > NAMED_FILES) say(`did not bring back ${result.failed.length - NAMED_FILES} more files`);
    return result.failed.length === 0;
  } catch (error) {
    if (interrupts.signal.aborted) say("stopped before every file came back");
    else say(`could not bring the files back: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function execute(session: Session, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const { parsed, clock, interrupts, progress, say } = session;
  const values = localValues(parsed.env, env);
  const worktree = await findWorktree(cwd, interrupts.beforeRunSignal);
  const patterns = rootPatterns(parsed.fetch, worktree.prefix);
  interrupts.beforeRunSignal.throwIfAborted();
  const pending = timed(clock, (taken) => (progress.syncingSeconds += taken), () => takeSnapshot(worktree.root, interrupts.beforeRunSignal));
  progress.releaseSnapshot = () => pending.then((source) => source.dispose(), () => {});
  let snapshot: Snapshot;
  let boxId: string;
  let sent: SnapshotFiles | undefined;
  try {
    snapshot = await pending;
    warnAboutSnapshot(snapshot, say);
    boxId = await prepareBox(session, snapshot);
    if (patterns.length) sent = await snapshotFiles(snapshot.root, snapshot.tree, interrupts.beforeRunSignal, snapshot.objectDirectory, patterns);
  } finally {
    await progress.releaseSnapshot();
    delete progress.releaseSnapshot;
  }
  const exitCode = await timed(clock, (taken) => (progress.runningSeconds += taken), () => runInBox(session, boxId, { cwd: worktree.prefix, env: values }));
  const endReason = await endReasonAfter(exitCode, session, boxId);
  if (endReason === null) progress.commandExit = exitCode;
  const everyFileCameBack = !sent || (await bringFilesBack(session, boxId, snapshot, patterns, sent));
  if (endReason !== null) throw new BoxEndedDuringRunError(endReason);
  if (everyFileCameBack || exitCode !== 0) return exitCode;
  if (interrupts.first) return SIGNAL_EXIT[interrupts.first];
  say(`the command itself exited with 0; exiting with ${NO_BOX_RESULT_EXIT} because not every file came back`);
  return NO_BOX_RESULT_EXIT;
}

export function boxFailureText(error: unknown): string {
  if (error instanceof BoxApiError && error.code === "boxes_not_available") return "Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing.";
  if (error instanceof BoxApiError && error.code === "nvidia_not_available") return "Machines with an NVIDIA card are not available on this account.";
  return error instanceof Error ? error.message : String(error);
}

function goneText(reason: string | null): string {
  if (reason === "stopped") {
    return "`mergestorm box stop` ended this machine while the command ran, so the command was cut off. Run it again to get a new machine";
  }
  if (reason === "silent") {
    return "the box stopped answering while the command ran, but its machine was fine. Most often the command used all the memory";
  }
  return `the box was lost while the command ran${reason ? ` (${reason})` : ""}`;
}

async function explainFailure(session: Session, error: unknown): Promise<number> {
  const { api, interrupts, progress, say } = session;
  const explain = (reason: string) => {
    progress.failure = reason;
    say(reason);
  };
  if (interrupts.signal.aborted) return SIGNAL_EXIT.SIGINT;
  if (error instanceof OutputClosedError) {
    progress.failure = error.message;
    return CLOSED_OUTPUT_EXIT;
  }
  if (!progress.started && interrupts.first) {
    explain("stopped before the command ran");
    return SIGNAL_EXIT[interrupts.first];
  }
  if (!progress.started) {
    explain(boxFailureText(error));
    say("the command did not run");
    return NO_BOX_RESULT_EXIT;
  }
  if (error instanceof BoxEndedDuringRunError) {
    explain(error.message);
    say("the state of the command is unknown");
    return NO_BOX_RESULT_EXIT;
  }
  const boxIsGone = error instanceof BoxApiError && [404, 409, 410].includes(error.status);
  if (boxIsGone) {
    const ended = await api.get(progress.boxId!, 0, interrupts.signal).catch(() => null);
    explain(goneText(ended?.end_reason ?? null));
  } else explain(boxFailureText(error));
  say("the state of the command is unknown");
  return NO_BOX_RESULT_EXIT;
}

function summaryLine(progress: RunProgress, exitCode: number): string {
  const rounded = (value: number) => Math.round(value * 10) / 10;
  return JSON.stringify({
    box_id: progress.boxId,
    exit_code: exitCode,
    timed_out: progress.timedOut === true,
    started: progress.started,
    waiting_seconds: rounded(progress.waitingSeconds),
    syncing_seconds: rounded(progress.syncingSeconds),
    running_seconds: rounded(progress.runningSeconds),
    bytes_sent: progress.bytesSent,
  });
}

async function killNow(session: Session): Promise<void> {
  const { api, clock, interrupts, progress, operationId } = session;
  if (progress.started && progress.boxId) {
    const boxId = progress.boxId;
    await within(clock, KILL_WAIT_MS, progress.starting.then(() => api.stopRun(boxId, operationId, "SIGKILL")));
  }
  interrupts.abandon();
  await progress.releaseSnapshot?.().catch((error) => session.say(boxFailureText(error)));
}

export async function runOnBox(options: RunOptions, deps: RunOnBoxDeps): Promise<RunOnBoxResult> {
  const { stdout, stderr, say, progress } = deps;
  for (const stream of [stdout, stderr]) stream.on("error", () => {});
  const interrupts = new Interrupts(deps.signals);
  try {
    let api: BoxApi;
    try {
      const config = await rejectOnAbort(interrupts.beforeRunSignal, (deps.loadConfig ?? loadConfig)());
      interrupts.beforeRunSignal.throwIfAborted();
      api = (deps.createApi ?? createBoxApi)(config);
    } catch (error) {
      if (interrupts.first) {
        progress.failure = "stopped before the command ran";
        say(progress.failure);
        return { exitCode: SIGNAL_EXIT[interrupts.first], abandoned: false };
      }
      progress.failure = boxFailureText(error);
      say(progress.failure);
      say("the command did not run");
      return { exitCode: NO_BOX_RESULT_EXIT, abandoned: false };
    }
    const session: Session = { parsed: options, api, clock: deps.clock ?? systemClock, interrupts, progress, operationId: randomUUID(), stdout, stderr, say };
    const finished = execute(session, deps.cwd, deps.env).catch((error: unknown) => {
      if (error instanceof CommandError && error.code === "usage") throw error;
      return explainFailure(session, error);
    });
    const killed = interrupts.second.then(async () => {
      await killNow(session);
      return SIGNAL_EXIT.SIGINT;
    });
    const exitCode = await Promise.race([finished, killed]);
    return { exitCode, abandoned: interrupts.signal.aborted };
  } finally {
    interrupts.dispose();
  }
}

function sayUnfinished(progress: RunProgress, say: (line: string) => void): void {
  progress.failure = "this run stopped before it had a result";
  say(progress.failure);
  if (progress.commandExit !== null) say(`the command itself exited with ${progress.commandExit}; exiting with ${NO_BOX_RESULT_EXIT} because not every file came back`);
  else say(progress.started ? "the state of the command is unknown" : "the command did not run");
}

export async function cmdRun(args: string[], deps: RunDeps = {}): Promise<void> {
  const parsed = parseRunArgs(args);
  if (parsed.help) {
    console.log(`usage: ${RUN_USAGE.join("\n")}`);
    return;
  }
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const progress = newRunProgress();
  const say = (line: string) => void stderr.write(`mergestorm: ${plainServerText(line)}\n`);
  const drained = () => {
    void progress.releaseSnapshot?.().catch((error) => say(boxFailureText(error)));
    sayUnfinished(progress, say);
    if (parsed.json) stderr.write(`${summaryLine(progress, NO_BOX_RESULT_EXIT)}\n`);
    process.exitCode = NO_BOX_RESULT_EXIT;
  };
  process.once("beforeExit", drained);
  const { exitCode, abandoned } = await runOnBox(parsed, {
    ...deps,
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env ?? process.env,
    signals: deps.signals ?? process,
    stdout,
    stderr,
    progress,
    say,
  }).finally(() => process.off("beforeExit", drained));
  try {
    if (parsed.json) stderr.write(`${summaryLine(progress, exitCode)}\n`);
    if (exitCode !== 0) throw new CommandError(`exit ${exitCode}`, exitCode, undefined, { alreadyPrinted: true });
  } finally {
    if (abandoned) (deps.exit ?? process.exit)(exitCode);
  }
}
