import { getEnrichedStack, type StackDto } from "../api.js";
import { loadConfig } from "../config.js";
import { CommandError, REVIEW_EXIT } from "../errors.js";
import { closeStack } from "../stack-close.js";
import { requireStackId } from "../stack-id.js";
import { stackWatchObligation } from "../stack-watch-obligation.js";
import { ansi } from "../ui/ansi.js";
import { present } from "../ui/present.js";
import { selectFromList } from "../ui/select.js";
import { canBrowse } from "./browse.js";

const STACK_CLOSE_USAGE = "usage: mergestorm stack close <stack-id> [--yes] [--json]";

export type StackCloseArgs = { stackId: string; yes: boolean; asJson: boolean };

export function parseStackCloseArgs(args: string[]): StackCloseArgs {
  const flags = args.filter((arg) => arg.startsWith("-"));
  const positional = args.filter((arg) => !arg.startsWith("-"));
  if (positional.length > 1 || flags.some((flag) => flag !== "--yes" && flag !== "--json")) {
    throw new CommandError(STACK_CLOSE_USAGE);
  }
  return {
    stackId: requireStackId(positional[0], STACK_CLOSE_USAGE),
    yes: flags.includes("--yes"),
    asJson: flags.includes("--json"),
  };
}

export type StackCloseDeps = {
  loadConfig?: typeof loadConfig;
  getEnrichedStack?: typeof getEnrichedStack;
  closeStack?: typeof closeStack;
  confirm?: ((question: string) => Promise<boolean>) | null;
};

export function openPrNumbers(stack: Pick<StackDto, "layers" | "unit">): number[] {
  const isOpen = (state: string | undefined) => state !== "merged" && state !== "closed";
  const open = new Set(stack.layers.filter((layer) => isOpen(layer.state)).map((layer) => layer.prNumber));
  const landPrNumber = stack.unit?.landPrNumber;
  if (
    landPrNumber &&
    isOpen(stack.unit?.landPr?.state) &&
    !stack.layers.some((layer) => layer.prNumber === landPrNumber)
  ) {
    open.add(landPrNumber);
  }
  return [...open].filter((number) => number > 0).sort((a, b) => a - b);
}

async function confirmStackClose(question: string): Promise<boolean> {
  const close = "Close the stack";
  const picked = await selectFromList({
    title: question,
    items: ["Keep it open", close],
    render: (item) => item,
  });
  return picked === close;
}

export async function cmdStackClose(args: string[], deps: StackCloseDeps = {}): Promise<void> {
  const { stackId, yes, asJson } = parseStackCloseArgs(args);
  const cfg = await (deps.loadConfig ?? loadConfig)();
  if (!yes) {
    const stack = await (deps.getEnrichedStack ?? getEnrichedStack)(stackId, cfg);
    if (!stack) throw new CommandError(`Stack not found: ${stackId}`, 1, "stack_not_found");
    const numbers = openPrNumbers(stack);
    const repo = `${stack.owner}/${stack.repo}`;
    const action = numbers.length > 0
      ? `Close ${numbers.map((number) => `#${number}`).join(", ")} on ${repo} without merging and remove the stack`
      : `Remove the stack on ${repo}, which has no open pull request`;
    const ask = asJson ? null : deps.confirm === undefined ? (canBrowse() ? confirmStackClose : null) : deps.confirm;
    if (!ask) {
      throw new CommandError(
        `Nothing was closed. This command would: ${action}. Run it again with --yes to do it.`,
        REVIEW_EXIT.usage,
        "usage",
      );
    }
    if (!(await ask(`${action}?`))) {
      await present("Stack", [ansi.dim(`  Nothing was closed (${stackId})`)]);
      return;
    }
  }
  const body = await (deps.closeStack ?? closeStack)(stackId, cfg);
  const watch = stackWatchObligation({ stackId, terminal: "closed" });
  if (asJson) {
    console.log(JSON.stringify({ ...body, watch }, null, 2));
    return;
  }
  const closed = Array.isArray(body.closed) ? body.closed : [];
  await present("Stack", [
    ansi.brightGreen(
      closed.length > 0
        ? `  Closed ${closed.map((number) => `#${number}`).join(", ")} without merging (${stackId})`
        : `  Closed the stack (${stackId})`,
    ),
  ]);
}
