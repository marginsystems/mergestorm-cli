import { listMergeQueueEntries, readMergeQueue, type MergeQueueEntryDto } from "../api.js";
import { loadConfig, type Config } from "../config.js";
import { cancelMergeQueueEntry, enqueueStack, moveStackToQueueFront, pauseOverQueuedStack } from "../merge-queue-api.js";
import { ownPrInWaitReason } from "../queue-wait-reason.js";
import { CommandError } from "../errors.js";
import { queueEntryNote } from "../stack-queue-wait.js";
import { mergeQueueBounceLabel } from "../stack-dto.js";
import { inTeam, listTeams, workspaceField, workspaceInUse, workspaceLines, type Team, type Workspace } from "../teams.js";
import { ansi } from "../ui/ansi.js";
import { runLineTabsBrowser } from "../ui/line-tabs.js";
import { present } from "../ui/present.js";
import { visibleWidth, wrapWords } from "../ui/width.js";
import { canBrowse } from "./browse.js";
import { cmdQueuePause, cmdQueueResume, pausedQueueLines, queuePauseLines } from "./queue-pause.js";

/** Injectable seams for unit tests. Production callers omit deps. */
export type QueueCmdDeps = {
  canBrowse?: () => boolean;
  runLineTabsBrowser?: typeof runLineTabsBrowser;
};

const QUEUE_STATE_GLYPHS: Record<string, string> = {
  queued: "○",
  running: "●",
  waiting: "◐",
  bounced: "×",
  landed: "✓",
  cancelled: "·",
};

function queueStateGlyph(state: string): string {
  return QUEUE_STATE_GLYPHS[state] ?? "·";
}

function colorQueueGlyph(state: string, glyph: string): string {
  if (state === "running") return ansi.brightGreen(glyph);
  if (state === "waiting") return ansi.yellow(glyph);
  if (state === "bounced") return ansi.red(glyph);
  return ansi.dim(glyph);
}

export const QUEUE_USAGE = `usage:
  mergestorm queue [list] [--json]
  mergestorm queue add <stack-id> [--json]
  mergestorm queue front <entry-id|stack-id> [--json]
  mergestorm queue rm <entry-id|stack-id> [--json]
  mergestorm queue pause <owner/repo> [--reason <text>] [--for <90m|2h|1d>] [--json]
  mergestorm queue resume <owner/repo> [--json]

  queue lists live and recent bounced merge-queue entries, and the paused queues. front moves a queued stack ahead of
  every other queued stack of its repository: nothing that is being tested stops, and it is
  tested next, by itself. rm prefers an entry id; a live stack id is resolved to its queue
  entry before cancellation. pause holds the whole queue of a repository, for everyone who
  lands there: no test and no landing starts, and pull requests can still join. --for ends the
  pause by itself after 1 minute to 30 days; without it, it lasts until someone runs resume.`;

function positionalArgs(args: string[]): string[] {
  const unknown = args.filter(
    (arg) =>
      arg.startsWith("-") &&
      arg !== "--json" &&
      arg !== "-h" &&
      arg !== "--help",
  );
  if (unknown.length > 0) {
    throw new CommandError(`unknown queue option: ${unknown[0]}`, 2, "usage");
  }
  return args.filter((arg) => arg !== "--json");
}

function requireIdentifier(value: string | undefined, usage: string): string {
  const id = value?.trim();
  if (!id) throw new CommandError(usage, 2, "usage");
  return id;
}

/** Entry ids win; otherwise a live stack id resolves to its entry id. */
export function resolveQueueEntryId(
  idOrStackId: string,
  entries: readonly MergeQueueEntryDto[],
): string {
  const entry = entries.find((candidate) => candidate.id === idOrStackId);
  if (entry) return entry.id;
  const stackEntry = entries.find((candidate) => candidate.stackId === idOrStackId);
  return stackEntry?.id ?? idOrStackId;
}

export function resolveQueueStackId(
  idOrStackId: string,
  entries: readonly MergeQueueEntryDto[],
): string {
  return entries.find((candidate) => candidate.id === idOrStackId)?.stackId ?? idOrStackId;
}

export function buildQueueListLines(
  entries: readonly MergeQueueEntryDto[],
  fullStackId = false,
  nowMs = Date.now(),
): string[] {
  if (entries.length === 0) {
    return [
      `  ${ansi.bold("Nothing queued")}`,
      "",
      `  ${ansi.brightGreen("queue add <stack-id>")}  send a stack for verified landing`,
    ];
  }
  return entries.flatMap((entry) => {
    const alone = entry.alone?.text ?? (entry.state === "queued" && entry.movedToFront ? "Moved to the front" : null);
    const reason = entry.bounceDetail
      ? mergeQueueBounceLabel(entry)
      : (entry.pause ? "paused" : queueEntryNote(entry, nowMs)) ?? (entry.bounceReason ? mergeQueueBounceLabel(entry) : null);
    const prNumber = entry.bounceDetail?.prNumber != null && entry.bounceDetail.prNumber > 0
      ? entry.bounceDetail.prNumber
      : entry.pause ? null : ownPrInWaitReason(entry.waitReason, entry.state);
    const headSha = entry.bounceDetail?.headSha ?? entry.verifyHeadSha;
    const pr = prNumber != null
      ? `  #${prNumber}${headSha ? `@${headSha.slice(0, 7)}` : ""}`
      : "";
    const glyph = colorQueueGlyph(entry.state, queueStateGlyph(entry.state));
    const id = fullStackId ? entry.stackId : entry.stackId.slice(0, 8);
    const coreWithoutReason =
      `  ${String(entry.position).padStart(2)}  ` +
      `${glyph} ${entry.state.padEnd(8)}  ${entry.owner}/${entry.repo}  ${id}`;
    const coreWithoutPr = coreWithoutReason + (reason ? `  ${reason}` : "");
    const core = `${coreWithoutPr}${pr}`;
    const who =
      entry.enqueuedBy === "human" || entry.enqueuedBy === "agent"
        ? `  by ${entry.enqueuedBy}`
        : "";
    const withWho = `${core}${who}`;
    const row = visibleWidth(withWho) <= 80 ? withWho : visibleWidth(core) <= 80 || pr ? core : coreWithoutPr;
    return alone ? [row, `      ${ansi.dim(alone)}`] : [row];
  });
}

function stewardessLines(entry: MergeQueueEntryDto): string[] {
  if (!entry.stewardess) return [];
  return wrapWords(`Stewardess: ${entry.stewardess.text}`, 74).map((line) => `      ${line}`);
}

export function buildQueueListWithAdvice(entries: readonly MergeQueueEntryDto[], fullStackId = false): string[] {
  if (entries.length === 0) return buildQueueListLines(entries, fullStackId);
  return entries.flatMap((entry) => [...buildQueueListLines([entry], fullStackId), ...stewardessLines(entry)]);
}

async function listQueue(asJson: boolean, deps: QueueCmdDeps = {}): Promise<void> {
  const cfg = await loadConfig();
  const { entries, pauses } = await readMergeQueue(cfg);
  const workspace = await workspaceInUse(cfg);
  if (asJson) {
    console.log(JSON.stringify({ entries, pauses, ...workspaceField(workspace) }, null, 2));
    return;
  }
  const browse = deps.canBrowse ?? canBrowse;
  const browseable = browse();
  const lines = [...queuePauseLines(pauses), ...buildQueueListWithAdvice(entries, !browseable)];
  if (browseable) {
    const runBrowser = deps.runLineTabsBrowser ?? runLineTabsBrowser;
    await runBrowser({
      tabs: [{ id: "queue", label: "Queue", lines: [...workspaceLines(workspace), ...lines] }],
    });
    return;
  }
  await present("Merge queue", [...lines, ...workspaceLines(workspace)]);
}

async function addQueue(args: string[], asJson: boolean): Promise<void> {
  const id = requireIdentifier(
    args[0],
    "usage: mergestorm queue add <stack-id> [--json]",
  );
  if (args.length > 1) {
    throw new CommandError(
      "usage: mergestorm queue add <stack-id> [--json]",
      2,
      "usage",
    );
  }
  const cfg = await loadConfig();
  const body = await enqueueStack(id, cfg);
  if (asJson) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  const entry = (body as { entry?: Partial<MergeQueueEntryDto> } | null)?.entry;
  const duplicate = (body as { duplicate?: unknown } | null)?.duplicate === true;
  const pause = pauseOverQueuedStack(body);
  await present("Merge queue", [
    ansi.brightGreen(
      `  ${duplicate ? "Already queued" : "Queued"} ${id}` +
        (entry?.position ? ` at position ${entry.position}` : ""),
    ),
    ...(pause ? pausedQueueLines(pause) : []),
  ]);
}

type OwnQueue = { cfg: Config; entries: MergeQueueEntryDto[] };

async function queueWith(requested: string, cfg: Config): Promise<OwnQueue> {
  const own = { cfg, entries: await listMergeQueueEntries(cfg) };
  const has = ({ entries }: OwnQueue) => entries.some(({ id, stackId }) => id === requested || stackId === requested);
  if (has(own) || (cfg.team && cfg.team.source !== "saved")) return own;
  for (const team of await listTeams(cfg).catch((): Team[] => [])) {
    const inThisTeam = inTeam(cfg, team.id);
    const theirs = await listMergeQueueEntries(inThisTeam).then((entries) => ({ cfg: inThisTeam, entries }), () => null);
    if (theirs && has(theirs)) return theirs;
  }
  return own;
}

async function teamChanged(cfg: Config): Promise<Workspace | null> {
  const workspace = await workspaceInUse(cfg);
  return workspace?.type === "team" ? workspace : null;
}

function withWorkspace(body: unknown, workspace: Workspace | null): unknown {
  return typeof body === "object" && body !== null ? { ...body, ...workspaceField(workspace) } : body;
}

async function frontQueue(args: string[], asJson: boolean): Promise<void> {
  const usage = "usage: mergestorm queue front <entry-id|stack-id> [--json]";
  const requested = requireIdentifier(args[0], usage);
  if (args.length > 1) throw new CommandError(usage, 2, "usage");
  const { cfg, entries } = await queueWith(requested, await loadConfig());
  const stackId = resolveQueueStackId(requested, entries);
  const body = await moveStackToQueueFront(stackId, cfg);
  const team = await teamChanged(cfg);
  if (asJson) {
    console.log(JSON.stringify(withWorkspace(body, team), null, 2));
    return;
  }
  await present("Merge queue", [
    ansi.brightGreen(`  Moved ${stackId} to the front of the merge queue. It is tested next, by itself`),
    ...workspaceLines(team),
  ]);
}

async function removeQueue(args: string[], asJson: boolean): Promise<void> {
  const requested = requireIdentifier(
    args[0],
    "usage: mergestorm queue rm <entry-id|stack-id> [--json]",
  );
  if (args.length > 1) {
    throw new CommandError(
      "usage: mergestorm queue rm <entry-id|stack-id> [--json]",
      2,
      "usage",
    );
  }
  const { cfg, entries } = await queueWith(requested, await loadConfig());
  const entryId = resolveQueueEntryId(requested, entries);
  const body = await cancelMergeQueueEntry(entryId, cfg);
  const team = await teamChanged(cfg);
  if (asJson) {
    console.log(JSON.stringify(withWorkspace(body, team), null, 2));
    return;
  }
  const cancelRequested =
    typeof body === "object" && body !== null &&
    (body as { cancelRequested?: unknown }).cancelRequested === true;
  await present("Merge queue", [
    cancelRequested
      ? ansi.brightGreen(
          `  Cancel requested for ${entryId}: it is merging, and the queue cancels it before the merge call unless the merge already started`,
        )
      : ansi.brightGreen(`  Removed ${entryId} from the merge queue`),
    ...workspaceLines(team),
  ]);
}

export async function cmdQueue(
  args: string[],
  deps: QueueCmdDeps = {},
): Promise<void> {
  const named = args.findIndex((arg) => arg !== "--json");
  const pausing = args[named]?.toLowerCase();
  const rest = args.filter((_, index) => index !== named);
  if (pausing === "pause") return cmdQueuePause(rest);
  if (pausing === "resume") return cmdQueueResume(rest);
  const asJson = args.includes("--json");
  const positional = positionalArgs(args);
  const sub = positional[0]?.toLowerCase();

  if (sub === "-h" || sub === "--help" || sub === "help") {
    console.log(QUEUE_USAGE);
    return;
  }
  if (!sub || sub === "list" || sub === "ls") {
    if (positional.length > (sub ? 1 : 0)) {
      throw new CommandError(QUEUE_USAGE, 2, "usage");
    }
    await listQueue(asJson, deps);
    return;
  }
  if (sub === "add") {
    await addQueue(positional.slice(1), asJson);
    return;
  }
  if (sub === "front") {
    await frontQueue(positional.slice(1), asJson);
    return;
  }
  if (sub === "rm" || sub === "remove") {
    await removeQueue(positional.slice(1), asJson);
    return;
  }
  throw new CommandError(`${QUEUE_USAGE}\nunknown queue subcommand: ${sub}`);
}
