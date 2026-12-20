export type ReviewCoverage = {
  total: number;
  read: number;
  partial: number;
  unread: number;
  partial_paths: string[];
  unread_paths: string[];
};

/** Shared review-job findings payload (API may send snake or camel for off-diff). */
export type ReviewFindings = {
  specialists_run?: string[];
  coverage?: ReviewCoverage | null;
  inline?: {
    path: string;
    line: number;
    severity: string;
    body: string;
    title?: string;
    specialist?: string;
    ownerDecision?: { text?: string };
    listed?: boolean;
  }[];
  off_diff?: {
    path?: string;
    line?: number;
    severity: string;
    body: string;
    ownerDecision?: { text?: string };
    listed?: boolean;
  }[];
  offDiff?: {
    path?: string;
    line?: number;
    severity: string;
    body: string;
    ownerDecision?: { text?: string };
    listed?: boolean;
  }[];
};

const HELD_BACK_SUFFIX = " (held back: owner decision)";

export type RenderFindingsOptions = {
  /** When true and both lists are empty, print the empty message. */
  emptyMessage?: boolean;
};

export function formatFindingsLines(
  findings: ReviewFindings | null | undefined,
  opts: RenderFindingsOptions = {},
): string[] {
  const inline = findings?.inline ?? [];
  const off = findings?.off_diff ?? findings?.offDiff ?? [];
  const linesFor = (listed: boolean): string[] => [
    ...inline.filter((c) => (c.listed === true) === listed).flatMap((c) => {
      const lane = c.specialist ? `[${c.specialist}]` : "";
      return [
        `[${c.severity}]${lane} ${c.path}:${c.line}${c.title ? ` — ${c.title}` : ""}${c.ownerDecision ? HELD_BACK_SUFFIX : ""}`,
        c.body,
      ];
    }),
    ...off.filter((c) => (c.listed === true) === listed).flatMap((c) => [
      `[${c.severity}] off-diff ${c.path ?? ""}${c.ownerDecision ? HELD_BACK_SUFFIX : ""}`,
      c.body,
    ]),
  ];
  const more = linesFor(true);
  const lines = [...linesFor(false), ...(more.length > 0 ? ["More findings (lower confidence):", ...more] : [])];
  if (opts.emptyMessage && inline.length === 0 && off.length === 0) {
    lines.push("No findings.");
  }
  return lines;
}

/** Print inline + off-diff findings the same way for oneshot `review` / `status --pretty`. */
export function renderFindings(
  findings: ReviewFindings | null | undefined,
  opts: RenderFindingsOptions = {},
): void {
  for (const line of formatFindingsLines(findings, opts)) console.log(line);
}
