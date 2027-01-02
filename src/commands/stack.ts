import { cycloneStatusWords, decodeCiFailureSeen, stackBlockersSummary, type StackHeldBlocker, type StackRepairHint } from "../stack-blockers.js";
import { stackReadView } from "../stack-verdict.js";
import {
  STACK_WATCH_NOT_DONE_SENTENCE,
  STACK_WATCH_NOTIFY_PATTERN,
  stackTerminalReason,
  stackWatchObligation,
  type StackWatchObligation,
} from "../stack-watch-obligation.js";
import {
  adoptStack,
  ensureLandPr,
  ensureUpperPark,
  findStackPull,
  getEnrichedStack,
  getIssueReview,
  getIssueReviewMode,
  issueReviewBlocksPr,
  getSettings,
  type IssueReviewMode,
  getStackPublication,
  issueNotApprovedError,
  NO_LINKED_ISSUE,
  landNextStack,
  listRepoSettings,
  listMergeQueueEntries,
  listStacks,
  openStackPull,
  claimStackPulls,
  restackStack,
  resumeSeam,
  setStackPolicy,
  syncStack,
  type IssueReviewStatus,
  type MergeQueueEntryDto,
  type StackDto,
  type StackPolicyPatch,
} from "../api.js";
import { loadConfig } from "../config.js";
import { rateLimitedMessage, REVIEW_EXIT, CommandError } from "../errors.js";
import {
  createPrs,
  findOpenPrNumber,
  ghReady,
  githubApiFromEnv,
  type GithubApi,
  type NewPr,
} from "../gh.js";
import { parseGithubOriginRepo } from "../git.js";
import {
  branchExists,
  commitsAheadOf,
  createBranchFrom,
  createBranchFromHead,
  trunkStartRef,
  currentBranch,
  defaultLayerBranchName,
  deleteBranch,
  discoverTrunk,
  fetchRemoteBranch,
  pushBranch,
  tipCommitMessage,
  tipCommitSubject,
  worktreeDirty,
} from "../git-stack.js";
import { buildPrBodyFromCommit, linkedIssueNumbers } from "../pr-body.js";
import {
  publishBranchServerSide,
  assertExplicitStacking,
  publishWorkingBranch,
  workingBranchPublication,
  type WorkingBranchDeps,
} from "../server-publish.js";
import { gitTopLevel } from "../repo-identity.js";
import { isTeamRefusal, pinAnswered, workspaceField, workspaceInUse, workspaceLines } from "../teams.js";
import {
  activeLayers,
  appendLayer,
  emptyStackMeta,
  loadStackMeta,
  removeActiveStack,
  resetStackMeta,
  saveStackMeta,
  selectStackForCreate,
  setActivePolicy,
} from "../stack-meta.js";
import {
  pollStackWatch,
  waitForStack,
  StackWatchError,
  StackWatchTimeoutError,
  type StackWatchEnvelope,
} from "../stack-watch.js";
import { runStackWatch, STACK_WATCH_EXIT, stackWatchClosingSentence, stackWatchFailedLine, type StackWatchLoopResult, type StackWatchUntil } from "../stack-watch-loop.js";
import { requireStackId, UUID_RE } from "../stack-id.js";
import { isMgParkBranch, planSubmitLayerBases } from "../submit-pr-base.js";
import { ansi } from "../ui/ansi.js";
import { runLineTabsBrowser } from "../ui/line-tabs.js";
import { present } from "../ui/present.js";
import { canBrowse } from "./browse.js";
import { isTransientReviewPollError } from "./review-client.js";
import { openHelpBrowser } from "./help.js";
import { cmdStackClose } from "./stack-close.js";

export { requireStackId };

function stackHeldLine(held: StackHeldBlocker | null | undefined): string[] {
  if (!held) return [];
  const agents = held.waitingOn.map((agent) => agent === "cyclone" ? "Cyclone" : "Vortex").join(" and ");
  return [`Held: #${held.prNumber} ${held.blocker}. Plan the fix; act once ${agents} ${held.waitingOn.length > 1 ? "are" : "is"} idle and the watch returns attention.`];
}

export function stackRepairLine(repair: StackRepairHint | null | undefined): string[] {
  if (!repair) return [];
  const files = "files" in repair && repair.files.length ? ` (files: ${repair.files.join(", ")})` : "";
  const note = "note" in repair && repair.note ? ` ${repair.note}` : "";
  return [`Repair #${repair.prNumber} ${repair.kind}${files}: ${repair.steps}${note}`];
}

function stackWatchTextLines(watch: StackWatchObligation | null | undefined): string[] {
  if (!watch) return [];
  if (watch.done) return [watch.message];
  const next = watch.next;
  return [
    ...(next ? [
      `Only with a confirmed host notification that resumes this task: run ${next.background} as a background command (notify on ${STACK_WATCH_NOTIFY_PATTERN}), then end your turn`,
      `Or poll: ${next.command} (MCP: stack_wait ${JSON.stringify(next.args)})`,
    ] : []),
    STACK_WATCH_NOT_DONE_SENTENCE,
  ];
}

export function openStackWatch(stackId: string, opts: { unread?: boolean } = {}): StackWatchObligation {
  return stackWatchObligation({ stackId, terminal: null, unread: opts.unread, freshCursor: true });
}

const STACK_USAGE = `usage:
  mergestorm stack create [name] [--onto <branch>] [--trunk <branch>] [--extend] [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off] [--json]
  mergestorm stack submit [--extend] [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off] [--rest] [--server-side] [--json]
  mergestorm stack publish [--branch <branch>] [--base <branch>] [--extend] [--title <title>] [--replace-head <sha>] [--auto-land on|off] [--status] [--json]
  mergestorm stack reset --force
  mergestorm stack list [--json]
  mergestorm stack status <stack-id> [--json]
  mergestorm stack wait <stack-id> [--json] [--timeout <s>]
    --json writes exactly one JSON document to stdout. The timeout or error notice goes to stderr
    (exit 5 on timeout), so do not merge the streams (2>&1) before parsing stdout.
  mergestorm stack watch <stack-id> [--until attention|landed] [--ignore <blocker-substring>] [--max <minutes>] [--head <sha>] [--bounce-id <id>] [--after-finished-at <iso>] [--ci-failure-seen <token>] [--ci-pending-seen <iso>] [--queue-stalled-seen <iso>] [--json]
    Loops stack wait with the cursor and stays silent while the stack is waiting or in progress.
    Prints one MS-WATCH ATTENTION line and exits 3 on attention or on reads that keep failing (a permanent
    error twice, or 15 minutes with no stack read: timeouts, 5xx and rate limits, which it retries with backoff).
    It also prints MS-WATCH ATTENTION failed when it cannot start (bad flags, no config), so it never exits without an MS-WATCH line unless you stop it; prints MS-WATCH LANDED
    and exits 0 only for a confirmed landing, including a stack Mergestorm deleted after its queue entry landed. Other terminal reasons exit 3 with ATTENTION. Run it as a background command.
    An ATTENTION line for a merge queue bounce ends with restart="mg stack watch <id> --bounce-id <id> --after-finished-at <iso>":
    restart with that command (plus --head <sha> after a push) so a bounce you already handled is not reported again.
    An ATTENTION line for failed CI ends with restart="mg stack watch <id> --ci-failure-seen <token>": after you re-run the
    failed job, restart with that command so the same failure is not reported again until this head's CI stops failing
    (a new attempt's failure is then reported at once), another check fails, or 45 minutes pass.
    An ATTENTION line for the "CI pending for 45m" or "CI cancelled for 10m" reminder ends with
    restart="mg stack watch <id> --ci-pending-seen <iso>": restart with that command to leave a healthy pending check running,
    or once you have started the cancelled checks again; the reminder comes back after another 45 minutes of the same wait,
    and a new head or a new pending period gets its own reminder.
    An ATTENTION line for "Merge queue stuck" ends with restart="mg stack watch <id> --queue-stalled-seen <iso>":
    once you have told the human, restart with that command so the same stall is reported again only after another
    45 minutes; a new stall (the queue moved and stuck again) is reported at once.
    --json writes exactly one JSON document to stdout and sends the MS-WATCH lines to stderr.
  mergestorm stack set <stack-id> [--auto-land on|off] [--auto-review on|off|default] [--auto-patch on|off|default] [--auto-resolve-conflicts on|off|default] [--auto-fix-ci on|off|default] [--json]
  mergestorm stack adopt <owner/repo>#<pr> [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off] [--json]
  mergestorm stack restack <stack-id> [--json]
  mergestorm stack resume-seam <stack-id> [--json]
  mergestorm stack ensure-land-pr <stack-id> [--reopen] [--json]
    --reopen opens a land PR again after someone closed the last one without merging. An agent passes it only on the human's yes.
  mergestorm stack sync <stack-id> [--json]
  mergestorm stack land <stack-id> [--json]
  mergestorm stack close <stack-id> [--yes] [--json]
    Closes every open pull request of the stack on GitHub without merging, deletes its mg-stack-<n> branch
    and removes the stack. Your own branches stay. It names the pull requests and asks first; --yes skips the
    question. With --json or without a terminal it cannot ask, so it refuses unless --yes is given. An agent
    passes --yes only when the human asked to close this stack.

  --auto-review / --auto-patch / --auto-resolve-conflicts / --auto-fix-ci pin
  Vortex auto-review and the Cyclone automations for
  one stack in either direction. Absent, or \`default\` on stack set, follows
  the account setting.
  stack submit opens PRs with a body generated from each layer tip commit.
  Layers 1–2 use the git parent as GitHub base. Layer 3+ opens onto the
  review-unit park freeze (mg-park-*) so adopt does not retarget after open.
  After adopt, the bottom of a 2+ PR stack is based on the owned trunk
  mg-stack-<n>; leave it (do not retarget it to trunk). mg-stack-<n> is cut
  from the bottom PR's own base, and the stack lands into that base. A 1-PR
  stack stays on its base and lands into it.
  stack submit talks to GitHub GraphQL and falls back to the REST API when
  GraphQL is blocked; --rest (or MERGESTORM_GITHUB_API=rest) forces REST.
  stack submit --server-side and stack publish need no GitHub credentials: mg
  reads your commits from the local repository and sends them to Mergestorm,
  which writes the commits and the branch on GitHub as the Surge App, opens the
  pull request, and registers the stack. Auto patch follows the stack, the
  repository and your account, like any other stack. They never
  run gh, git push or git fetch. stack publish does this for one branch and is
  how you send later commits to a branch that is already published. Mergestorm
  refuses to move a branch whose head on GitHub matches no local commit unless
  you name that head with --replace-head. stack publish --status reads how far
  a branch got (absent, pushed, opened, registered) without changing anything;
  after a lost response or a failure, run the same command again to resume.
  stack create starts a new single PR from trunk, even on another PR's
  branch. --extend stacks it on the checked-out branch (or --onto <branch>)
  instead; --onto or publish --base a branch other than trunk without
  --extend is refused. A layer on a registered stack also needs --extend on
  submit. create, submit and publish say which one they made. stack land
  promotes into the review unit when one exists; otherwise lands the bottom
  open PR (unit-less stacks).`;

/** Cap the registered-stack guard's API probe so it cannot stall local authoring. */
const STACK_GUARD_TIMEOUT_MS = 8_000;

async function listRegisteredStacksRetryingOnce(
  list: typeof listStacks,
  cfg: Awaited<ReturnType<typeof loadConfig>>,
): Promise<StackDto[]> {
  try {
    return await list(cfg, { timeoutMs: STACK_GUARD_TIMEOUT_MS });
  } catch (err) {
    if (!isTransientReviewPollError(err)) throw err;
    return list(cfg, { timeoutMs: STACK_GUARD_TIMEOUT_MS });
  }
}

/** A registered stack layer that would become the parent of a new layer. */
export type RegisteredParentHit = {
  stackId: string;
  owner: string;
  repo: string;
  branch: string;
  prNumber: number;
  position: number;
};

/** Find a registered stack layer whose branch matches `parentBranch`. */
export function findRegisteredParent(
  stacks: StackDto[],
  parentBranch: string,
  owner?: string,
  repo?: string,
): RegisteredParentHit | null {
  const want = parentBranch.trim();
  if (!want) return null;
  for (const s of stacks) {
    if (owner !== undefined && repo !== undefined) {
      if (s.owner !== owner || s.repo !== repo) continue;
    }
    for (const layer of s.layers) {
      if (layer.branch === want) {
        return {
          stackId: s.id,
          owner: s.owner,
          repo: s.repo,
          branch: layer.branch,
          prNumber: layer.prNumber,
          position: layer.position,
        };
      }
    }
  }
  return null;
}

/**
 * Refuse silently growing an already-registered stack.
 * Local unsubmitted parents are fine; only API-listed layers trip this.
 */
export function assertMayParentOntoRegistered(
  parentBranch: string,
  stacks: StackDto[],
  extend: boolean,
  verb: "create" | "submit",
  owner?: string,
  repo?: string,
): RegisteredParentHit | null {
  const hit = findRegisteredParent(stacks, parentBranch, owner, repo);
  if (!hit) return null;
  if (extend) return hit;
  const pr = hit.prNumber > 0 ? `PR #${hit.prNumber}` : "an open PR";
  throw new CommandError(
    `Parent \`${hit.branch}\` is already layer ${hit.position} of registered stack ${hit.stackId} (${hit.owner}/${hit.repo}, ${pr}).\n` +
      `Refusing to ${verb} a new layer onto that stack without an explicit opt-in.\n` +
      `• New independent stack: check out trunk and pass \`--onto <trunk>\` (e.g. \`mg stack create --onto main\`).\n` +
      `• Intentionally grow that stack: pass \`--extend\` on \`stack ${verb}\`.`,
    1,
    "registered_parent",
  );
}

export function stackShapeLine(input: { layers: number; base: string; extendedStack: boolean }): string {
  if (input.extendedStack) return `  Added ${input.layers === 1 ? "1 layer" : `${input.layers} layers`} to an existing stack (--extend).`;
  if (input.layers === 1) return `  A new single PR onto ${input.base}.`;
  return `  A new stack of ${input.layers} layers onto ${input.base}.`;
}

/** Parse `owner/repo#12` or `owner/repo 12`. */
export function parseAdoptTarget(args: string[]): { owner: string; repo: string; prNumber: number } {
  const joined = args.join(" ").trim();
  const hashMatch = /^([^/\s]+)\/([^#\s]+)#([1-9]\d*)$/.exec(joined);
  if (hashMatch) {
    return {
      owner: hashMatch[1]!,
      repo: hashMatch[2]!,
      prNumber: Number(hashMatch[3]),
    };
  }
  if (args.length >= 2) {
    const slash = /^([^/\s]+)\/([^/\s]+)$/.exec(args[0]!);
    const pr = Number(args[1]);
    if (slash && Number.isInteger(pr) && pr > 0) {
      return { owner: slash[1]!, repo: slash[2]!, prNumber: pr };
    }
  }
  throw new CommandError(`usage: mergestorm stack adopt <owner/repo>#<pr>`);
}

const stackCmd = (name: string, blurb: string): string =>
  `  ${ansi.brightGreen(name.padEnd(26))}${blurb}`;

/** Empty + populated bodies for the TTY `stack list` panel. */
export function buildStackListLines(stacks: StackDto[]): string[] {
  if (stacks.length === 0) {
    return [
      `  ${ansi.bold("None yet")}`,
      "  No registered stacks for this key.",
      "",
      `  ${ansi.bold("Author one")}`,
      stackCmd("stack create", "new layer on this branch"),
      "  commit, then  stack submit",
      "",
      `  ${ansi.bold("Or import")}`,
      stackCmd("stack adopt org/repo#12", "open GitHub chain"),
      "",
      ansi.dim("  Dashboard: https://mergestorm.ai/dashboard"),
    ];
  }
  const lines: string[] = [];
  for (const s of stacks) {
    lines.push(...formatStackHuman(s));
    lines.push("");
  }
  lines.push(ansi.dim("  create · submit · land <id> · q to close"));
  return lines;
}

/** Short per-stack policy suffixes: Auto land when on, overrides when pinned. */
export function stackPolicyLabels(
  s: Pick<StackDto, "autoEnqueueWhenReady" | "autoReviewOverride" | "autoPatchOverride" | "autoResolveConflictsOverride" | "autoFixCiOverride">,
): string[] {
  const labels: string[] = [];
  if (s.autoEnqueueWhenReady) labels.push("auto-land on");
  if (typeof s.autoReviewOverride === "boolean") {
    labels.push(`auto-review ${s.autoReviewOverride ? "on" : "off"}`);
  }
  if (typeof s.autoPatchOverride === "boolean") {
    labels.push(`auto-patch ${s.autoPatchOverride ? "on" : "off"}`);
  }
  if (typeof s.autoResolveConflictsOverride === "boolean") {
    labels.push(`auto-resolve-conflicts ${s.autoResolveConflictsOverride ? "on" : "off"}`);
  }
  if (typeof s.autoFixCiOverride === "boolean") {
    labels.push(`auto-fix-ci ${s.autoFixCiOverride ? "on" : "off"}`);
  }
  return labels;
}

function formatStackHuman(s: StackDto, includeLayers = true): string[] {
  const lines: string[] = [];
  lines.push(
    `  ${ansi.bold(`${s.owner}/${s.repo}`)}  trunk=${s.trunkBranch}` +
      stackPolicyLabels(s)
        .map((label) => `  ${label}`)
        .join(""),
  );
  lines.push(`  ${ansi.dim(s.id)}`);
  if (s.layers.length === 0) {
    lines.push(ansi.dim("    (no layers)"));
    return lines;
  }
  if (!includeLayers) return lines;
  for (const layer of s.layers) {
    const title = layer.title ? ` ${layer.title}` : "";
    const pr = layer.prNumber > 0 ? `#${layer.prNumber}` : "—";
    lines.push(
      `    ${String(layer.position).padStart(2)}  ${pr.padEnd(5)}  ${layer.state.padEnd(14)}  ${layer.branch}${title}`,
    );
  }
  return lines;
}

/** Per-open policy flags shared by create, submit, and adopt (`on|off` only). */
export type StackOpenPolicyFlags = {
  autoLand?: boolean;
  autoReview?: boolean;
  autoPatch?: boolean;
  autoResolveConflicts?: boolean;
  autoFixCi?: boolean;
};

const OPEN_POLICY_FLAGS: ReadonlyArray<{
  flag: string;
  key: keyof StackOpenPolicyFlags;
}> = [
  { flag: "--auto-land", key: "autoLand" },
  { flag: "--auto-review", key: "autoReview" },
  { flag: "--auto-patch", key: "autoPatch" },
  { flag: "--auto-resolve-conflicts", key: "autoResolveConflicts" },
  { flag: "--auto-fix-ci", key: "autoFixCi" },
];

/**
 * Consume one `--auto-* on|off` flag at `args[i]` (space or `=` form). Returns
 * the next index to scan, or null when `args[i]` is not a policy flag.
 */
function takeOpenPolicyFlag(
  args: string[],
  i: number,
  into: StackOpenPolicyFlags,
  verb: string,
): number | null {
  const a = args[i]!;
  for (const { flag, key } of OPEN_POLICY_FLAGS) {
    if (a === flag) {
      into[key] = parseOnOff(args[i + 1], flag, verb);
      return i + 2;
    }
    if (a.startsWith(`${flag}=`)) {
      into[key] = parseOnOff(a.slice(flag.length + 1), flag, verb);
      return i + 1;
    }
  }
  return null;
}

/** Wire policy for adopt from the parsed `on|off` flags; absent keys stay off the body. */
export function openPolicyPatch(flags: StackOpenPolicyFlags): StackPolicyPatch | undefined {
  const patch: StackPolicyPatch = {
    ...(typeof flags.autoLand === "boolean" ? { autoEnqueueWhenReady: flags.autoLand } : {}),
    ...(typeof flags.autoReview === "boolean" ? { autoReviewOverride: flags.autoReview } : {}),
    ...(typeof flags.autoPatch === "boolean" ? { autoPatchOverride: flags.autoPatch } : {}),
    ...(typeof flags.autoResolveConflicts === "boolean"
      ? { autoResolveConflictsOverride: flags.autoResolveConflicts }
      : {}),
    ...(typeof flags.autoFixCi === "boolean" ? { autoFixCiOverride: flags.autoFixCi } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** Parse `stack create` argv into options. Exported for tests. */
export function parseStackCreateArgs(args: string[]): {
  name?: string;
  onto?: string;
  trunk?: string;
  extend: boolean;
  autoLand?: boolean;
  autoReview?: boolean;
  autoPatch?: boolean;
  autoResolveConflicts?: boolean;
  autoFixCi?: boolean;
  asJson: boolean;
} {
  let name: string | undefined;
  let onto: string | undefined;
  let trunk: string | undefined;
  let extend = false;
  const policy: StackOpenPolicyFlags = {};
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") {
      asJson = true;
      continue;
    }
    if (a === "--extend") {
      extend = true;
      continue;
    }
    const next = takeOpenPolicyFlag(args, i, policy, "stack create");
    if (next !== null) {
      i = next - 1;
      continue;
    }
    if (a === "--onto") {
      const v = args[++i];
      if (!v) {
        throw new CommandError(
          "usage: mergestorm stack create [name] [--onto <branch>] [--trunk <branch>] [--extend]",
        );
      }
      onto = v;
      continue;
    }
    if (a.startsWith("--onto=")) {
      onto = a.slice("--onto=".length);
      continue;
    }
    if (a === "--trunk") {
      const v = args[++i];
      if (!v) {
        throw new CommandError(
          "usage: mergestorm stack create [name] [--onto <branch>] [--trunk <branch>] [--extend]",
        );
      }
      trunk = v;
      continue;
    }
    if (a.startsWith("--trunk=")) {
      trunk = a.slice("--trunk=".length);
      continue;
    }
    if (a.startsWith("-")) {
      throw new CommandError(`${STACK_USAGE}\nunknown flag: ${a}`);
    }
    if (name != null) {
      throw new CommandError(
        "usage: mergestorm stack create [name] [--onto <branch>] [--trunk <branch>] [--extend]",
      );
    }
    name = a;
  }
  return {
    name,
    onto,
    trunk,
    extend,
    autoLand: policy.autoLand,
    autoReview: policy.autoReview,
    autoPatch: policy.autoPatch,
    autoResolveConflicts: policy.autoResolveConflicts,
    autoFixCi: policy.autoFixCi,
    asJson,
  };
}

/** Parse `stack submit` argv. Exported for tests. */
export function parseStackSubmitArgs(args: string[]): {
  extend: boolean;
  autoLand?: boolean;
  autoReview?: boolean;
  autoPatch?: boolean;
  autoResolveConflicts?: boolean;
  autoFixCi?: boolean;
  rest: boolean;
  serverSide: boolean;
  asJson: boolean;
} {
  let extend = false;
  let rest = false;
  let serverSide = false;
  const policy: StackOpenPolicyFlags = {};
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") {
      asJson = true;
      continue;
    }
    if (a === "--extend") {
      extend = true;
      continue;
    }
    if (a === "--rest") {
      rest = true;
      continue;
    }
    if (a === "--server-side") {
      serverSide = true;
      continue;
    }
    const next = takeOpenPolicyFlag(args, i, policy, "stack submit");
    if (next !== null) {
      i = next - 1;
      continue;
    }
    throw new CommandError(
      "usage: mergestorm stack submit [--extend] [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off] [--rest] [--server-side] [--json]",
    );
  }
  return {
    extend,
    autoLand: policy.autoLand,
    autoReview: policy.autoReview,
    autoPatch: policy.autoPatch,
    autoResolveConflicts: policy.autoResolveConflicts,
    autoFixCi: policy.autoFixCi,
    rest,
    serverSide,
    asJson,
  };
}

function parseOnOff(raw: string | undefined, flag: string, verb: string): boolean {
  if (raw === "on") return true;
  if (raw === "off") return false;
  throw new CommandError(`usage: mergestorm ${verb} [${flag} on|off]`);
}

/** `stack set` overrides are tri-state: `default` writes null (follow the account flag). */
function parseOnOffDefault(
  raw: string | undefined,
  flag: string,
  verb: string,
): boolean | null {
  if (raw === "on") return true;
  if (raw === "off") return false;
  if (raw === "default") return null;
  throw new CommandError(`usage: mergestorm ${verb} [${flag} on|off|default]`);
}

export function parseStackAdoptArgs(args: string[]): {
  owner: string;
  repo: string;
  prNumber: number;
  autoLand?: boolean;
  autoReview?: boolean;
  autoPatch?: boolean;
  autoResolveConflicts?: boolean;
  autoFixCi?: boolean;
  asJson: boolean;
} {
  const targetArgs: string[] = [];
  const policy: StackOpenPolicyFlags = {};
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") {
      asJson = true;
      continue;
    }
    const next = takeOpenPolicyFlag(args, i, policy, "stack adopt <owner/repo>#<pr>");
    if (next !== null) {
      i = next - 1;
      continue;
    }
    if (a.startsWith("-")) {
      throw new CommandError(`${STACK_USAGE}\nunknown flag: ${a}`);
    }
    targetArgs.push(a);
  }
  const target = parseAdoptTarget(targetArgs);
  return {
    ...target,
    autoLand: policy.autoLand,
    autoReview: policy.autoReview,
    autoPatch: policy.autoPatch,
    autoResolveConflicts: policy.autoResolveConflicts,
    autoFixCi: policy.autoFixCi,
    asJson,
  };
}

export type StackSetArgs = {
  stackId: string;
  /** At least one of these is present. */
  autoLand?: boolean;
  autoReview?: boolean | null;
  autoPatch?: boolean | null;
  autoResolveConflicts?: boolean | null;
  autoFixCi?: boolean | null;
  asJson: boolean;
};

export function parseStackSetArgs(args: string[]): StackSetArgs {
  const usage =
    "usage: mergestorm stack set <stack-id> [--auto-land on|off] [--auto-review on|off|default] [--auto-patch on|off|default] [--auto-resolve-conflicts on|off|default] [--auto-fix-ci on|off|default] [--json]";
  const verb = "stack set <stack-id>";
  let stackId: string | undefined;
  let autoLand: boolean | undefined;
  let autoReview: boolean | null | undefined;
  let autoPatch: boolean | null | undefined;
  let autoResolveConflicts: boolean | null | undefined;
  let autoFixCi: boolean | null | undefined;
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--auto-land") {
      autoLand = parseOnOff(args[++i], "--auto-land", verb);
    } else if (arg.startsWith("--auto-land=")) {
      autoLand = parseOnOff(arg.slice("--auto-land=".length), "--auto-land", verb);
    } else if (arg === "--auto-review") {
      autoReview = parseOnOffDefault(args[++i], "--auto-review", verb);
    } else if (arg.startsWith("--auto-review=")) {
      autoReview = parseOnOffDefault(arg.slice("--auto-review=".length), "--auto-review", verb);
    } else if (arg === "--auto-patch") {
      autoPatch = parseOnOffDefault(args[++i], "--auto-patch", verb);
    } else if (arg.startsWith("--auto-patch=")) {
      autoPatch = parseOnOffDefault(arg.slice("--auto-patch=".length), "--auto-patch", verb);
    } else if (arg === "--auto-resolve-conflicts") {
      autoResolveConflicts = parseOnOffDefault(args[++i], "--auto-resolve-conflicts", verb);
    } else if (arg.startsWith("--auto-resolve-conflicts=")) {
      autoResolveConflicts = parseOnOffDefault(
        arg.slice("--auto-resolve-conflicts=".length),
        "--auto-resolve-conflicts",
        verb,
      );
    } else if (arg === "--auto-fix-ci") {
      autoFixCi = parseOnOffDefault(args[++i], "--auto-fix-ci", verb);
    } else if (arg.startsWith("--auto-fix-ci=")) {
      autoFixCi = parseOnOffDefault(arg.slice("--auto-fix-ci=".length), "--auto-fix-ci", verb);
    } else if (arg.startsWith("-") || stackId !== undefined) {
      throw new CommandError(usage);
    } else {
      stackId = arg;
    }
  }
  if (
    autoLand === undefined &&
    autoReview === undefined &&
    autoPatch === undefined &&
    autoResolveConflicts === undefined &&
    autoFixCi === undefined
  ) {
    throw new CommandError(usage);
  }
  return {
    stackId: requireStackId(stackId, usage),
    ...(autoLand !== undefined ? { autoLand } : {}),
    ...(autoReview !== undefined ? { autoReview } : {}),
    ...(autoPatch !== undefined ? { autoPatch } : {}),
    ...(autoResolveConflicts !== undefined ? { autoResolveConflicts } : {}),
    ...(autoFixCi !== undefined ? { autoFixCi } : {}),
    asJson,
  };
}

export function parseStackResetArgs(args: string[]): void {
  if (args.length !== 1 || args[0] !== "--force") {
    throw new CommandError(
      "usage: mergestorm stack reset --force\nClears only CLI-managed pre-submit state; branches, PRs, and registered stacks are unchanged.",
    );
  }
}

/** Injectable seams for unit tests. Production callers omit deps. */
export type StackCreateDeps = {
  cwd?: string;
  gitTopLevel?: typeof gitTopLevel;
  worktreeDirty?: typeof worktreeDirty;
  currentBranch?: typeof currentBranch;
  branchExists?: typeof branchExists;
  createBranchFromHead?: typeof createBranchFromHead;
  createBranchFrom?: typeof createBranchFrom;
  trunkStartRef?: typeof trunkStartRef;
  deleteBranch?: typeof deleteBranch;
  discoverTrunk?: typeof discoverTrunk;
  defaultLayerBranchName?: typeof defaultLayerBranchName;
  loadStackMeta?: typeof loadStackMeta;
  saveStackMeta?: typeof saveStackMeta;
  listStacks?: typeof listStacks;
  loadConfig?: typeof loadConfig;
  parseGithubOriginRepo?: typeof parseGithubOriginRepo;
};

export async function cmdStackCreate(
  args: string[],
  deps: StackCreateDeps = {},
): Promise<void> {
  const {
    name,
    onto,
    trunk: trunkFlag,
    extend,
    autoLand,
    autoReview,
    autoPatch,
    autoResolveConflicts,
    autoFixCi,
    asJson,
  } = parseStackCreateArgs(args);
  const cwd = deps.cwd ?? process.cwd();
  const gitTopLevelFn = deps.gitTopLevel ?? gitTopLevel;
  const worktreeDirtyFn = deps.worktreeDirty ?? worktreeDirty;
  const currentBranchFn = deps.currentBranch ?? currentBranch;
  const branchExistsFn = deps.branchExists ?? branchExists;
  const createBranchFromHeadFn = deps.createBranchFromHead ?? createBranchFromHead;
  const createBranchFromFn = deps.createBranchFrom ?? createBranchFrom;
  const trunkStartRefFn = deps.trunkStartRef ?? trunkStartRef;
  const deleteBranchFn = deps.deleteBranch ?? deleteBranch;
  const discoverTrunkFn = deps.discoverTrunk ?? discoverTrunk;
  const defaultLayerBranchNameFn = deps.defaultLayerBranchName ?? defaultLayerBranchName;
  const loadStackMetaFn = deps.loadStackMeta ?? loadStackMeta;
  const saveStackMetaFn = deps.saveStackMeta ?? saveStackMeta;
  const listStacksFn = deps.listStacks ?? listStacks;
  const loadConfigFn = deps.loadConfig ?? loadConfig;
  const parseOriginFn = deps.parseGithubOriginRepo ?? parseGithubOriginRepo;
  try {
    gitTopLevelFn(cwd);
  } catch {
    throw new CommandError(
      "Not in a git repository. Run `mg stack create` from inside the repository whose stack you want to author.",
    );
  }

  if (worktreeDirtyFn(cwd)) {
    throw new CommandError(
      "Working tree is dirty. Commit or stash changes before `stack create`.",
    );
  }

  let meta = await loadStackMetaFn(cwd);
  const trunk = trunkFlag?.trim() || meta?.trunk || discoverTrunkFn(cwd);
  if (!meta) {
    meta = emptyStackMeta(trunk);
  } else if (trunkFlag?.trim() && meta.trunk !== trunk) {
    throw new CommandError(
      `Stack trunk is ${meta.trunk}; refusing --trunk ${trunk}. Run \`mg stack reset --force\` to discard local pre-submit state.`,
    );
  }

  const checkedOut = currentBranchFn(cwd);
  if (extend && !onto?.trim() && !checkedOut) {
    throw new CommandError("Detached HEAD. Check out a branch (or pass --onto <branch>) to stack with --extend.");
  }
  const parentBranch = onto?.trim() || (extend && checkedOut ? checkedOut : trunk);
  assertExplicitStacking({
    parent: parentBranch,
    trunk,
    extend,
    stackCommand: `\`mg stack create ${name ?? "<name>"} --onto ${parentBranch} --extend\``,
    trunkCommand: `\`mg stack create ${name ?? "<name>"}\``,
  });
  let startRef: string | null = null;
  if (parentBranch === trunk && checkedOut !== trunk) {
    startRef = trunkStartRefFn(trunk, cwd);
    if (!startRef) throw new CommandError(`Trunk branch not found: ${trunk}`);
  } else if (!branchExistsFn(parentBranch, cwd)) {
    throw new CommandError(`Parent branch not found: ${parentBranch}`);
  } else if (parentBranch !== checkedOut) {
    startRef = parentBranch;
  }

  const branch = defaultLayerBranchNameFn(name);
  if (branchExistsFn(branch, cwd)) {
    throw new CommandError(`Branch already exists: ${branch}`);
  }

  if (trunkFlag?.trim() && !onto?.trim() && parentBranch !== trunk) {
    console.error(
      ansi.dim(
        `  note: --trunk ${trunk} does not change the parent; new layer parents onto \`${parentBranch}\`. ` +
          `Pass \`--onto ${trunk}\` for a fresh stack from trunk.`,
      ),
    );
  }

  // Block silent attach onto an already-submitted stack tip (requires --extend).
  // --trunk is user metadata, so a registered tip must not be able to masquerade
  // as trunk — always consult the stacks API rather than trusting parent === trunk.
  // Best-effort: API/key failures degrade to a warning so create stays local.
  const origin = parseOriginFn(cwd);
  let registeredHit: RegisteredParentHit | null = null;
  if (origin) {
    try {
      const cfg = await loadConfigFn();
      const registered = await listRegisteredStacksRetryingOnce(listStacksFn, cfg);
      registeredHit = assertMayParentOntoRegistered(
        parentBranch,
        registered,
        extend,
        "create",
        origin.owner,
        origin.repo,
      );
    } catch (err) {
      if (err instanceof CommandError && err.code === "registered_parent") throw err;
      console.error(
        ansi.dim(
          `  warning: could not check registered stacks (${err instanceof Error ? err.message : String(err)}); ` +
            `skipping --extend guard. Pass --extend if you intend to grow an open stack.`,
        ),
      );
    }
  } else {
    console.error(
      ansi.dim(
        "  warning: could not determine GitHub owner/repo from `origin`; skipping --extend guard. Pass --extend if you intend to grow an open stack.",
      ),
    );
  }
  if (parentBranch === trunk && extend && !registeredHit) {
    throw new CommandError(
      "`--extend` is only valid when parenting onto a registered stack layer, not trunk. Omit --extend (or pass --onto <tip> --extend).",
    );
  }

  try {
    meta = selectStackForCreate(meta, parentBranch);
    meta = setActivePolicy(meta, {
      autoEnqueueWhenReady: autoLand,
      autoReviewOverride: autoReview,
      autoPatchOverride: autoPatch,
      autoResolveConflictsOverride: autoResolveConflicts,
      autoFixCiOverride: autoFixCi,
    });
  } catch (err) {
    throw new CommandError(err instanceof Error ? err.message : String(err));
  }

  try {
    if (startRef) createBranchFromFn(branch, startRef, cwd);
    else createBranchFromHeadFn(branch, cwd);
  } catch (err) {
    throw new CommandError(err instanceof Error ? err.message : String(err));
  }

  try {
    meta = appendLayer(meta, { branch, parentBranch });
    await saveStackMetaFn(meta, cwd);
  } catch (err) {
    try { deleteBranchFn(branch, cwd); } catch { /* rollback best-effort */ }
    throw new CommandError(err instanceof Error ? err.message : String(err));
  }

  const layers = activeLayers(meta);
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          branch,
          parentBranch,
          trunk: meta.trunk,
          extend: Boolean(registeredHit),
          active: meta.active,
          stacks: meta.stacks.length,
          layers,
          meta,
        },
        null,
        2,
      ),
    );
    return;
  }
  const created: string[] = [
    ansi.brightGreen(
      parentBranch === meta.trunk
        ? `  Created ${branch}: a new single PR onto ${parentBranch}${startRef ? ` (branched from ${startRef})` : ""}`
        : `  Created ${branch}: a layer stacked on ${parentBranch} (--extend)`,
    ),
  ];
  if (registeredHit) {
    created.push(
      ansi.dim(
        `  extending registered stack ${registeredHit.stackId}` +
          (registeredHit.prNumber > 0 ? ` (from #${registeredHit.prNumber})` : ""),
      ),
    );
  }
  created.push(
    ansi.dim(
      `  trunk: ${meta.trunk} · local stacks: ${meta.stacks.length} · active layers: ${layers.length}`,
    ),
  );
  created.push(ansi.dim("  authoring state: managed automatically outside the repository"));
  await present("Stack", created);
}

/** Injectable seams for unit tests (STRUCT-04). Production callers omit deps. */
export async function issueReviewModeFor(
  cfg: Awaited<ReturnType<typeof loadConfig>>,
  owner: string,
  repo: string,
): Promise<IssueReviewMode> {
  const served = await getIssueReviewMode(cfg, { owner, repo }, { timeoutMs: STACK_GUARD_TIMEOUT_MS });
  if (served) return served;
  const settings = await getSettings(cfg, { timeoutMs: STACK_GUARD_TIMEOUT_MS, repository: { owner, repo } });
  if (!settings) throw new CommandError("Could not read the account settings");
  const repos = await listRepoSettings(pinAnswered(cfg), { timeoutMs: STACK_GUARD_TIMEOUT_MS });
  const row = repos.find((r) => r.owner.toLowerCase() === owner.toLowerCase() && r.repo.toLowerCase() === repo.toLowerCase());
  const account = settings as { issue_review_enabled?: unknown; issue_auto_review_enabled?: unknown };
  const on = typeof row?.issue_review_enabled === "boolean" ? row.issue_review_enabled : account.issue_review_enabled === true;
  if (!on) return "off";
  const auto = typeof row?.issue_auto_review_enabled === "boolean" ? row.issue_auto_review_enabled : account.issue_auto_review_enabled !== false;
  return auto ? "auto" : "mention";
}

export type IssueGateLayer = { branch: string; texts: string[] };

export type IssueGateDeps = {
  getIssueReview?: typeof getIssueReview;
  issueReviewMode?: typeof issueReviewModeFor;
};

export async function assertLinkedIssuesApproved(
  input: {
    cfg: Awaited<ReturnType<typeof loadConfig>>;
    owner: string;
    repo: string;
    layers: readonly IssueGateLayer[];
    warn: (line: string) => void;
  },
  deps: IssueGateDeps = {},
): Promise<void> {
  const { cfg, owner, repo, layers, warn } = input;
  if (layers.length === 0) return;
  const getIssueReviewFn = deps.getIssueReview ?? getIssueReview;
  const unverified = (err: unknown) => {
    if (isTeamRefusal(err)) return err;
    if (err instanceof CommandError && (err.code === "auth_invalid" || err.code === "missing_api_key" || err.code === "rate_limited")) return err;
    return new CommandError(
      `Could not verify the Vortex reviews of the linked issues (${err instanceof Error ? err.message : String(err)}); ` +
        "refusing to submit. Retry when the API is reachable.",
    );
  };
  const linked = layers.map((layer) => ({ branch: layer.branch, numbers: linkedIssueNumbers({ owner, repo }, ...layer.texts) }));
  const statuses: IssueReviewStatus[] = [];
  for (const number of [...new Set(linked.flatMap((layer) => layer.numbers))].sort((a, b) => a - b)) {
    let status: IssueReviewStatus | null;
    try {
      status = await getIssueReviewFn(cfg, { owner, repo, number }, { timeoutMs: STACK_GUARD_TIMEOUT_MS });
    } catch (err) {
      throw unverified(err);
    }
    if (!status) {
      warn(ansi.dim("  This Mergestorm server does not check issue reviews yet; submitting without the issue gate."));
      continue;
    }
    statuses.push(status);
  }
  const unlinked = linked.filter((layer) => layer.numbers.length === 0);
  if (unlinked.length > 0) {
    let mode: IssueReviewMode;
    try {
      mode = await (deps.issueReviewMode ?? issueReviewModeFor)(cfg, owner, repo);
    } catch (err) {
      throw unverified(err);
    }
    if (mode === "auto") {
      throw new CommandError(
        [
          `Issue reviews are on for ${owner}/${repo}, and ${unlinked.map((layer) => layer.branch).join(", ")} links no issue.`,
          "Open one with `mergestorm issue create --title <problem> --wait`, reply once to any blocking points in the Vortex review,",
          "then add `Fixes #N` to the tip commit message and submit again.",
        ].join("\n"),
        REVIEW_EXIT.failed,
        "issue_not_approved",
        { reason: NO_LINKED_ISSUE },
      );
    }
  }
  const blocking = statuses.filter(issueReviewBlocksPr);
  if (blocking.length > 0) throw issueNotApprovedError(blocking);
}

export type StackSubmitDeps = {
  cwd?: string;
  gitTopLevel?: (cwd?: string) => string;
  loadStackMeta?: typeof loadStackMeta;
  saveStackMeta?: typeof saveStackMeta;
  parseGithubOriginRepo?: typeof parseGithubOriginRepo;
  ghReady?: (cwd?: string) => boolean;
  branchExists?: typeof branchExists;
  fetchRemoteBranch?: typeof fetchRemoteBranch;
  pushBranch?: typeof pushBranch;
  findOpenPrNumber?: typeof findOpenPrNumber;
  commitsAheadOf?: typeof commitsAheadOf;
  tipCommitSubject?: typeof tipCommitSubject;
  tipCommitMessage?: typeof tipCommitMessage;
  buildPrBodyFromCommit?: typeof buildPrBodyFromCommit;
  createPrs?: typeof createPrs;
  findStackPull?: typeof findStackPull;
  openStackPull?: typeof openStackPull;
  claimStackPulls?: typeof claimStackPulls;
  publishBranchServerSide?: typeof publishBranchServerSide;
  getStackPublication?: typeof getStackPublication;
  setStackPolicy?: typeof setStackPolicy;
  loadConfig?: typeof loadConfig;
  listStacks?: typeof listStacks;
  adoptStack?: typeof adoptStack;
  ensureUpperPark?: typeof ensureUpperPark;
  env?: NodeJS.ProcessEnv;
} & IssueGateDeps;

export async function cmdStackSubmit(
  args: string[],
  deps: StackSubmitDeps = {},
): Promise<void> {
  const { extend, autoLand, autoReview, autoPatch, autoResolveConflicts, autoFixCi, rest, serverSide, asJson } =
    parseStackSubmitArgs(args);
  const api: GithubApi = rest ? "rest" : githubApiFromEnv(deps.env ?? process.env);
  const progress = (message: string) => {
    if (asJson) console.error(message);
    else console.log(message);
  };
  const cwd = deps.cwd ?? process.cwd();
  const gitTopLevelFn = deps.gitTopLevel ?? gitTopLevel;
  const loadStackMetaFn = deps.loadStackMeta ?? loadStackMeta;
  const saveStackMetaFn = deps.saveStackMeta ?? saveStackMeta;
  const parseOriginFn = deps.parseGithubOriginRepo ?? parseGithubOriginRepo;
  const ghReadyFn = deps.ghReady ?? ghReady;
  const branchExistsFn = deps.branchExists ?? branchExists;
  const fetchRemoteBranchFn = deps.fetchRemoteBranch ?? fetchRemoteBranch;
  const pushBranchFn = deps.pushBranch ?? pushBranch;
  const findOpenPrNumberFn = deps.findOpenPrNumber ?? findOpenPrNumber;
  const commitsAheadOfFn = deps.commitsAheadOf ?? commitsAheadOf;
  const tipCommitSubjectFn = deps.tipCommitSubject ?? tipCommitSubject;
  const tipCommitMessageFn = deps.tipCommitMessage ?? tipCommitMessage;
  const buildPrBodyFn = deps.buildPrBodyFromCommit ?? buildPrBodyFromCommit;
  const createPrsFn = deps.createPrs ?? createPrs;
  const findStackPullFn = deps.findStackPull ?? findStackPull;
  const openStackPullFn = deps.openStackPull ?? openStackPull;
  const claimStackPullsFn = deps.claimStackPulls ?? claimStackPulls;
  const loadConfigFn = deps.loadConfig ?? loadConfig;
  const listStacksFn = deps.listStacks ?? listStacks;
  const adoptStackFn = deps.adoptStack ?? adoptStack;
  const ensureUpperParkFn = deps.ensureUpperPark ?? ensureUpperPark;

  try {
    gitTopLevelFn(cwd);
  } catch {
    throw new CommandError(
      "Not in a git repository. Run `mg stack submit` from inside the repo whose stack you want to push.",
    );
  }
  const meta = await loadStackMetaFn(cwd);
  const layers = meta ? activeLayers(meta) : [];
  if (!meta || layers.length === 0) {
    throw new CommandError(
      "No local stack layers. Run `mg stack create` (then commit your code) before `stack submit`.",
    );
  }
  const origin = parseOriginFn(cwd);
  if (!origin) {
    throw new CommandError(
      "Could not parse GitHub owner/repo from `origin`. Set a github.com remote and retry.",
    );
  }
  const { owner, repo } = origin;

  type PrOpener = {
    findOpen: (branch: string) => Promise<number | null>;
    create: (prs: readonly NewPr[]) => Promise<{ number: number; created: boolean }[]>;
  };
  let opener: PrOpener;
  if (!serverSide && ghReadyFn(cwd)) {
    opener = {
      findOpen: async (branch) => findOpenPrNumberFn(owner, repo, branch, cwd, { api }),
      create: async (prs) =>
        createPrsFn({ owner, repo, prs, cwd, api }).map((number) => ({ number, created: true })),
    };
  } else {
    const apiCfg = await loadConfigFn();
    opener = {
      findOpen: (branch) => findStackPullFn(apiCfg, { owner, repo, head: branch }),
      create: async (prs) => {
        const rows: { number: number; created: boolean }[] = [];
        for (const pr of prs) {
          const row = await openStackPullFn(apiCfg, { owner, repo, ...pr });
          rows.push({ number: row.number, created: row.created });
        }
        return rows;
      },
    };
  }

  // Safety net: refuse submit that would open/register onto a registered tip
  // without --extend. Check every layer's parent (mid-stack layers from older
  // local state must not sail through), scoped to this repo, and fail closed
  // when the API cannot be consulted — otherwise the attach happens anyway.
  // meta.trunk is user metadata, so it must not exempt a registered tip from
  // the check (a tip can masquerade as trunk via --trunk at create).
  const parents = [...new Set(layers.map((l) => l.parentBranch || meta.trunk))];
  let registeredHits = 0;
  let registered: StackDto[] = [];
  try {
    const cfg = await loadConfigFn();
    registered = await listRegisteredStacksRetryingOnce(listStacksFn, cfg);
    for (const parent of parents) {
      if (assertMayParentOntoRegistered(parent, registered, extend, "submit", owner, repo)) {
        registeredHits += 1;
      }
    }
  } catch (err) {
    if (err instanceof CommandError && err.code === "registered_parent") throw err;
    throw new CommandError(
      `Could not verify that the stack parents onto registered stacks (${err instanceof Error ? err.message : String(err)}); ` +
        `refusing to submit. If a layer grows a registered stack, pass --extend (retry when the API is reachable).`,
    );
  }
  if (extend && registeredHits === 0 && parents.every((p) => p === meta.trunk)) {
    throw new CommandError(
      "`--extend` is only valid when a layer parents onto a registered stack layer, not trunk.",
    );
  }

  const plans = planSubmitLayerBases({
    layers,
    trunk: meta.trunk,
    registered,
    owner,
    repo,
  });

  // Explicit submit flags win; otherwise a fresh (unregistered) stack carries
  // the choices remembered at `stack create`. Joining a registered stack
  // never replays stored create-time flags onto it.
  const stored = meta.stacks[meta.active];
  const freshStack = plans.every((plan) => plan.stackId === null);
  const pick = (
    flag: boolean | undefined,
    remembered: boolean | undefined,
  ): boolean | undefined =>
    typeof flag === "boolean"
      ? flag
      : freshStack && typeof remembered === "boolean"
        ? remembered
        : undefined;
  const policy = openPolicyPatch({
    autoLand: pick(autoLand, stored?.autoEnqueueWhenReady),
    autoReview: pick(autoReview, stored?.autoReviewOverride),
    autoPatch: pick(autoPatch, stored?.autoPatchOverride),
    autoResolveConflicts: pick(autoResolveConflicts, stored?.autoResolveConflictsOverride),
    autoFixCi: pick(autoFixCi, stored?.autoFixCiOverride),
  });

  const existingPrs = new Map<string, number | null>();
  for (const plan of plans) {
    existingPrs.set(plan.branch, await opener.findOpen(plan.branch));
  }

  await assertLinkedIssuesApproved(
    {
      cfg: await loadConfigFn(),
      owner,
      repo,
      layers: plans
        .filter((plan) => existingPrs.get(plan.branch) == null)
        .map((plan) => {
          if (!branchExistsFn(plan.branch, cwd)) {
            throw new CommandError(`Stack layer branch missing locally: ${plan.branch}`);
          }
          const message = tipCommitMessageFn(plan.branch, cwd);
          return { branch: plan.branch, texts: [message, buildPrBodyFn(message)] };
        }),
      warn: progress,
    },
    deps,
  );

  const newHeads = plans
    .filter((plan) => existingPrs.get(plan.branch) == null)
    .map((plan) => plan.branch);
  if (newHeads.length > 0) {
    try {
      const config = await loadConfigFn();
      for (let i = 0; i < newHeads.length; i += 20) {
        await claimStackPullsFn(config, { owner, repo, heads: newHeads.slice(i, i + 20) });
      }
    } catch (err) {
      progress(
        ansi.dim(
          `  Could not hold the new PRs off the dashboard until adopt (${err instanceof Error ? err.message : String(err)}); continuing.`,
        ),
      );
    }
  }

  if (serverSide) {
    const parked = plans.find((plan) => plan.githubBase == null);
    if (parked) {
      throw new CommandError(
        `Layer ${parked.branch} opens onto a park freeze, which --server-side does not mint. ` +
          `Submit the first two layers with --server-side, then add this layer once they are registered.`,
        1,
        "unsupported_publication",
      );
    }
    const publishFn = deps.publishBranchServerSide ?? publishBranchServerSide;
    const publicationFn = deps.getStackPublication ?? getStackPublication;
    const config = await loadConfigFn();
    const remoteHeads = new Map<string, string>();
    const published: Array<{ branch: string; base: string; prNumber: number; created: boolean; head: string; tree: string }> = [];
    let publishedStackId: string | null = null;
    let publishedAutoPatch: boolean | null = null;
    for (const plan of plans) {
      if (!branchExistsFn(plan.branch, cwd)) {
        throw new CommandError(`Stack layer branch missing locally: ${plan.branch}`);
      }
      const base = plan.githubBase as string;
      let parentHead: { localBaseRef: string; remoteBaseSha: string } | null = null;
      if (plan.gitParent !== meta.trunk) {
        const remoteBaseSha =
          remoteHeads.get(plan.gitParent) ??
          (await publicationFn(config, { owner, repo, branch: plan.gitParent })).head?.sha;
        if (!remoteBaseSha) {
          throw new CommandError(`Parent branch ${plan.gitParent} is not on GitHub yet; publish it first.`);
        }
        parentHead = { localBaseRef: plan.gitParent, remoteBaseSha };
      }
      progress(ansi.dim(`  Publishing ${plan.branch} → ${base} through Mergestorm …`));
      const result = await publishFn({
        cfg: config,
        cwd,
        owner,
        repo,
        branch: plan.branch,
        baseBranch: base,
        ...(parentHead ?? {}),
        title: tipCommitSubjectFn(plan.branch, cwd),
        body: buildPrBodyFn(tipCommitMessageFn(plan.branch, cwd)),
        ...(typeof policy?.autoEnqueueWhenReady === "boolean" ? { autoLand: policy.autoEnqueueWhenReady } : {}),
      });
      remoteHeads.set(plan.branch, result.head.sha);
      publishedStackId = result.stack.id;
      publishedAutoPatch = result.stack.autoPatchOverride;
      published.push({
        branch: plan.branch,
        base: result.baseBranch,
        prNumber: result.pr.number,
        created: result.pr.created,
        head: result.head.sha,
        tree: result.head.tree,
      });
    }
    const { autoEnqueueWhenReady: _autoLand, ...otherOverrides } = policy ?? {};
    if (publishedStackId && Object.keys(otherOverrides).length > 0) {
      await (deps.setStackPolicy ?? setStackPolicy)(publishedStackId, otherOverrides, config);
    }
    await saveStackMetaFn(removeActiveStack(meta), cwd);
    const watch = publishedStackId ? openStackWatch(publishedStackId) : null;
    if (asJson) {
      console.log(
        JSON.stringify(
          { owner, repo, layers: published, stackId: publishedStackId, trunk: meta.trunk, chain: null, serverSide: true, autoPatchOverride: otherOverrides.autoPatchOverride ?? publishedAutoPatch, watch },
          null,
          2,
        ),
      );
      return;
    }
    const lines = published.map((row) =>
      ansi.brightGreen(`  #${row.prNumber}  ${row.branch} → ${row.base}  (${row.created ? "opened" : "exists"}, head ${row.head.slice(0, 12)})`),
    );
    lines.push(ansi.brightGreen(stackShapeLine({ layers: layers.length, base: plans[0]?.githubBase ?? meta.trunk, extendedStack: registeredHits > 0 })));
    if (publishedStackId) lines.push(ansi.brightGreen(`  Registered stack ${publishedStackId}`));
    lines.push(ansi.dim("  Dashboard: https://mergestorm.ai/dashboard"));
    if (watch) lines.push(...stackWatchTextLines(watch).map((line) => `  ${line}`));
    await present("Stack", lines);
    return;
  }

  for (const layer of layers) {
    if (!branchExistsFn(layer.branch, cwd)) {
      throw new CommandError(`Stack layer branch missing locally: ${layer.branch}`);
    }
    progress(ansi.dim(`  Pushing ${layer.branch} …`));
    try {
      pushBranchFn(layer.branch, cwd);
    } catch (err) {
      throw new CommandError(err instanceof Error ? err.message : String(err));
    }
  }

  type OpenedLayer = { branch: string; base: string; prNumber: number; created: boolean };
  const opened: OpenedLayer[] = [];
  const pendingPark = plans.filter(
    (plan) => existingPrs.get(plan.branch) == null && plan.githubBase == null,
  );

  const prepareLayerPr = (branch: string, base: string): NewPr => {
    const aheadRef = isMgParkBranch(base) ? `origin/${base}` : base;
    if (isMgParkBranch(base)) {
      try {
        fetchRemoteBranchFn(base, cwd);
      } catch (err) {
        throw new CommandError(
          `Could not fetch park base \`${base}\` (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
    } else if (!branchExistsFn(base, cwd)) {
      throw new CommandError(`Stack base branch missing locally: ${base}`);
    }
    let ahead: number;
    try {
      ahead = commitsAheadOfFn(aheadRef, branch, cwd);
    } catch (err) {
      throw new CommandError(err instanceof Error ? err.message : String(err));
    }
    if (ahead < 1) {
      throw new CommandError(
        `No commits on \`${branch}\` ahead of \`${base}\`. ` +
          `Commit your changes, then retry \`mg stack submit\`.`,
      );
    }
    return {
      base,
      head: branch,
      title: tipCommitSubjectFn(branch, cwd),
      body: buildPrBodyFn(tipCommitMessageFn(branch, cwd)),
    };
  };

  const openLayerWave = async (
    wave: readonly { branch: string; base: string }[],
  ): Promise<OpenedLayer[]> => {
    const rows: OpenedLayer[] = [];
    const pending: { index: number; pr: NewPr }[] = [];
    for (const { branch, base } of wave) {
      const existing = existingPrs.get(branch) ?? null;
      if (existing != null) {
        progress(ansi.dim(`  PR #${existing} already open for ${branch}`));
        rows.push({ branch, base, prNumber: existing, created: false });
        continue;
      }
      pending.push({ index: rows.length, pr: prepareLayerPr(branch, base) });
      rows.push({ branch, base, prNumber: 0, created: true });
    }
    if (pending.length === 0) return rows;
    for (const { pr } of pending) {
      progress(ansi.dim(`  Opening PR ${pr.head} → ${pr.base} …`));
    }
    const numbers = await opener.create(pending.map((p) => p.pr));
    if (numbers.length !== pending.length) {
      throw new CommandError(
        `GitHub returned ${numbers.length} PR numbers for ${pending.length} new pull requests.`,
      );
    }
    pending.forEach(({ index }, i) => {
      rows[index]!.prNumber = numbers[i]!.number;
      rows[index]!.created = numbers[i]!.created;
    });
    return rows;
  };

  opened.push(
    ...(await openLayerWave(
      plans
        .filter((plan) => plan.githubBase != null || existingPrs.get(plan.branch) != null)
        .map((plan) => ({ branch: plan.branch, base: plan.githubBase ?? plan.gitParent })),
    )),
  );

  const cfg = await loadConfigFn();
  type AdoptPayload = {
    error?: string;
    stack?: { id?: string; trunkBranch?: string } | null;
    chain?: unknown[];
  };
  let adoptData: AdoptPayload | null = null;
  let stackId = plans.find((plan) => plan.stackId)?.stackId ?? null;

  const registerPr = async (prNumber: number): Promise<void> => {
    progress(ansi.dim(`  Registering stack via import (${owner}/${repo}#${prNumber}) …`));
    const body = await adoptStackFn(owner, repo, prNumber, cfg, policy);
    if (typeof body !== "object" || body === null) {
      throw new CommandError("Unexpected response shape from adopt API");
    }
    const data = body as AdoptPayload;
    if (data.error) {
      throw new CommandError(data.error);
    }
    if (!data.stack) {
      throw new CommandError("Stack was not registered");
    }
    adoptData = data;
    if (typeof data.stack.id === "string" && data.stack.id) {
      stackId = data.stack.id;
    }
  };

  if (pendingPark.length > 0) {
    if (opened.length > 0) {
      await registerPr(opened[0]!.prNumber);
    }
    if (!stackId) {
      throw new CommandError(
        "Cannot mint a park freeze before the stack is registered. Open layers 1–2 first, then retry.",
      );
    }
    progress(ansi.dim(`  Ensuring upper-park freeze for stack ${stackId} …`));
    const park = await ensureUpperParkFn(stackId, cfg);
    opened.push(
      ...(await openLayerWave(
        pendingPark.map((plan) => ({ branch: plan.branch, base: park.freezeBranch })),
      )),
    );
    await registerPr(opened[opened.length - 1]!.prNumber);
  } else {
    await registerPr(opened[0]!.prNumber);
  }

  const data = adoptData!;

  // Drop the submitted local stack so the next create onto trunk starts fresh.
  await saveStackMetaFn(removeActiveStack(meta), cwd);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          owner,
          repo,
          layers: opened,
          stackId: stackId ?? null,
          trunk: data.stack?.trunkBranch ?? meta.trunk,
          chain: data.chain ?? null,
          watch: stackId ? openStackWatch(stackId) : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  const summary: string[] = [];
  for (const row of opened) {
    const verb = row.created ? "opened" : "exists";
    summary.push(
      ansi.brightGreen(
        `  #${row.prNumber}  ${row.branch} → ${row.base}  (${verb})`,
      ),
    );
  }
  summary.push(ansi.brightGreen(stackShapeLine({ layers: layers.length, base: plans[0]?.githubBase ?? meta.trunk, extendedStack: registeredHits > 0 })));
  const adoptedTrunk = data.stack?.trunkBranch;
  if (adoptedTrunk?.startsWith("mg-stack-")) {
    summary.push(
      ansi.dim(`  Bottom base is now ${adoptedTrunk} (Mergestorm-owned trunk). Leave it.`),
    );
  }
  if (stackId) {
    summary.push(ansi.brightGreen(`  Registered stack ${stackId}`));
  } else {
    summary.push(ansi.dim("  Stack registration returned no stack ID"));
  }
  summary.push(ansi.dim("  Dashboard: https://mergestorm.ai/dashboard"));
  if (stackId) summary.push(...stackWatchTextLines(openStackWatch(stackId)).map((line) => `  ${line}`));
  await present("Stack", summary);
}

export function parseStackPublishArgs(args: string[]): {
  branch?: string;
  base?: string;
  title?: string;
  replaceHead?: string;
  autoLand?: boolean;
  extend: boolean;
  status: boolean;
  asJson: boolean;
} {
  const usage =
    "usage: mergestorm stack publish [--branch <branch>] [--base <branch>] [--extend] [--title <title>] [--replace-head <sha>] [--auto-land on|off] [--status] [--json]";
  const out: ReturnType<typeof parseStackPublishArgs> = { extend: false, status: false, asJson: false };
  const valued: Record<string, "branch" | "base" | "title" | "replaceHead"> = {
    "--branch": "branch",
    "--base": "base",
    "--title": "title",
    "--replace-head": "replaceHead",
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") {
      out.asJson = true;
      continue;
    }
    if (a === "--status") {
      out.status = true;
      continue;
    }
    if (a === "--extend") {
      out.extend = true;
      continue;
    }
    if (a === "--auto-land") {
      out.autoLand = parseOnOff(args[++i], "--auto-land", "stack publish");
      continue;
    }
    const key = valued[a];
    const value = args[i + 1];
    if (!key || !value || value.startsWith("--")) throw new CommandError(usage, REVIEW_EXIT.usage, "usage");
    out[key] = value;
    i += 1;
  }
  if (out.replaceHead && !/^[0-9a-f]{40}$/.test(out.replaceHead)) {
    throw new CommandError("--replace-head takes the full 40-character commit SHA the branch has on GitHub.", REVIEW_EXIT.usage, "usage");
  }
  return out;
}

export type StackPublishDeps = WorkingBranchDeps & { cwd?: string };

export async function cmdStackPublish(args: string[], deps: StackPublishDeps = {}): Promise<void> {
  const parsed = parseStackPublishArgs(args);
  const { cwd, ...publishDeps } = deps;
  const target = {
    ...(cwd ? { cwd } : {}),
    ...(parsed.branch ? { branch: parsed.branch } : {}),
    ...(parsed.base ? { base: parsed.base } : {}),
  };
  if (parsed.status) {
    const status = await workingBranchPublication(target, publishDeps);
    if (parsed.asJson) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    await present("Stack", [
      `  ${status.branch}: ${status.state}`,
      ...(status.head ? [ansi.dim(`  head ${status.head.sha} (tree ${status.head.tree ?? "unknown"})`)] : []),
      ...(status.pr ? [ansi.dim(`  #${status.pr.number} → ${status.pr.base}  ${status.pr.url}`)] : []),
      ...(status.stack
        ? [ansi.dim(`  stack ${status.stack.id}  auto-patch ${status.stack.autoPatchOverride === null ? "default" : status.stack.autoPatchOverride ? "on" : "off"}  auto-land ${status.stack.autoLand ? "on" : "off"}`)]
        : []),
    ]);
    return;
  }
  const result = await publishWorkingBranch(
    {
      ...target,
      ...(parsed.title ? { title: parsed.title } : {}),
      ...(typeof parsed.autoLand === "boolean" ? { autoLand: parsed.autoLand } : {}),
      ...(parsed.replaceHead ? { replaceHead: parsed.replaceHead } : {}),
      extend: parsed.extend,
    },
    publishDeps,
  );
  const watch = openStackWatch(result.stack.id);
  if (parsed.asJson) {
    console.log(JSON.stringify({ ...result, watch }, null, 2));
    return;
  }
  const moved = result.branchCreated ? "created" : result.branchUpdated ? "updated" : "already current";
  await present("Stack", [
    ansi.brightGreen(`  ${result.branch} ${moved} at ${result.head.sha.slice(0, 12)} (tree ${result.head.tree.slice(0, 12)})`),
    ansi.brightGreen(`  #${result.pr.number}  ${result.branch} → ${result.baseBranch}  (${result.pr.created ? "opened" : "exists"})  ${result.pr.url}`),
    ansi.brightGreen(
      result.stacked ? `  A layer stacked on ${result.baseBranch}.` : `  A single PR onto ${result.baseBranch}.`,
    ),
    ansi.brightGreen(`  Registered stack ${result.stack.id}`),
    ...stackWatchTextLines(watch).map((line) => `  ${line}`),
  ]);
}

async function cmdStackReset(args: string[]): Promise<void> {
  parseStackResetArgs(args);
  await resetStackMeta(process.cwd());
  await present("Stack", [
    ansi.brightGreen(
      "  Cleared CLI-managed pre-submit stack state. Branches, PRs, and registered stacks were not changed.",
    ),
  ]);
}

async function cmdStackList(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const cfg = await loadConfig();
  const stacks = await listStacks(cfg);
  const workspace = await workspaceInUse(cfg);
  if (asJson) {
    console.log(JSON.stringify({ stacks, ...workspaceField(workspace) }, null, 2));
    return;
  }
  if (canBrowse()) {
    await runLineTabsBrowser({
      tabs: [{ id: "yours", label: "Stacks", lines: [...workspaceLines(workspace), ...buildStackListLines(stacks)] }],
    });
    return;
  }
  if (stacks.length === 0) {
    await present("Stacks", [
      ansi.dim("  No stacks yet. Author with `stack create` → commit → `stack submit`."),
      ansi.dim("  Import an existing chain only: `stack adopt owner/repo#pr`"),
      ansi.dim("  Dashboard: https://mergestorm.ai/dashboard"),
      ...workspaceLines(workspace),
    ]);
    return;
  }
  const listed: string[] = [];
  for (const s of stacks) {
    listed.push(...formatStackHuman(s), "");
  }
  listed.push(ansi.dim("  Dashboard: https://mergestorm.ai/dashboard"), ...workspaceLines(workspace));
  await present("Stacks", listed);
}

export async function cmdStackWait(
  args: string[],
  deps: {
    loadConfig?: typeof loadConfig;
    pollStackWatch?: typeof pollStackWatch;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const usage = "usage: mergestorm stack wait <stack-id> [--json] [--timeout <s>]";
  const positional: string[] = [];
  let timeoutS = 45;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") continue;
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const value = arg === "--timeout" ? args[++i] : arg.slice("--timeout=".length);
      timeoutS = value?.trim() ? Number(value) : NaN;
      if (!Number.isFinite(timeoutS) || timeoutS < 0 || timeoutS > 300) {
        throw new CommandError(`${usage}\n--timeout must be between 0 and 300 seconds`, REVIEW_EXIT.usage, "usage");
      }
    } else if (arg.startsWith("-")) {
      throw new CommandError(usage, REVIEW_EXIT.usage, "usage");
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) throw new CommandError(usage, REVIEW_EXIT.usage, "usage");
  const stackId = requireStackId(positional[0], usage);
  const cfg = await (deps.loadConfig ?? loadConfig)();
  const print = (envelope: StackWatchEnvelope, retryAfterSeconds?: number) => console.log(args.includes("--json")
    ? JSON.stringify({
      ...envelope,
      ...(retryAfterSeconds !== undefined ? { retry_after_seconds: retryAfterSeconds } : {}),
    }, null, 2)
    : [
      `Stack ${envelope.stackId} · ${envelope.status}${stackBlockersSummary(envelope.blocker && envelope.prNumber != null ? { prNumber: envelope.prNumber, blocker: envelope.blocker } : null, envelope.issues, envelope.busy, envelope.landGatePending ?? null, envelope.actAfter ?? null, envelope.queueWait ?? null)}${envelope.assessment === "unavailable" ? " · assessment unavailable" : ""}`,
      ...stackRepairLine(envelope.repair),
      ...stackWatchTextLines(envelope.watch),
    ].join("\n"));
  try {
    print(await waitForStack(cfg, stackId, {
      timeoutMs: timeoutS * 1000,
      signal: deps.signal,
    }, deps));
  } catch (err) {
    if (err instanceof StackWatchError && err.lastEnvelope.status === "rate_limited") {
      print(err.lastEnvelope, err.retryAfterSeconds);
      throw new CommandError(
        rateLimitedMessage(err.retryAfterSeconds),
        REVIEW_EXIT.rate_limited,
        "rate_limited",
        { retryAfterSeconds: err.retryAfterSeconds },
      );
    }
    if (err instanceof StackWatchError) {
      print(err.lastEnvelope);
      throw err;
    }
    if (!(err instanceof StackWatchTimeoutError)) throw err;
    print(err.lastEnvelope);
    throw new CommandError(err.message, REVIEW_EXIT.timeout, "review_timeout");
  }
}

async function startStackWatch(
  args: string[],
  deps: {
    loadConfig?: typeof loadConfig;
    runStackWatch?: typeof runStackWatch;
    signal?: AbortSignal;
  },
): Promise<{ stackId: string; result: StackWatchLoopResult }> {
  const usage = "usage: mergestorm stack watch <stack-id> [--until attention|landed] [--ignore <blocker-substring>] [--max <minutes>] [--head <sha>] [--bounce-id <id>] [--after-finished-at <iso>] [--ci-failure-seen <token>] [--ci-pending-seen <iso>] [--queue-stalled-seen <iso>] [--json]";
  const fail = (detail?: string) => new CommandError(detail ? `${usage}\n${detail}` : usage, REVIEW_EXIT.usage, "usage");
  const positional: string[] = [];
  const ignore: string[] = [];
  let until: StackWatchUntil = "attention";
  let maxMinutes: number | undefined;
  let head: string | undefined;
  let bounceId: string | undefined;
  let afterFinishedAt: string | undefined;
  let ciFailureSeen: string | undefined;
  let ciPendingSeenAt: string | undefined;
  let queueStalledSeenAt: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const flag = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const value = () => {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      if (raw === undefined || !raw.trim()) throw fail(`${flag} needs a value`);
      return raw.trim();
    };
    if (arg === "--json") json = true;
    else if (flag === "--until") {
      const picked = value();
      if (picked !== "attention" && picked !== "landed") throw fail("--until must be attention or landed");
      until = picked;
    } else if (flag === "--ignore") ignore.push(value());
    else if (flag === "--max") {
      maxMinutes = Number(value());
      if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) throw fail("--max must be a positive number of minutes");
    } else if (flag === "--head") {
      head = value();
      if (!/^[0-9a-f]{7,40}$/i.test(head)) throw fail("--head must be a commit SHA");
    } else if (flag === "--bounce-id") {
      bounceId = value();
      if (!/^[0-9a-z-]{1,64}$/i.test(bounceId)) throw fail("--bounce-id must be a merge queue entry id");
    } else if (flag === "--after-finished-at") {
      const raw = value();
      if (Number.isNaN(Date.parse(raw))) throw fail("--after-finished-at must be an ISO timestamp");
      afterFinishedAt = new Date(raw).toISOString();
    } else if (flag === "--ci-failure-seen") {
      ciFailureSeen = value();
      if (!decodeCiFailureSeen(ciFailureSeen)) throw fail("--ci-failure-seen must be the token an MS-WATCH ATTENTION restart= printed");
    } else if (flag === "--ci-pending-seen") {
      const raw = value();
      if (Number.isNaN(Date.parse(raw))) throw fail("--ci-pending-seen must be an ISO timestamp");
      ciPendingSeenAt = new Date(raw).toISOString();
    } else if (flag === "--queue-stalled-seen") {
      const raw = value();
      if (Number.isNaN(Date.parse(raw))) throw fail("--queue-stalled-seen must be an ISO timestamp");
      queueStalledSeenAt = new Date(raw).toISOString();
    } else if (arg.startsWith("-")) throw fail();
    else positional.push(arg);
  }
  if (positional.length !== 1) throw fail();
  const stackId = requireStackId(positional[0], usage);
  const cfg = await (deps.loadConfig ?? loadConfig)();
  const result = await (deps.runStackWatch ?? runStackWatch)(cfg, stackId, {
    until,
    ignore,
    json,
    signal: deps.signal,
    ...(maxMinutes !== undefined ? { maxMs: maxMinutes * 60_000 } : {}),
    ...(head || bounceId || afterFinishedAt || ciFailureSeen || ciPendingSeenAt || queueStalledSeenAt ? { cursor: {
      stackId: stackId.trim().toLowerCase(),
      enrolledHeadSha: head ? head.toLowerCase() : null,
      ...(bounceId ? { bounceId } : {}),
      ...(afterFinishedAt ? { afterFinishedAt } : {}),
      ...(ciFailureSeen ? { ciFailureSeen } : {}),
      ...(ciPendingSeenAt ? { ciPendingSeenAt } : {}),
      ...(queueStalledSeenAt ? { queueStalledSeenAt } : {}),
    } } : {}),
  });
  return { stackId, result };
}

const STACK_WATCH_DRAINED = "watch loop drained before a result";
const STACK_WATCH_VALUE_FLAGS = new Set(["--until", "--ignore", "--max", "--head", "--bounce-id", "--after-finished-at",
  "--ci-failure-seen", "--ci-pending-seen", "--queue-stalled-seen"]);

function stackWatchArgsStackId(args: string[]): string {
  return args.find((arg, i) => UUID_RE.test(arg.trim()) && !STACK_WATCH_VALUE_FLAGS.has(args[i - 1]))?.trim() ?? "none";
}

export async function cmdStackWatch(
  args: string[],
  deps: {
    loadConfig?: typeof loadConfig;
    runStackWatch?: typeof runStackWatch;
    signal?: AbortSignal;
    writeMarker?: (line: string) => void;
    writeNote?: (line: string) => void;
  } = {},
): Promise<void> {
  const json = args.includes("--json");
  const marker = deps.writeMarker ?? (json ? console.error : console.log);
  const drained = () => {
    const stackId = stackWatchArgsStackId(args);
    if (!json) (deps.writeNote ?? console.error)(`Stopped watching stack ${stackId}: the ${STACK_WATCH_DRAINED}; it is not landed.`);
    marker(stackWatchFailedLine(stackId, STACK_WATCH_DRAINED));
    if (json) console.log(JSON.stringify({ stackId, outcome: "failed" }));
    process.exitCode = STACK_WATCH_EXIT.attention;
  };
  process.once("beforeExit", drained);
  let started: { stackId: string; result: StackWatchLoopResult };
  try {
    started = await startStackWatch(args, deps);
  } catch (err) {
    const stackId = stackWatchArgsStackId(args);
    const message = err instanceof Error ? err.message : String(err);
    if (!json) (deps.writeNote ?? console.error)(message);
    marker(stackWatchFailedLine(stackId, message));
    if (json) {
      console.log(JSON.stringify({ stackId, outcome: "failed" }));
      throw err;
    }
    throw err instanceof CommandError
      ? new CommandError(err.message, err.exitCode, err.code, {
        retryAfterSeconds: err.retryAfterSeconds,
        reason: err.reason,
        alreadyPrinted: true,
      })
      : new CommandError(message, 1, undefined, { alreadyPrinted: true });
  } finally {
    process.off("beforeExit", drained);
  }
  const { stackId, result } = started;
  if (result.outcome === "landed") return;
  throw new CommandError(
    stackWatchClosingSentence(stackId, result.outcome, result.envelope),
    result.exitCode,
    result.outcome === "timeout" ? "review_timeout" : "stack_attention",
    result.closingPrinted ? { alreadyPrinted: true } : undefined,
  );
}

export async function cmdStackStatus(
  args: string[],
  deps: {
    loadConfig?: typeof loadConfig;
    getEnrichedStack?: typeof getEnrichedStack;
    listMergeQueueEntries?: typeof listMergeQueueEntries;
  } = {},
): Promise<void> {
  const usage = "usage: mergestorm stack status <stack-id> [--json]";
  const asJson = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  if (positional.length !== 1) throw new CommandError(usage, 2, "usage");
  const stackId = requireStackId(positional[0], usage);
  const cfg = await (deps.loadConfig ?? loadConfig)();
  const stack = await (deps.getEnrichedStack ?? getEnrichedStack)(stackId, cfg);
  if (!stack) {
    const watch = stackWatchObligation({ stackId, terminal: "not_found" });
    if (asJson) {
      console.log(JSON.stringify({ error: { code: "not_found", stack_id: stackId }, watch }, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(watch.message);
    throw new CommandError(
      `Stack not found or not owned by the current user: ${stackId}`,
      1,
      "not_found",
    );
  }
  const entries: MergeQueueEntryDto[] = await (deps.listMergeQueueEntries ?? listMergeQueueEntries)(cfg, {
    stackId: stack.id,
  });
  const { attention, held, currentCandidate, repair, queueWait } = stackReadView(stack, entries, {});
  const watch = stackWatchObligation({
    stackId: stack.id,
    terminal: stackTerminalReason(stack),
    cursor: { enrolledHeadSha: currentCandidate?.headSha ?? null },
    attention: attention ? { prNumber: attention.prNumber, blocker: attention.blocker } : null,
    freshCursor: true,
  });
  if (asJson) {
    console.log(JSON.stringify({ ...stack, attention, held, repair, queueWait, watch }, null, 2));
    return;
  }
  const lines = formatStackHuman(stack, false);
  for (const layer of stack.layers) {
    const head = layer.headSha ? `@${layer.headSha.slice(0, 7)}` : "";
    const pr = layer.prNumber > 0 ? `#${layer.prNumber}` : "—";
    lines.push(
      `    ${String(layer.position).padStart(2)}  ${pr}${head}  ${layer.state.padEnd(14)}  ${layer.branch}` +
        `  CI: ${layer.ciStatus ?? "unknown"}  review: ${layer.reviewStatus ?? "unknown"}` +
        (layer.vortexStatus ? `  Vortex: ${layer.vortexStatus}` : "") +
        (layer.cycloneStatus ? `  Cyclone: ${cycloneStatusWords(layer)}` : ""),
    );
  }
  if (queueWait && !attention) lines.push(`  Queue: #${queueWait.prNumber} ${queueWait.text}`);
  lines.push(...[...stackHeldLine(attention ? null : held), ...stackRepairLine(repair), ...stackWatchTextLines(watch)].map((line) => `  ${line}`));
  await present("Stack status", lines);
}

export type StackSetDeps = {
  loadConfig?: typeof loadConfig;
  setStackPolicy?: typeof setStackPolicy;
};

/** Human summary lines for a `stack set` write, one per flag. */
export function stackSetSummary(parsed: StackSetArgs): string[] {
  const tri = (value: boolean | null) =>
    value === null ? "default (account setting)" : value ? "on" : "off";
  const lines: string[] = [];
  if (parsed.autoLand !== undefined) {
    lines.push(`Auto land ${parsed.autoLand ? "on" : "off"}`);
  }
  if (parsed.autoReview !== undefined) {
    lines.push(`Auto-review ${tri(parsed.autoReview)}`);
  }
  if (parsed.autoPatch !== undefined) {
    lines.push(`Auto-patch ${tri(parsed.autoPatch)}`);
  }
  if (parsed.autoResolveConflicts !== undefined) {
    lines.push(`Auto-resolve merge conflicts ${tri(parsed.autoResolveConflicts)}`);
  }
  if (parsed.autoFixCi !== undefined) {
    lines.push(`Auto-fix failing CI ${tri(parsed.autoFixCi)}`);
  }
  return lines;
}

export function withWatch(body: unknown, watch: StackWatchObligation | null): unknown {
  if (!watch || typeof body !== "object" || body === null || Array.isArray(body)) return body;
  return { ...body, watch };
}

export async function cmdStackSet(
  args: string[],
  deps: StackSetDeps = {},
): Promise<void> {
  const parsed = parseStackSetArgs(args);
  const cfg = await (deps.loadConfig ?? loadConfig)();
  const body = await (deps.setStackPolicy ?? setStackPolicy)(
    parsed.stackId,
    {
      ...(parsed.autoLand !== undefined ? { autoEnqueueWhenReady: parsed.autoLand } : {}),
      ...(parsed.autoReview !== undefined ? { autoReviewOverride: parsed.autoReview } : {}),
      ...(parsed.autoPatch !== undefined ? { autoPatchOverride: parsed.autoPatch } : {}),
      ...(parsed.autoResolveConflicts !== undefined
        ? { autoResolveConflictsOverride: parsed.autoResolveConflicts }
        : {}),
      ...(parsed.autoFixCi !== undefined ? { autoFixCiOverride: parsed.autoFixCi } : {}),
    },
    cfg,
  );
  const watch = openStackWatch(parsed.stackId, { unread: true });
  if (parsed.asJson) {
    console.log(JSON.stringify(withWatch(body, watch), null, 2));
    return;
  }
  await present(
    "Stack",
    [
      ...stackSetSummary(parsed).map((line) =>
        ansi.brightGreen(`  ${line} for ${parsed.stackId}`),
      ),
      ...stackWatchTextLines(watch).map((line) => `  ${line}`),
    ],
  );
}

async function cmdStackAdopt(args: string[]): Promise<void> {
  const {
    owner,
    repo,
    prNumber,
    autoLand,
    autoReview,
    autoPatch,
    autoResolveConflicts,
    autoFixCi,
    asJson,
  } = parseStackAdoptArgs(args);
  const cfg = await loadConfig();
  const body = await adoptStack(
    owner,
    repo,
    prNumber,
    cfg,
    openPolicyPatch({ autoLand, autoReview, autoPatch, autoResolveConflicts, autoFixCi }),
  );
  const adoptedId = typeof body === "object" && body !== null
    ? (body as { stack?: { id?: unknown } }).stack?.id
    : undefined;
  const watch = typeof adoptedId === "string" && adoptedId ? openStackWatch(adoptedId, { unread: true }) : null;
  if (asJson) {
    console.log(JSON.stringify(withWatch(body, watch), null, 2));
    return;
  }
  if (typeof body !== "object" || body === null) {
    throw new CommandError("Unexpected response shape from adopt API");
  }
  const data = body as { stack?: { id?: string; trunkBranch?: string }; chain?: unknown[] };
  const stack = data.stack;
  const chain = data.chain;
  const imported: string[] = [
    ansi.brightGreen(
      `  Imported ${owner}/${repo}#${prNumber}` +
        (stack?.id ? ` → ${stack.id}` : "") +
        (Array.isArray(chain) ? ` (${chain.length} layer(s))` : ""),
    ),
  ];
  if (stack?.trunkBranch) {
    imported.push(ansi.dim(`  trunk: ${stack.trunkBranch}`));
  }
  imported.push(ansi.dim("  Dashboard: https://mergestorm.ai/dashboard"));
  imported.push(...stackWatchTextLines(watch).map((line) => `  ${line}`));
  await present("Stack", imported);
}

async function cmdStackRestack(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const id = requireStackId(
    args.find((a) => a !== "--json"),
    "usage: mergestorm stack restack <stack-id>",
  );
  const cfg = await loadConfig();
  const body = await restackStack(id, cfg);
  if (asJson) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  const fromBranch = (body as { fromBranch?: string }).fromBranch;
  await present("Stack", [
    ansi.brightGreen(`  Restack started` + (fromBranch ? ` from ${fromBranch}` : "") + ` (${id})`),
  ]);
}

async function cmdStackResumeSeam(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const id = requireStackId(
    args.find((a) => a !== "--json"),
    "usage: mergestorm stack resume-seam <stack-id>",
  );
  const cfg = await loadConfig();
  const body = await resumeSeam(id, cfg);
  const watch = openStackWatch(id, { unread: true });
  if (asJson) {
    console.log(JSON.stringify(withWatch(body, watch), null, 2));
    return;
  }
  const pr = typeof body.seamPrNumber === "number" ? ` #${body.seamPrNumber}` : "";
  const head = typeof body.headSha === "string" && body.headSha ? ` at ${body.headSha.slice(0, 7)}` : "";
  const verb = body.duplicate ? "Seam review already queued" : "Seam review re-queued";
  await present("Stack", [
    ansi.brightGreen(`  ${verb}${pr}${head} (${id})`),
    ...stackWatchTextLines(watch).map((line) => `  ${line}`),
  ]);
}

async function cmdStackEnsureLandPr(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const reopen = args.includes("--reopen");
  const id = requireStackId(
    args.find((a) => a !== "--json" && a !== "--reopen"),
    "usage: mergestorm stack ensure-land-pr <stack-id> [--reopen] [--json]",
  );
  const cfg = await loadConfig();
  const body = await ensureLandPr(id, cfg, { reopen });
  const watch = openStackWatch(id, { unread: true });
  if (asJson) {
    console.log(JSON.stringify(withWatch(body, watch), null, 2));
    return;
  }
  const pr = typeof body.landPrNumber === "number"
    ? body.landPrNumber
    : typeof body.prNumber === "number"
      ? body.prNumber
      : null;
  const verb = body.created === false ? "Land PR already open" : "Land PR ensured";
  await present("Stack", [
    ansi.brightGreen(`  ${verb}${pr != null ? ` #${pr}` : ""} (${id})`),
    ...stackWatchTextLines(watch).map((line) => `  ${line}`),
  ]);
}

async function cmdStackSync(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const id = requireStackId(
    args.find((a) => a !== "--json"),
    "usage: mergestorm stack sync <stack-id>",
  );
  const cfg = await loadConfig();
  const body = await syncStack(id, cfg);
  const deleted = body.deleted === true;
  const watch = deleted
    ? stackWatchObligation({ stackId: id, terminal: "not_found" })
    : openStackWatch(id, { unread: true });
  if (asJson) {
    console.log(JSON.stringify(withWatch(body, watch), null, 2));
    return;
  }
  if (deleted) {
    await present("Stack", [
      ansi.yellow(`  Stack ${id} has no open layers and was removed from Mergestorm (closed or merged — landing is unconfirmed; check GitHub).`),
      ...stackWatchTextLines(watch).map((line) => `  ${line}`),
    ]);
    return;
  }
  const layerCount = Array.isArray(body.chain) ? body.chain.length : body.stack?.layers?.length;
  await present("Stack", [
    ansi.brightGreen(`  Synced stack ${id}${typeof layerCount === "number" ? ` (${layerCount} layer(s))` : ""}`),
    ...stackWatchTextLines(watch).map((line) => `  ${line}`),
  ]);
}

async function cmdStackLand(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const id = requireStackId(
    args.find((a) => a !== "--json"),
    "usage: mergestorm stack land <stack-id>",
  );
  const cfg = await loadConfig();
  // Server routes unit stacks to promote-next (land tip into review unit).
  const body = await landNextStack(id, cfg);
  if (asJson) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  const pr = (body as { mergedPrNumber?: number }).mergedPrNumber;
  const branch = (body as { mergedBranch?: string }).mergedBranch;
  const uNumber = (body as { uNumber?: number }).uNumber;
  if (typeof uNumber === "number" && uNumber > 0) {
    await present("Stack", [
      ansi.brightGreen(
        `  Promoted` +
          (pr != null ? ` #${pr}` : "") +
          ` into IU ${uNumber}` +
          (branch ? ` (${branch})` : "") +
          ` on ${id}`,
      ),
    ]);
    return;
  }
  const cascadeFailed = (body as { cascadeFailed?: string }).cascadeFailed;
  await present("Stack", [
    ansi.brightGreen(
      `  Landed` +
        (pr != null ? ` #${pr}` : "") +
        (branch ? ` (${branch})` : "") +
        ` on ${id}`,
    ),
    ...(cascadeFailed
      ? [ansi.yellow(`  The layers above it were not updated: ${cascadeFailed}`)]
      : []),
  ]);
}

export async function cmdStack(args: string[], options: { signal?: AbortSignal } = {}): Promise<void> {
  const sub = args[0]?.toLowerCase();
  const rest = args.slice(1);
  // Help must exit 0 — print usage, do not throw CommandError.
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    if (canBrowse()) {
      await openHelpBrowser("stacks");
      return;
    }
    console.log(STACK_USAGE);
    return;
  }
  if (sub === "create") return cmdStackCreate(rest);
  if (sub === "submit") return cmdStackSubmit(rest);
  if (sub === "publish") return cmdStackPublish(rest);
  if (sub === "reset") return cmdStackReset(rest);
  if (sub === "list" || sub === "ls") return cmdStackList(rest);
  if (sub === "status") return cmdStackStatus(rest);
  if (sub === "wait") return cmdStackWait(rest, { signal: options.signal });
  if (sub === "watch") return cmdStackWatch(rest, { signal: options.signal });
  if (sub === "set") return cmdStackSet(rest);
  if (sub === "adopt") return cmdStackAdopt(rest);
  if (sub === "restack") return cmdStackRestack(rest);
  if (sub === "resume-seam") return cmdStackResumeSeam(rest);
  if (sub === "ensure-land-pr") return cmdStackEnsureLandPr(rest);
  if (sub === "sync") return cmdStackSync(rest);
  if (sub === "land") return cmdStackLand(rest);
  if (sub === "close") return cmdStackClose(rest);
  throw new CommandError(`${STACK_USAGE}\nunknown stack subcommand: ${sub}`);
}
