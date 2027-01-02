import { DEFAULT_API, splitAccountFlag, withAccount } from "../config.js";
import { CommandError, REVIEW_EXIT } from "../errors.js";
import { MEMORY_WRITE_KINDS } from "../memory-api.js";
import { splitTeamFlag, withTeam, withoutTeam } from "../team-choice.js";
import type { CommandSpec } from "../ui/prompt.js";
import { cmdAccount } from "./account.js";
import { BOX_USAGE, cmdBox } from "./box.js";
import { cmdBranches, cmdChain } from "./branches.js";
import { canBrowse, openTabsBrowser } from "./browse.js";
import { cmdCredits } from "./credits.js";
import { cmdDismiss } from "./dismiss.js";
import { cmdIssue } from "./issue.js";
import { cmdJobs, cmdThread } from "./jobs.js";
import { cmdLogin } from "./login.js";
import { cmdLogout } from "./logout.js";
import { cmdMemory } from "./memory.js";
import { cmdQueue } from "./queue.js";
import { cmdPr } from "./pr.js";
import { cmdReview } from "./review.js";
import { RUN_USAGE, cmdRun } from "./run.js";
import { cmdSettings } from "./settings.js";
import { cmdSkill } from "./skill.js";
import { cmdStack } from "./stack.js";
import { cmdStatus } from "./status.js";
import { cmdTeam } from "./team.js";
import { cmdWhoami } from "./whoami.js";

/** Shared dispatch context for oneshot argv and the interactive shell. */
export type CommandContext = {
  mode: "oneshot" | "shell";
  signal?: AbortSignal;
  account?: string;
  team?: string;
  /** Shell: refresh banner after login/logout. */
  afterAuth?: () => Promise<void>;
};

export type RegistryCommand = {
  name: string;
  /** Alternate names that resolve to the same handler (also listed in shell autocomplete). */
  aliases?: string[];
  /** Short line for shell `/help` and autocomplete. */
  summary: string;
  /** Lines under oneshot `Usage:` (already prefixed with `mergestorm …`). */
  usage: string[];
  personalOnly?: true;
  run: (args: string[], ctx: CommandContext) => Promise<void>;
};

/**
 * Single source of truth for CLI commands (STRUCT-01).
 * Derive oneshot usage, shell COMMANDS, and both dispatchers from this table.
 */
export const COMMAND_REGISTRY: RegistryCommand[] = [
  {
    name: "login",
    personalOnly: true,
    summary: "Sign in via browser (or paste a key); adds an account, up to 3",
    usage: [
      "mergestorm login                Sign in via browser and add the account (up to 3 saved)",
      "mergestorm login --start        Print a sign-in URL and code, then exit (agents)",
      "mergestorm login --finish       Store the API key once the code from --start is approved",
      "mergestorm login --key          Paste an existing API key instead (headless/CI)",
    ],
    async run(args, ctx) {
      await cmdLogin(args);
      if (ctx.afterAuth) await ctx.afterAuth();
    },
  },
  {
    name: "logout",
    personalOnly: true,
    summary: "Log out of the active account and revoke its key",
    usage: ["mergestorm logout               Log out of the active account (or --account <name>) and revoke its key"],
    async run(_args, ctx) {
      await cmdLogout();
      if (ctx.afterAuth) await ctx.afterAuth();
    },
  },
  {
    name: "account",
    personalOnly: true,
    summary: "Saved accounts: list, use <name>, remove <name>",
    usage: [
      "mergestorm account list [--json]  Saved accounts (up to 3), the active one marked",
      "mergestorm account use <name>   Make <name> the active account",
      "mergestorm account remove <name>  Log out of <name> and revoke its key",
    ],
    async run(args, ctx) {
      await cmdAccount(args);
      if (ctx.afterAuth) await ctx.afterAuth();
    },
  },
  {
    name: "team",
    summary: "Your teams: list, use <name>, and the one in use",
    usage: [
      "mergestorm team                 The team in use",
      "mergestorm team list [--json]   Your teams and your role in each",
      "mergestorm team use <name|id>   Use this team for commands that name no repository",
      "mergestorm team use personal    Go back to your personal account",
    ],
    async run(args) {
      await cmdTeam(args);
    },
  },
  {
    name: "review",
    summary: "Review git diff (default origin/HEAD or main or master)",
    usage: [
      "mergestorm review [base] [head] Review git diff base...head",
      "  [--json] [--wait|--no-wait] [--timeout seconds]",
      "  [--swarm on|off]",
      "  [--swarm-max]  Upload the committed repository, run Swarm and search all of it for what the change breaks (charged by usage, more than Swarm)",
      "  [--context text] [--context-file path] [--thread slug]",
      "  [--idempotency-key k] [--webhook-url https://…]",
      "  HTTP 429 exits 7 (rate_limited) with retry_after_seconds",
      "  Uploads over 1 MB / 1_000_000 are rejected with HTTP 413 and do not create a job",
    ],
    async run(args, ctx) {
      if (ctx.mode === "shell") {
        await cmdReview(args, { signal: ctx.signal, interactive: true });
        return;
      }
      await cmdReview(args);
    },
  },
  {
    name: "run",
    personalOnly: true,
    summary: "Run a heavy command on a Mergestorm machine",
    usage: RUN_USAGE,
    async run(args, ctx) {
      if (ctx.mode === "shell") {
        throw new CommandError("run works from your own terminal, not in this shell: mergestorm run -- <command>");
      }
      await cmdRun(args);
    },
  },
  {
    name: "box",
    personalOnly: true,
    summary: "Your Mergestorm machines: list, stop",
    usage: BOX_USAGE,
    async run(args) {
      await cmdBox(args);
    },
  },
  {
    name: "pr",
    summary: "Latest Vortex review for a GitHub PR, or start one",
    usage: [
      "mergestorm pr <owner/repo>#<n>  Fetch the latest Vortex PR review",
      "  [--json] [--wait] [--after-sha <sha>] [--pass <n>] [--after-pass <n>] [--timeout <s>]",
      "  --pass reads one attempt on the head; --after-pass waits for a later one (#2027)",
      "  Also accepts: mergestorm pr <owner/repo> <n>",
      "mergestorm pr <owner/repo>#<n> --start [--head <sha>]  Start a Vortex review of the PR now",
      "  Same start as the MCP tool review_start_pr; prints started, already running or why not",
    ],
    async run(args, ctx) {
      await cmdPr(args, {
        defaultFormat: ctx.mode === "shell" ? "pretty" : "json",
        signal: ctx.signal,
        mode: ctx.mode,
      });
    },
  },
  {
    name: "dismiss",
    summary: "Dismiss Vortex findings you verified are wrong, or the author, the owner or, unless the account limits that to its owner, someone with write access declined or deferred (audited)",
    usage: [
      "mergestorm dismiss <owner/repo>#<n> --head <sha> [--review <id>] --preview",
      "  Lists the review's findings (ids) and the seam gate; writes nothing",
      "mergestorm dismiss <owner/repo>#<n> --head <sha> [--review <id>] --finding <id> --reason <text>",
      "  [--finding <id>]… | --all (every finding of that review)  [--evidence <url>] [--json]",
      "  Without --review, the Vortex review at --head that holds the findings is used",
      "  A finding id is its review comment id, offdiff-<n> or its D-<12 hex> dismissal key",
      "  --reason says why each finding is wrong, or quotes the author's or owner's decision to decline it or defer it; --evidence is optional",
      "  Needs write access on GitHub; refuses a moved head, another review, an ambiguous or unknown id",
      "  Clears the seam gate only when every finding of that seam review is dismissed",
      "  Clears the Vortex gate at the head once every Vortex Blocker (error finding) at that head is dismissed",
    ],
    async run(args) {
      await cmdDismiss(args);
    },
  },
  {
    name: "issue",
    summary: "Open a GitHub issue through Mergestorm and wait for its Vortex review",
    usage: [
      "mergestorm issue create --title <title> [--body <text> | --body-file <path>] [--label <name>]… [--repo <owner/repo>] [--wait [--timeout <s>]] [--json]",
      "  Opens the issue as the Surge App; needs write access on GitHub, uses existing labels only",
      "  The same title again returns the open issue it already made when it is among the newest 100 open issues; an older one, or two calls at once, can still create a duplicate",
      "  --wait then waits for the Vortex issue review, like issue wait",
      "mergestorm issue wait <n> [--after-round <r>] [--repo <owner/repo>] [--timeout <s>] [--json]",
      "  Waits for the next Vortex verdict (default 900s); exits 0 once approved or when issue reviews are off",
      "  Exits 4 with the points to answer: answer in one comment on the issue, then run the printed wait --after-round R once",
      "  Exits 8 when no round started 10 minutes after an answer (MS-ISSUE STALLED line with the reason); never poll GitHub",
      "mergestorm issue watch <n> [--after-round <r>] [--max <minutes>] [--repo <owner/repo>] [--json]",
      "  Background form, like stack watch: silent while waiting, then one MS-ISSUE READY / POINTS / STALLED line",
    ],
    async run(args, ctx) {
      await cmdIssue(args, { signal: ctx.signal });
    },
  },
  {
    name: "status",
    summary: "Job panel (id) or Status / Usage / Jobs tabs",
    usage: [
      "mergestorm status <job_id>      Fetch a review job (same envelope as review --json)",
      "  [--json] [--wait] [--timeout seconds]",
      "  HTTP 429 exits 7 (rate_limited) with retry_after_seconds",
      "  With no job id on a TTY: tabbed Status / Usage / Jobs / Config browser",
    ],
    async run(args, ctx) {
      if (args.length === 0 && canBrowse()) {
        await openTabsBrowser("status");
        return;
      }
      if (ctx.mode === "shell") {
        await cmdStatus(args, {
          defaultFormat: "pretty",
          signal: ctx.signal,
          interactive: true,
          mode: "shell",
        });
        return;
      }
      await cmdStatus(args, { defaultFormat: "json" });
    },
  },
  {
    name: "credits",
    aliases: ["usage"],
    summary: "Usage: tabbed browser (TTY) or static panel",
    usage: [
      "mergestorm credits [--json]     Usage panel (bar + last 5 jobs)",
      "  On a TTY: tabbed Status / Usage / Jobs / Config browser (Usage selected)",
    ],
    async run(args) {
      await cmdCredits(args);
    },
  },
  {
    name: "jobs",
    summary: "Recent review jobs (default 10)",
    usage: ["mergestorm jobs [n] [--json]    Recent review jobs"],
    async run(args, ctx) {
      if (
        args.every((a) => a !== "--json") &&
        !args.some((a) => /^\d+$/.test(a)) &&
        canBrowse()
      ) {
        await openTabsBrowser("jobs");
        return;
      }
      await cmdJobs(args, { mode: ctx.mode });
    },
  },
  {
    name: "branches",
    aliases: ["chains"],
    summary: "Pick a recently reviewed branch",
    usage: ["mergestorm branches [n]         Recently reviewed branches (pick on TTY)"],
    async run(args, ctx) {
      await cmdBranches(args, { mode: ctx.mode });
    },
  },
  {
    name: "chain",
    summary: "Branch review-chain timeline (holds until q)",
    usage: [
      "mergestorm chain [slug]         Branch review-chain timeline (default: current)",
    ],
    async run(args, ctx) {
      await cmdChain(args, { mode: ctx.mode });
    },
  },
  {
    name: "whoami",
    summary: "Key + plan (Status tab on a TTY)",
    usage: ["mergestorm whoami [--json]      Account + key + plan + API base"],
    async run(args, ctx) {
      await cmdWhoami(args, { mode: ctx.mode });
    },
  },
  {
    name: "settings",
    summary: "Automation toggles (Config tab on a TTY)",
    usage: [
      "mergestorm settings [--json]    Read the automation toggles (Config tab on a TTY)",
      "  [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off] [--vortex-thinking on|off]",
      "  [--repo-overview on|off]",
      "  [--cyclone-skip-ci on|off]",
      "  [--cyclone-patch-unverified on|off]  Patch languages we cannot typecheck",
      "  [--patch-human-reviews on|off]  With auto patch on, also fix reviews written by people (off by default); a review that mentions @cyclone or @mergestorm-cyclone is fixed either way",
      "  [--vortex-seam on|off] [--vortex-governance on|off] [--vortex-skip-all-clear on|off]",
      "  [--swarm on|off]  Run the account's pull request reviews in Swarm mode (a paid plan, or pack credits that remain; charged by usage)",
      "  [--swarm-max on|off]  Swarm plus a search of the rest of the repository for what the change breaks; turns Swarm on (charged by usage, more than Swarm)",
      "  [--swarm-trials on|off]  Free automatic Swarm trials and their invitations on reviews with no findings (on by default); off for every repository, and a trial someone asks for still runs",
      "  [--vortex-secondary-findings on|off]  Swarm lists its lower-confidence findings in the review; off shows only the count",
      "  [--issue-review on|off]  Account default for Vortex issue reviews; --repo overrides it per repository",
      "  [--issue-auto-review on|off]  Review new issues by themselves; off waits for a mention",
      "  [--comment-requests on|off]  People with write access on GitHub can ask for reviews, decline or defer findings and start Cyclone fixes in pull request comments (on by default); off keeps that to you; --repo overrides it per repository",
      "  [--auto-land on|off]  Auto land default for new stacks",
      "  [--auto-land-bots on|off]  Account default: pull requests by bots on the --ignore-bot list (Dependabot, Renovate) can land without a Vortex review once their checks pass; --repo overrides it per repository",
      "  [--auto-land-settle <seconds>]  How long Auto land waits before queueing (15-300, default 60)",
      "  [--merge-queue-batch on|off]  Test several queued pull requests on one CI run",
      "  [--merge-queue-batch-size <n>]  Most pull requests per batch (2-10, default 4)",
      "  [--merge-queue-lands-alone <paths>|default|none]  Paths whose changes keep a pull request out of a batch",
      "  [--merge-queue-overdrive on|off]  Account default: batch up to 20 queued pull requests; --repo overrides it per repository",
      "  [--merge-queue-stewardess on|off]  Account default: an agent judges the queued pull requests ahead of time and sends conflicts to Cyclone (uses credits); --repo overrides it per repository",
      "  [--merge-queue-merge-commits on|off]  Account default: the queue lands a merge commit and leaves the pull request's branch alone, so no CI run starts there after the land; off squashes; --repo overrides it per repository",
      "  [--ignore-bot add <login>|remove <login>|clear]",
      "  [--cyclone-patch-bot add <login>|remove <login>|clear]  Bots whose comments Cyclone patches (default mergestorm-vortex)",
      "  [--vortex-skip-check none|neutral] [--vortex-findings failure|neutral|success]",
      "  [--review-language <code>]  Language of Vortex review comments, summaries and suggested fixes on GitHub, such as ja, es or pt-BR (default en)",
      "    Your code stays unchanged; translated reviews use some extra credits; --repo overrides it per repository",
      "  [--cyclone-fail-check failure|neutral]",
      "  With flags: PATCH those settings and print the stored result",
      "mergestorm settings --repos [--json]    Repository-level settings for every connected repository",
      "mergestorm settings --repo <owner>/<repo> [--auto-patch on|off|inherit] [--auto-review on|off|inherit] [--auto-land on|off|inherit] [--json]",
      "  Also with --repo: --auto-land-bots, --issue-review, --issue-auto-review, --comment-requests, --merge-queue-batch, --merge-queue-batch-size, --merge-queue-lands-alone, --merge-queue-overdrive, --merge-queue-stewardess, --merge-queue-merge-commits",
      "  [--review-language <code>|inherit]  Review language for this repository",
      "  A repository value beats the account setting; a stack override (mergestorm stack set) beats the repository.",
      "  inherit clears the repository value so the account setting applies. --auto-land seeds new stacks only.",
    ],
    async run(args, ctx) {
      await cmdSettings(args, { mode: ctx.mode });
    },
  },
  {
    name: "memory",
    personalOnly: true,
    summary: "Your memories: list, search, add, update, delete, mode",
    usage: [
      "mergestorm memory list [--scope user|repo] [--repo <owner/repo>] [--kind <kind>] [--json]",
      "mergestorm memory search <query> [--repo <owner/repo>] [--limit <1-20>] [--json]",
      `mergestorm memory add <text> --kind ${MEMORY_WRITE_KINDS.join("|")} [--repo <owner/repo>] [--keep-both] [--json]`,
      "mergestorm memory update <id> <text> [--kind <kind>] [--json]",
      "  A rule cannot be added or changed here: the account owner adds or edits it on the Memory page,",
      "  or states it to Breeze in a chat or in a GitHub comment.",
      "mergestorm memory delete <id> [--json]",
      "mergestorm memory mode [off|on_request|all] [--json]  Read or set whether Breeze remembers",
    ],
    async run(args) {
      await cmdMemory(args);
    },
  },
  {
    name: "skill",
    summary: "Install Mergestorm skills for Claude, Cursor, or agents",
    usage: [
      "mergestorm skill install [name ...] --claude|--cursor|--agents  Copy the Mergestorm skills into this repo (`mergestorm-run` only by name)",
      "  [--json]",
    ],
    async run(args) {
      await cmdSkill(args);
    },
  },
  {
    name: "thread",
    summary: "Jobs in a review thread",
    usage: ["mergestorm thread <slug>        Jobs in a review thread"],
    async run(args, ctx) {
      if (!args[0]) {
        throw new CommandError(
          ctx.mode === "shell"
            ? "usage: thread <slug>"
            : "usage: mergestorm thread <slug>",
        );
      }
      await cmdThread(args[0], args.slice(1), { mode: ctx.mode });
    },
  },
  {
    name: "queue",
    summary: "Merge queue: list, add a stack, move it to the front, remove an entry, pause or resume",
    usage: [
      "mergestorm queue [list] [--json]  List live and recent bounced merge-queue entries",
      "mergestorm queue add <stack-id> [--json]  Queue a stack for verified landing",
      "mergestorm queue front <entry-id|stack-id> [--json]  Move a queued stack to the front",
      "mergestorm queue rm <entry-id|stack-id> [--json]  Remove a live queue entry",
      "mergestorm queue pause <owner/repo> [--reason <text>] [--for <90m|2h|1d>] [--json]  Pause a repository's merge queue",
      "mergestorm queue resume <owner/repo> [--json]  Resume a paused merge queue",
    ],
    async run(args) {
      await cmdQueue(args);
    },
  },
  {
    name: "stack",
    summary: "Stacks: /stack how-to, list yours, create → submit",
    usage: [
      "mergestorm stack create [name]  New local layer ([--onto] [--trunk] [--extend] [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off])",
      "mergestorm stack submit         Push/open active stack ([--extend] [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off] [--rest] [--server-side])",
      "mergestorm stack publish        Publish this branch through Mergestorm, no GitHub login ([--branch] [--base] [--extend] [--title] [--replace-head <sha>] [--auto-land on|off] [--status] [--json])",
      "mergestorm stack reset --force  Clear this repo's pre-submit authoring state",
      "mergestorm stack list [--json]  List registered stacks",
      "mergestorm stack status <stack-id> [--json]  Enriched stack status",
      "mergestorm stack wait <stack-id> [--json] [--timeout <s>]  Wait for stack attention (default 45s, max 300s; 0 = one snapshot, no wait). --json: one document on stdout; timeout notice on stderr, exit 5",
      "mergestorm stack watch <stack-id> [--until attention|landed] [--ignore <blocker-substring>] [--max <minutes>] [--head <sha>] [--bounce-id <id>] [--after-finished-at <iso>] [--ci-failure-seen <token>] [--ci-pending-seen <iso>] [--queue-stalled-seen <iso>] [--json]  Background watcher: silent while waiting; MS-WATCH ATTENTION exits 3, MS-WATCH LANDED exits 0",
      "mergestorm stack set <stack-id> [--auto-land on|off] [--auto-review on|off|default] [--auto-patch on|off|default] [--auto-resolve-conflicts on|off|default] [--auto-fix-ci on|off|default] [--json]  Per-stack policy",
      "mergestorm stack adopt <owner/repo>#<pr> [--auto-land on|off] [--auto-review on|off] [--auto-patch on|off] [--auto-resolve-conflicts on|off] [--auto-fix-ci on|off]  Import an open PR chain",
      "mergestorm stack restack <stack-id>   Restack stack descendants",
      "mergestorm stack resume-seam <stack-id> [--json]  Re-queue a stuck seam review at the live head",
      "mergestorm stack ensure-land-pr <stack-id> [--reopen] [--json]  Open or find the land PR for a fully promoted unit (--reopen: also after someone closed it)",
      "mergestorm stack sync <stack-id> [--json]  Re-sync stack topology, CI, and display state from GitHub",
      "mergestorm stack land <stack-id>      Land bottom PR (or promote into unit)",
      "mergestorm stack close <stack-id> [--yes] [--json]  Close every open PR without merging and remove the stack",
    ],
    async run(args, ctx) {
      await cmdStack(args, { signal: ctx.signal });
    },
  },
  {
    name: "shell",
    summary: "Explicit shell entry",
    usage: ["mergestorm shell                Explicit shell entry"],
    /** Shell entry is oneshot-only; interactive shell does not list it. */
    async run() {
      const { runShell } = await import("../shell.js");
      await runShell();
    },
  },
];

/** Shell meta commands (not dispatched via {@link COMMAND_REGISTRY}). */
const SHELL_META: CommandSpec[] = [
  { name: "help", summary: "Tabbed help (Start / Commands / Stacks)" },
  { name: "clear", summary: "Clear screen and reprint banner" },
  { name: "exit", summary: "Leave the shell" },
  { name: "quit", summary: "Leave the shell" },
];

/** Commands omitted from shell autocomplete (oneshot-only entrypoints). */
const SHELL_OMIT = new Set(["shell", "run"]);

export function findCommand(name: string): RegistryCommand | undefined {
  const key = name.toLowerCase();
  return COMMAND_REGISTRY.find(
    (c) => c.name === key || (c.aliases?.includes(key) ?? false),
  );
}

/** Autocomplete / `/help` list for the interactive shell. Aliases fold onto the primary name. */
export function shellCommandSpecs(): CommandSpec[] {
  const specs: CommandSpec[] = [
    { name: "help", summary: SHELL_META[0]!.summary },
    { name: "exit", summary: SHELL_META[2]!.summary, aliases: ["quit"] },
  ];
  for (const c of COMMAND_REGISTRY) {
    if (SHELL_OMIT.has(c.name)) continue;
    specs.push({
      name: c.name,
      summary: c.summary,
      ...(c.aliases?.length ? { aliases: c.aliases } : {}),
    });
  }
  specs.push({ name: "clear", summary: SHELL_META[1]!.summary });
  return specs;
}

function personalOnlyNames(): string {
  return COMMAND_REGISTRY.filter((command) => command.personalOnly).map(({ name }) => name).join(", ");
}

export function formatUsageBody(): string {
  // Historical order: interactive entry → shell → version → registry (minus shell).
  const shellEntry = COMMAND_REGISTRY.find((c) => c.name === "shell");
  const others = COMMAND_REGISTRY.filter((c) => c.name !== "shell");
  const cmdLines = [
    "mergestorm                      Interactive shell (TTY)",
    ...(shellEntry?.usage ?? []),
    "mergestorm -v, --version        Print CLI version",
    ...others.flatMap((c) => c.usage),
  ]
    .map((line) => `  ${line}`)
    .join("\n");
  return `${cmdLines}

  mg is a short alias for mergestorm (same binary).
  --account <name> before or after any command runs it as that saved account
  without changing the active one; MERGESTORM_ACCOUNT=<name> does the same.
  --team <name or id> before or after any command runs it in that team, and
  --team personal in your own account; MERGESTORM_TEAM=<name> does the same.
  Without it, a command about a repository, review or stack runs in the account
  that has it. ${personalOnlyNames()} always use your own account.

Env:
  MERGESTORM_API_KEY   API key (overrides every saved account)
  MERGESTORM_ACCOUNT   Saved account to run as (default: the active one)
  MERGESTORM_TEAM      Team to run in, by name or id, or personal
  MERGESTORM_API_URL   API base (default ${DEFAULT_API})
  MERGESTORM_HOME      State directory for login and stack state (default ~/.mergestorm)
`;
}

/**
 * Run a registered command. Returns false when `name` is unknown
 * (caller prints usage / shell hint).
 */
export async function dispatchCommand(
  name: string,
  args: string[],
  ctx: CommandContext,
): Promise<boolean> {
  const cmd = findCommand(name);
  if (!cmd) return false;
  // `shell` as a subcommand is oneshot-only.
  if (cmd.name === "shell" && ctx.mode === "shell") return false;
  const byAccount = splitAccountFlag(args);
  const byTeam = splitTeamFlag(byAccount.args);
  const team = byTeam.team ?? ctx.team;
  if (cmd.personalOnly && team) {
    throw new CommandError(`mergestorm ${cmd.name} always uses your own account, so it takes no --team.`, REVIEW_EXIT.usage, "usage");
  }
  const run = () => cmd.run(byTeam.args, ctx);
  await withAccount(byAccount.account ?? ctx.account, () => (cmd.personalOnly ? withoutTeam(run) : withTeam(team, run)));
  return true;
}
