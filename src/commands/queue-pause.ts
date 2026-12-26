import { loadConfig } from "../config.js";
import { CommandError, plainServerText, REVIEW_EXIT } from "../errors.js";
import { pauseMergeQueue, resumeMergeQueue, type MergeQueueRepository } from "../merge-queue-api.js";
import { mergeQueuePauseNote, type MergeQueuePauseDto, type MergeQueueRepoPauseDto } from "../stack-dto.js";
import { ansi } from "../ui/ansi.js";
import { present } from "../ui/present.js";
import { wrapWords } from "../ui/width.js";

const PAUSE_USAGE = "usage: mergestorm queue pause <owner/repo> [--reason <text>] [--for <90m|2h|1d>] [--json]";
const RESUME_USAGE = "usage: mergestorm queue resume <owner/repo> [--json]";
const REASON_MAX_CHARS = 200;
const LONGEST_PAUSE_MINUTES = 30 * 24 * 60;
const MINUTES_PER_UNIT = { m: 1, h: 60, d: 24 * 60 };
const NOT_ONE_LINE = /[\s\p{Cc}\p{Cf}]+/gu;

type QueuePauseArgs = MergeQueueRepository & { json: boolean; reason?: string; minutes?: number };

function parseReason(raw: string): string {
  const reason = raw.replace(NOT_ONE_LINE, " ").trim();
  const length = [...reason].length;
  if (length < 1 || length > REASON_MAX_CHARS) throw new Error(`--reason takes a text of 1 to ${REASON_MAX_CHARS} characters`);
  return reason;
}

function parseMinutes(raw: string): number {
  const [, count, unit] = /^(\d+)([mhd])$/.exec(raw.trim()) ?? [];
  const minutes = Number(count) * MINUTES_PER_UNIT[unit as keyof typeof MINUTES_PER_UNIT];
  if (!(minutes >= 1 && minutes <= LONGEST_PAUSE_MINUTES)) {
    throw new Error("--for takes a whole number with m, h or d, such as 90m, 2h or 1d, from 1 minute to 30 days");
  }
  return minutes;
}

function parseRepository(raw: string | undefined): MergeQueueRepository {
  const [, owner, repo] = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(raw?.trim() ?? "") ?? [];
  if (!owner || !repo) throw new Error("name one repository as <owner/repo>, such as acme/widgets");
  return { owner, repo };
}

export function parseQueuePauseArgs(command: "pause" | "resume", args: readonly string[]): QueuePauseArgs | "help" {
  const options: Pick<QueuePauseArgs, "json" | "reason" | "minutes"> = { json: false };
  const repositories: string[] = [];
  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = equals < 0 ? arg : arg.slice(0, equals);
      const value = (): string => {
        const raw = equals < 0 ? args[++i] : arg.slice(equals + 1);
        if (!raw?.trim() || (equals < 0 && raw.startsWith("--"))) throw new Error(`${flag} needs a value`);
        return raw;
      };
      if (arg === "-h" || arg === "--help") return "help";
      if (arg === "--json") options.json = true;
      else if (command === "pause" && flag === "--reason") options.reason = parseReason(value());
      else if (command === "pause" && flag === "--for") options.minutes = parseMinutes(value());
      else if (arg.startsWith("-")) throw new Error(`unknown queue ${command} option: ${flag}`);
      else repositories.push(arg);
    }
    if (repositories.length > 1) throw new Error(`queue ${command} takes one repository; put a text with spaces in quotes`);
    return { ...parseRepository(repositories[0]), ...options };
  } catch (err) {
    const usage = command === "pause" ? PAUSE_USAGE : RESUME_USAGE;
    throw new CommandError(`${(err as Error).message}\n${usage}`, REVIEW_EXIT.usage, "usage");
  }
}

function pausedLines({ owner, repo }: MergeQueueRepository, pause: MergeQueuePauseDto): string[] {
  return wrapWords(`${owner}/${repo}: ${plainServerText(mergeQueuePauseNote(pause))}`, 76);
}

function resumeCommand({ owner, repo }: MergeQueueRepository): string {
  return `mergestorm queue resume ${owner}/${repo}`;
}

export function pausedQueueLines(pause: MergeQueueRepoPauseDto): string[] {
  return [
    ...pausedLines(pause, pause).map((line, index) => `  ${index === 0 ? "" : "  "}${ansi.yellow(line)}`),
    `    Resume it: ${ansi.brightGreen(resumeCommand(pause))}`,
  ];
}

export function queuePauseLines(pauses: readonly MergeQueueRepoPauseDto[]): string[] {
  return pauses.flatMap((pause) => [...pausedQueueLines(pause), ""]);
}

export async function cmdQueuePause(args: readonly string[]): Promise<void> {
  const parsed = parseQueuePauseArgs("pause", args);
  if (parsed === "help") {
    console.log(PAUSE_USAGE);
    return;
  }
  const { json, ...input } = parsed;
  const pause = await pauseMergeQueue(input, await loadConfig());
  if (json) {
    console.log(JSON.stringify({ pause }, null, 2));
    return;
  }
  await present("Merge queue", [
    ...pausedLines(input, pause).map((line) => `  ${ansi.brightGreen(line)}`),
    "  Until then no test and no landing starts. Pull requests can still join.",
    `  Resume it: ${ansi.brightGreen(resumeCommand(input))}`,
  ]);
}

export async function cmdQueueResume(args: readonly string[]): Promise<void> {
  const parsed = parseQueuePauseArgs("resume", args);
  if (parsed === "help") {
    console.log(RESUME_USAGE);
    return;
  }
  const { json, owner, repo } = parsed;
  const resumed = await resumeMergeQueue({ owner, repo }, await loadConfig());
  if (json) {
    console.log(JSON.stringify({ resumed }, null, 2));
    return;
  }
  await present("Merge queue", [
    resumed
      ? ansi.brightGreen(`  Resumed the merge queue of ${owner}/${repo}. It goes on where it was`)
      : `  The merge queue of ${owner}/${repo} was not paused`,
  ]);
}
