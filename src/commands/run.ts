import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { BoxApiError, createBoxApi, type Box, type BoxApi, type BoxMachine, type BoxSlots, type SetupChoice } from "../boxes/box-api.js";
import { keepInUse } from "../boxes/box-in-use.js";
import { END_REASONS } from "../boxes/end-reasons.js";
import { fetchFiles, snapshotFiles, type FetchResult, type SnapshotFiles } from "../boxes/fetch-files.js";
import { fetchPattern, type FetchPattern } from "../boxes/file-pattern.js";
import { OutputClosedError, SilentBoxError, UnwritableOutputError, exitCodeOf, followRun, runTimedOut, type RunStatus } from "../boxes/follow-run.js";
import { getBox } from "../boxes/get-box.js";
import { Interrupts, SIGNAL_EXIT, type SignalSource } from "../boxes/interrupts.js";
import { isRetryable, systemClock, withRetry, type Clock } from "../boxes/retry.js";
import { shellCommand } from "../boxes/shell-command.js";
import { findWorktree, takeSnapshot, type Snapshot } from "../boxes/snapshot.js";
import { syncSource } from "../boxes/sync.js";
import { boxKey, boxesOf, workspaceLabel } from "../boxes/workspace.js";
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
  "  [--size large|full|nvidia] 4 vCPU (default), 8 vCPU, or Windows with an NVIDIA GPU, usually an L4, and 4 vCPU  [--timeout <seconds>] (default 3600, at most 21600)  [--wait <seconds>] for a machine (default 1800)",
  "  [--setup <command>] replaces the automatic dependency install, [--no-setup] skips it",
  "  Linux machines also have blender (4.4.3), ffmpeg, uv and shellcheck. Each installs itself the first time a command calls it, also with --no-setup. NVIDIA machines do not have them.",
  "  [--env NAME]… passes this variable's local value",
  "  [--fetch <pattern>]… brings back files the command wrote, relative to this folder; * ? and ** (dist/**). One like ** or *.json leaves hidden names out",
  "  With --fetch and no -- <command>, it only brings files back from this worktree's running machine. It sends nothing and starts nothing",
  "  [--resume <run id>] instead of a command reads a run whose connection was lost: its output from the start, then its exit code. It sends nothing and starts nothing",
  "  [--json] prints a summary as the last line of stderr, so stdout stays the command's own",
  "  Exits 75 when the command did not run, its result is unknown or a file to fetch is missing, 124 on --timeout; it never runs the command on this computer",
];

export const BOX_SIZES = {
  large: { slots: 2, machine: "linux" },
  full: { slots: 4, machine: "linux" },
  nvidia: { slots: 2, machine: "nvidia" },
} as const satisfies Record<string, { slots: BoxSlots; machine: BoxMachine }>;
export const MAX_TIMEOUT_SECONDS = 21_600;
const VCPUS_PER_SLOT = 2;
const NEEDS_COMMAND = new Set(["--env", "--setup", "--no-setup", "--timeout", "--wait"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUN_ID = /^[A-Za-z0-9-]{8,64}$/;
const MERGESTORM_VARIABLE = /^MERGESTORM_/i;
export const KILL_WAIT_MS = 2000;
const CLOSED_OUTPUT_EXIT = 141;
const KILLED_EXIT = 137;
const NAMED_FILES = 5;
const DID_NOT_RUN = "the command did not run";
const STATE_UNKNOWN = "the state of the command is unknown";
const STOP_NOT_CONFIRMED = "the box did not confirm the stop";
const STOPPED_SEARCHING = "stopped before the run was found, so the command got no stop";
const STOPPED_FETCHING = "stopped before every file came back";
const NO_MACHINE = "this worktree has no running machine, so there are no files to bring back. A Linux machine and its files end 2 minutes after the last use, an NVIDIA machine after 6";

export type RunOptions = {
  command: string | null;
  resume?: string;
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

function isFetchOnly({ command, resume }: RunOptions): boolean {
  return command === null && resume === undefined;
}

export function runOptions(command: string | null): RunOptions {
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
  const parsed: ParsedRunArgs = { ...runOptions(split < 0 ? null : shellCommand(words.length ? words : [""])), help: false, json: false };
  let setupFlags = 0;
  let needsCommand: string | undefined;
  for (let i = 0; i < flags.length; i += 1) {
    const [flag = "", inline] = flags[i]!.startsWith("--") && flags[i]!.includes("=") ? [flags[i]!.slice(0, flags[i]!.indexOf("=")), flags[i]!.slice(flags[i]!.indexOf("=") + 1)] : [flags[i]!];
    if (NEEDS_COMMAND.has(flag)) needsCommand ??= flag;
    const value = (): string => {
      const raw = inline ?? flags[++i];
      if (raw === undefined || raw === "" || (inline === undefined && raw.startsWith("--"))) throw usage(`${flag} needs a value`);
      return raw;
    };
    if (flag === "--size") {
      const size = value();
      if (!isBoxSize(size)) throw usage("--size is large (4 vCPU), full (8 vCPU) or nvidia (Windows with an NVIDIA GPU, usually an L4, and 4 vCPU)");
      Object.assign(parsed, BOX_SIZES[size], { sizeGiven: true });
    } else if (flag === "--setup") {
      parsed.setup = value();
      setupFlags += 1;
    } else if (flag === "--env") {
      const name = value();
      if (!ENV_NAME.test(name)) throw usage("--env takes the name of a variable and sends its local value");
      parsed.env.push(name);
    } else if (flag === "--resume") {
      parsed.resume = value();
      if (!RUN_ID.test(parsed.resume)) throw usage("--resume takes the id of a run: 8 to 64 letters, digits and dashes");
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
  if (parsed.help) return parsed;
  if (parsed.resume !== undefined) {
    const refused = parsed.command === null ? needsCommand : "the command";
    if (refused) throw usage(`--resume reads a run that was started before; leave out ${refused}`);
    return parsed;
  }
  const onlyFetches = parsed.command === null && parsed.fetch.length > 0;
  if (!onlyFetches && !parsed.command?.trim()) throw usage("name the command to run after --");
  if (onlyFetches && needsCommand) throw usage(`${needsCommand} needs a command after --`);
  return parsed;
}

export type FetchReport = {
  complete: boolean;
  written: number;
  replaced: string[];
  kept: string[];
  hidden: string[];
  failed: { path: string; reason: string }[];
  not_found: string[];
  error: string | null;
};

function nothingFetched(error: string): FetchReport {
  return { complete: false, written: 0, replaced: [], kept: [], hidden: [], failed: [], not_found: [], error };
}

export type RunProgress = {
  boxId: string | null;
  runId: string | null;
  outputOffset: number;
  resumable: boolean;
  releaseSnapshot?: () => Promise<void>;
  started: boolean;
  starting: Promise<unknown>;
  commandExit: number | null;
  timedOut?: boolean;
  fetch: FetchReport | null;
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
  return {
    boxId: null,
    runId: null,
    outputOffset: 0,
    resumable: false,
    started: false,
    starting: Promise.resolve(),
    commandExit: null,
    fetch: null,
    failure: null,
    waitingSeconds: 0,
    syncingSeconds: 0,
    runningSeconds: 0,
    bytesSent: 0,
  };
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
  operationId?: string;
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
  holdBox: (boxId: string) => void;
};

function localValues(names: string[], env: NodeJS.ProcessEnv): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of names) {
    if (MERGESTORM_VARIABLE.test(name)) throw usage(`--env ${name}: variables that start with MERGESTORM_ stay on this computer`);
    const value = env[name];
    if (value === undefined) throw usage(`--env ${name}: ${name} is not set here`);
    values[name] = value;
  }
  return values;
}

function rootPatterns(patterns: string[], prefix: string): FetchPattern[] {
  return patterns.map((typed) => {
    const pattern = fetchPattern(typed, prefix);
    if (pattern === null) throw usage(`--fetch ${typed}: a pattern is a relative path inside the worktree`);
    return pattern;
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

async function within<T>(clock: Clock, ms: number, work: Promise<T>, otherwise: T): Promise<T> {
  const done = new AbortController();
  const late = () => otherwise;
  const first = await Promise.race([work.catch(late), clock.sleep(ms, done.signal).then(late, late)]);
  done.abort();
  return first;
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
      session.holdBox(box.id);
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

function whyItNeverStarted(status: RunStatus): string {
  if (runTimedOut(status)) return "it waited on the machine until its time limit";
  return status.signal ? "stopped before the command ran" : "its files could not be put in place on the machine";
}

async function runInBox(session: Session, boxId: string, request: { command: string; cwd: string; env: Record<string, string>; snapshot: string }): Promise<number> {
  const { parsed, api, clock, interrupts, progress, operationId } = session;
  const signal = interrupts.signal;
  interrupts.beginRun();
  progress.started = true;
  progress.runId = operationId;
  let requests = 0;
  try {
    const start = withRetry(
      () => {
        requests += 1;
        return api.startRun(
          boxId,
          { operation_id: operationId, ...request, setup: parsed.setup, timeout_seconds: parsed.timeoutSeconds, fetch: parsed.fetch.length > 0 },
          signal,
        );
      },
      { clock, signal },
    );
    progress.starting = start.catch(() => {});
    await start;
  } catch (error) {
    const refused = error instanceof BoxApiError && error.status >= 400 && error.status < 500 && error.status !== 410;
    if (refused && requests === 1) {
      progress.started = false;
      progress.runId = null;
    }
    throw error;
  }
  return followInBox(session, boxId);
}

async function followInBox(session: Session, boxId: string): Promise<number> {
  const { parsed, api, clock, interrupts, progress, operationId, stdout, stderr } = session;
  const signal = interrupts.signal;
  interrupts.forwardTo((stopSignal) => {
    void withRetry(() => api.stopRun(boxId, operationId, stopSignal, signal), { clock, signal }).catch(() => {});
  });
  try {
    const status = await followRun({
      api,
      boxId,
      runId: operationId,
      since: progress.outputOffset,
      onOffset: (offset) => {
        progress.outputOffset = offset;
      },
      stdout,
      stderr,
      clock,
      signal,
    });
    progress.timedOut = runTimedOut(status);
    if (status.started === false) {
      progress.started = false;
      progress.failure = whyItNeverStarted(status);
    }
    return exitCodeOf(status);
  } catch (error) {
    if (error instanceof OutputClosedError && parsed.resume === undefined) await api.stopRun(boxId, operationId, "SIGTERM", signal).catch(() => {});
    throw error;
  } finally {
    interrupts.endRun();
  }
}

async function endReasonOf({ api, interrupts }: Session, boxId: string): Promise<string | null> {
  try {
    return (await api.get(boxId, 0, interrupts.signal)).end_reason || null;
  } catch (error) {
    return error instanceof BoxApiError && error.code === "cloud_suspended" ? "suspended" : null;
  }
}

async function endReasonAfter(exitCode: number, session: Session, boxId: string): Promise<string | null> {
  return exitCode !== KILLED_EXIT || session.interrupts.first ? null : endReasonOf(session, boxId);
}

function sayWhatCameBack(result: FetchResult, say: Session["say"]): void {
  for (const pattern of result.emptyPatterns) say(`no file in the box matches ${pattern}${/[*?]/.test(pattern) ? "" : ` (for a folder: ${pattern}/**)`}`);
  if (result.keptSecrets.length) say(`kept your own ${someOf(result.keptSecrets)}`);
  if (result.written) say(`brought back ${result.written} ${result.written === 1 ? "file" : "files"}${result.replaced.length ? `; replaced ${someOf(result.replaced)}` : ""}`);
  if (result.hidden.length) {
    say(`left ${someOf(result.hidden.map((name) => JSON.stringify(name)))} in the box: a pattern that starts with * or ? leaves out hidden names and git hooks. Name them to bring them back, for example '.github/**'`);
  }
  for (const failure of result.failed.slice(0, NAMED_FILES)) say(`did not bring back ${JSON.stringify(failure.path)}: ${failure.reason}`);
  if (result.failed.length > NAMED_FILES) say(`did not bring back ${result.failed.length - NAMED_FILES} more files`);
}

type WantedFiles = { snapshot: Snapshot; patterns: FetchPattern[]; sent: SnapshotFiles; worktreeChanged?: boolean };

async function bringFilesBack(session: Session, boxId: string, wanted: WantedFiles | Promise<WantedFiles>): Promise<FetchReport> {
  const { parsed, api, clock, interrupts, progress, say } = session;
  let report: FetchReport;
  try {
    const { snapshot, ...files } = await wanted;
    const keepLocal = new Set(snapshot.withheld.map((secret) => secret.path));
    const result = await fetchFiles({ ...files, api, boxId, root: snapshot.root, keepLocal, clock, signal: interrupts.signal });
    sayWhatCameBack(result, say);
    report = {
      complete: !result.stopped && result.failed.length === 0 && (!isFetchOnly(parsed) || result.emptyPatterns.length === 0),
      written: result.written,
      replaced: result.replaced,
      kept: result.keptSecrets,
      hidden: result.hidden,
      failed: result.failed,
      not_found: result.emptyPatterns,
      error: result.stopped ? STOPPED_FETCHING : null,
    };
  } catch (error) {
    report = nothingFetched(interrupts.signal.aborted ? STOPPED_FETCHING : `could not bring the files back: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (report.error) say(report.error);
  progress.fetch = report;
  return report;
}

async function withSnapshot<T>({ clock, progress }: Session, root: string, signal: AbortSignal, use: (snapshot: Snapshot) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const pending = timed(clock, (taken) => (progress.syncingSeconds += taken), () => takeSnapshot(root, signal));
  progress.releaseSnapshot = () => pending.then((source) => source.dispose(), () => {});
  try {
    return await use(await pending);
  } finally {
    await progress.releaseSnapshot();
    delete progress.releaseSnapshot;
  }
}

function filesOf(snapshot: Snapshot, patterns: FetchPattern[], signal: AbortSignal): Promise<SnapshotFiles> {
  return snapshotFiles(snapshot.root, snapshot.tree, signal, snapshot.objectDirectory, patterns.map(({ fromRoot }) => fromRoot));
}

async function runningBoxes({ api, clock, interrupts: { signal } }: Session, root: string): Promise<Box[]> {
  return (await withRetry(() => boxesOf(api, root, signal), { clock, signal })).filter((box) => box.state === "running");
}

async function runningBox(session: Session, root: string): Promise<Box> {
  const { parsed } = session;
  const running = await runningBoxes(session, root);
  const box = running.find(({ machine = "linux" }) => machine === parsed.machine);
  if (box) return box;
  if (running.length === 0) throw new Error(NO_MACHINE);
  throw new Error(
    parsed.machine === "linux"
      ? "this worktree has no running Linux machine, only an NVIDIA one; add --size nvidia to bring files back from that one"
      : "this worktree has no running NVIDIA machine, only a Linux one; leave out --size nvidia to bring files back from that one",
  );
}

async function boxThatKnowsRun(session: Session, root: string): Promise<string> {
  const { api, clock, interrupts: { signal }, operationId } = session;
  const others: string[] = [];
  const unanswered: unknown[] = [];
  for (const { id } of await runningBoxes(session, root)) {
    try {
      const { runs } = await withRetry(() => api.state(id, signal), { clock, signal });
      if (runs.includes(operationId)) return id;
      others.push(...[...runs].reverse());
    } catch (error) {
      if (!boxIsGone(error)) unanswered.push(error);
    }
  }
  if (unanswered.length) throw unanswered[0];
  const known = others.length ? `. Known runs, newest first: ${someOf(others)}` : "";
  throw new Error(`no machine of this worktree knows run ${operationId}. A machine ends 2 minutes after its last use (6 for nvidia), and its output ends with it${known}`);
}

type Place = { root: string; patterns: FetchPattern[] };

async function placeOf({ parsed, interrupts }: Session, cwd: string): Promise<Place> {
  const { root, prefix } = await findWorktree(cwd, interrupts.signal);
  return { root, patterns: rootPatterns(parsed.fetch, prefix) };
}

async function filesOfEarlierRun(session: Session, boxId: string, { root, patterns }: Place): Promise<WantedFiles> {
  const { api, clock, interrupts: { signal } } = session;
  const { snapshots } = await withRetry(() => api.state(boxId, signal), { clock, signal }).catch((error: unknown) => {
    throw boxIsGone(error) ? new Error(NO_MACHINE) : error;
  });
  return withSnapshot(session, root, signal, async (snapshot) => ({
    snapshot,
    patterns,
    sent: await filesOf(snapshot, patterns, signal),
    worktreeChanged: snapshots[0]?.tree !== snapshot.tree,
  }));
}

async function fetchOnly(session: Session, cwd: string): Promise<number> {
  const { interrupts, progress, say } = session;
  interrupts.beginRun();
  interrupts.endRun();
  const place = await placeOf(session, cwd);
  const box = await runningBox(session, place.root);
  progress.boxId = box.id;
  session.holdBox(box.id);
  const { complete, written, kept, hidden } = await bringFilesBack(session, box.id, await filesOfEarlierRun(session, box.id, place));
  if (!complete) return interrupts.first ? SIGNAL_EXIT[interrupts.first] : NO_BOX_RESULT_EXIT;
  if (written + kept.length + hidden.length === 0) say("every file that matches is here already");
  return 0;
}

async function resultOf(session: Session, boxId: string, exitCode: number, bringBack: (() => Promise<FetchReport>) | null): Promise<number> {
  const { interrupts, progress, say } = session;
  const endReason = await endReasonAfter(exitCode, session, boxId);
  if (!progress.started) {
    if (endReason !== null) throw new Error(`the box ended before the command ran: ${END_REASONS.get(endReason) ?? endReason}`);
    return exitCode;
  }
  if (endReason === null) progress.commandExit = exitCode;
  const everyFileCameBack = !bringBack || (await bringBack()).complete;
  if (endReason !== null) throw new BoxEndedDuringRunError(endReason);
  if (everyFileCameBack || exitCode !== 0) return exitCode;
  if (interrupts.first) return SIGNAL_EXIT[interrupts.first];
  say(`the command itself exited with 0; exiting with ${NO_BOX_RESULT_EXIT} because not every file came back`);
  return NO_BOX_RESULT_EXIT;
}

async function readAgain(session: Session, cwd: string): Promise<number> {
  const { parsed, clock, progress } = session;
  const boxId = progress.boxId ?? (await boxThatKnowsRun(session, (await placeOf(session, cwd)).root));
  progress.boxId = boxId;
  session.holdBox(boxId);
  const exitCode = await timed(clock, (taken) => (progress.runningSeconds += taken), () => followInBox(session, boxId));
  const files = async () => filesOfEarlierRun(session, boxId, await placeOf(session, cwd));
  return resultOf(session, boxId, exitCode, parsed.fetch.length ? () => bringFilesBack(session, boxId, files()) : null);
}

async function execute(session: Session, command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const { parsed, clock, interrupts, progress, say } = session;
  const values = localValues(parsed.env, env);
  const signal = interrupts.beforeRunSignal;
  const worktree = await findWorktree(cwd, signal);
  const patterns = rootPatterns(parsed.fetch, worktree.prefix);
  const { snapshot, boxId, sent } = await withSnapshot(session, worktree.root, signal, async (source) => {
    warnAboutSnapshot(source, say);
    return { snapshot: source, boxId: await prepareBox(session, source), sent: patterns.length ? await filesOf(source, patterns, signal) : null };
  });
  const exitCode = await timed(clock, (taken) => (progress.runningSeconds += taken), () => runInBox(session, boxId, { command, cwd: worktree.prefix, env: values, snapshot: snapshot.commit }));
  return resultOf(session, boxId, exitCode, sent && (() => bringFilesBack(session, boxId, { snapshot, patterns, sent })));
}

export function boxFailureText(error: unknown): string {
  if (error instanceof BoxApiError && error.code === "boxes_not_available") return "Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing.";
  if (error instanceof BoxApiError && error.code === "nvidia_not_available") return "Machines with an NVIDIA card are not available on this account.";
  if (isUnknownRun(error)) return "the box does not know this run: it never started there, or 30 later runs have ended since";
  return error instanceof Error ? error.message : String(error);
}

function isUnknownRun(error: unknown): boolean {
  return error instanceof BoxApiError && error.code === "run_not_found";
}

function boxIsGone(error: unknown): boolean {
  return error instanceof BoxApiError && [404, 409, 410].includes(error.status) && !isUnknownRun(error);
}

function goneText(reason: string | null): string {
  if (reason === "stopped") {
    return "`mergestorm box stop` ended this machine while the command ran, so the command was cut off. Run it again to get a new machine";
  }
  if (reason === "silent") {
    return "the box stopped answering while the command ran, but its machine was fine. Most often the command used all the memory";
  }
  if (reason === "idle" || reason === "gave_way") {
    return `the command was no longer running, but the machine ended before its result was read (${reason})`;
  }
  const known = END_REASONS.get(reason);
  if (known) return `the box ended while the command ran: ${known}`;
  return `the box was lost while the command ran${reason ? ` (${reason})` : ""}`;
}

type Explained = Pick<Session, "parsed" | "interrupts" | "progress" | "say">;

function explainBeforeRun({ parsed, interrupts, progress, say }: Explained, error: unknown): number {
  const onlyFetches = isFetchOnly(parsed);
  progress.failure = !interrupts.first ? boxFailureText(error) : onlyFetches ? STOPPED_FETCHING : "stopped before the command ran";
  say(progress.failure);
  if (onlyFetches) progress.fetch = nothingFetched(progress.failure);
  if (interrupts.first) return SIGNAL_EXIT[interrupts.first];
  if (!onlyFetches) say(DID_NOT_RUN);
  return NO_BOX_RESULT_EXIT;
}

function explainUnknown({ progress, say }: Explained, reason: string): number {
  progress.failure = reason;
  say(reason);
  say(STATE_UNKNOWN);
  return NO_BOX_RESULT_EXIT;
}

async function explainFailure(session: Session, error: unknown): Promise<number> {
  const { parsed, interrupts, progress } = session;
  if (isFetchOnly(parsed)) return explainBeforeRun(session, error);
  if (interrupts.signal.aborted) return SIGNAL_EXIT.SIGINT;
  if (error instanceof OutputClosedError) {
    progress.failure = error.message;
    return CLOSED_OUTPUT_EXIT;
  }
  if (!progress.started) return explainBeforeRun(session, error);
  if (error instanceof BoxEndedDuringRunError) return explainUnknown(session, error.message);
  if (progress.boxId !== null && boxIsGone(error)) return explainUnknown(session, goneText(await endReasonOf(session, progress.boxId)));
  progress.resumable = isRetryable(error) || error instanceof SilentBoxError || error instanceof UnwritableOutputError;
  return explainUnknown(session, boxFailureText(error));
}

function sayHowToResume({ resumable, runId }: RunProgress, say: Session["say"]): void {
  if (resumable) say(`the command may still be running; read it with: mergestorm run --resume ${runId}`);
}

function summaryLine(progress: RunProgress, exitCode: number): string {
  const rounded = (value: number) => Math.round(value * 10) / 10;
  return JSON.stringify({
    box_id: progress.boxId,
    run_id: progress.runId,
    exit_code: exitCode,
    timed_out: progress.timedOut === true,
    started: progress.started,
    waiting_seconds: rounded(progress.waitingSeconds),
    syncing_seconds: rounded(progress.syncingSeconds),
    running_seconds: rounded(progress.runningSeconds),
    bytes_sent: progress.bytesSent,
    fetch: progress.fetch,
  });
}

async function killRun({ api, clock, progress, operationId }: Session): Promise<boolean> {
  const { boxId, starting } = progress;
  if (boxId === null) return false;
  const kill = starting.then(async () => {
    if (progress.started) await api.stopRun(boxId, operationId, "SIGKILL");
  });
  const isOver = kill.then(() => true, (error: unknown) => isUnknownRun(error) || boxIsGone(error));
  return within(clock, KILL_WAIT_MS, isOver, false);
}

async function killNow(session: Session): Promise<void> {
  const { interrupts, progress, say } = session;
  if (progress.started && !(await killRun(session)) && progress.commandExit === null) {
    progress.resumable = true;
    progress.failure = progress.boxId === null ? STOPPED_SEARCHING : STOP_NOT_CONFIRMED;
    say(progress.failure);
  }
  interrupts.abandon();
  await progress.releaseSnapshot?.().catch((error) => say(boxFailureText(error)));
}

function workOf(session: Session, { cwd, env }: RunOnBoxDeps): Promise<number> {
  const { command, resume } = session.parsed;
  if (resume !== undefined) return readAgain(session, cwd);
  return command === null ? fetchOnly(session, cwd) : execute(session, command, cwd, env);
}

function ignoreError(): void {}

export async function runOnBox(options: RunOptions, deps: RunOnBoxDeps): Promise<RunOnBoxResult> {
  const { stdout, stderr, say, progress } = deps;
  for (const stream of [stdout, stderr]) stream.off("error", ignoreError).on("error", ignoreError);
  const interrupts = new Interrupts(deps.signals);
  const over = new AbortController();
  const explained: Explained = { parsed: options, interrupts, progress, say };
  if (options.resume !== undefined) {
    interrupts.beginRun();
    progress.started = true;
    progress.runId = options.resume;
    progress.failure = null;
  }
  try {
    let api: BoxApi;
    try {
      const config = await rejectOnAbort(interrupts.beforeRunSignal, (deps.loadConfig ?? loadConfig)());
      interrupts.beforeRunSignal.throwIfAborted();
      api = (deps.createApi ?? createBoxApi)(config);
    } catch (error) {
      const exitCode = options.resume === undefined ? explainBeforeRun(explained, error) : explainUnknown(explained, boxFailureText(error));
      return { exitCode, abandoned: false };
    }
    progress.resumable = false;
    const operationId = options.resume ?? deps.operationId ?? randomUUID();
    const holdBox = (boxId: string) => void keepInUse(api, boxId, over.signal);
    const session: Session = { ...explained, api, clock: deps.clock ?? systemClock, operationId, stdout, stderr, holdBox };
    const finished = workOf(session, deps).catch((error: unknown) => {
      if (error instanceof CommandError && error.code === "usage") throw error;
      return explainFailure(session, error);
    });
    const killed = interrupts.second.then(async () => {
      await killNow(session);
      return SIGNAL_EXIT.SIGINT;
    });
    const exitCode = await Promise.race([finished, killed]);
    if (isFetchOnly(options)) progress.fetch ??= nothingFetched(STOPPED_FETCHING);
    return { exitCode, abandoned: interrupts.signal.aborted };
  } finally {
    over.abort();
    interrupts.dispose();
  }
}

function sayUnfinished(options: RunOptions, progress: RunProgress, say: Session["say"]): void {
  progress.failure = "this run stopped before it had a result";
  say(progress.failure);
  if (isFetchOnly(options)) progress.fetch ??= nothingFetched(progress.failure);
  else if (progress.commandExit !== null) say(`the command itself exited with ${progress.commandExit}; exiting with ${NO_BOX_RESULT_EXIT} because not every file came back`);
  else say(progress.started ? STATE_UNKNOWN : DID_NOT_RUN);
  progress.resumable = progress.started && progress.commandExit === null;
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
    sayUnfinished(parsed, progress, say);
    sayHowToResume(progress, say);
    if (parsed.json) stderr.write(`${summaryLine(progress, NO_BOX_RESULT_EXIT)}\n`);
    process.exitCode = NO_BOX_RESULT_EXIT;
  };
  if (parsed.timeoutSeconds > MAX_TIMEOUT_SECONDS) {
    parsed.timeoutSeconds = MAX_TIMEOUT_SECONDS;
    say(`a command can run for 6 hours at most, so --timeout is ${MAX_TIMEOUT_SECONDS}`);
  }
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
  sayHowToResume(progress, say);
  try {
    if (parsed.json) stderr.write(`${summaryLine(progress, exitCode)}\n`);
    if (exitCode !== 0) throw new CommandError(`exit ${exitCode}`, exitCode, undefined, { alreadyPrinted: true });
  } finally {
    if (abandoned) (deps.exit ?? process.exit)(exitCode);
  }
}
