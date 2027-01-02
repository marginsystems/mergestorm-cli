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

export const MORE_FINDINGS_LINE = "More findings (lower confidence):";

export type PlacedFinding = { place: string; body: string };

export function placeFindings(
  findings: ReviewFindings | null | undefined,
  titleSeparator: string,
): { ordinary: PlacedFinding[]; listed: PlacedFinding[] } {
  const heldBack = (finding: { ownerDecision?: object }) => (finding.ownerDecision ? HELD_BACK_SUFFIX : "");
  const placed = [
    ...(findings?.inline ?? []).map((finding) => {
      const lane = finding.specialist ? `[${finding.specialist}]` : "";
      const title = finding.title ? `${titleSeparator}${finding.title}` : "";
      return {
        place: `[${finding.severity}]${lane} ${finding.path}:${finding.line}${title}${heldBack(finding)}`,
        body: finding.body,
        listed: finding.listed === true,
      };
    }),
    ...(findings?.off_diff ?? findings?.offDiff ?? []).map((finding) => ({
      place: `[${finding.severity}] off-diff ${finding.path ?? ""}${heldBack(finding)}`,
      body: finding.body,
      listed: finding.listed === true,
    })),
  ];
  return { ordinary: placed.filter(({ listed }) => !listed), listed: placed.filter(({ listed }) => listed) };
}

export type RenderFindingsOptions = {
  /** When true and both lists are empty, print the empty message. */
  emptyMessage?: boolean;
};

export function formatFindingsLines(
  findings: ReviewFindings | null | undefined,
  opts: RenderFindingsOptions = {},
): string[] {
  const { ordinary, listed } = placeFindings(findings, " — ");
  const linesOf = ({ place, body }: PlacedFinding) => [place, body];
  const lines = [...ordinary.flatMap(linesOf), ...(listed.length > 0 ? [MORE_FINDINGS_LINE, ...listed.flatMap(linesOf)] : [])];
  if (opts.emptyMessage && lines.length === 0) lines.push("No findings.");
  return lines;
}

/** Print inline + off-diff findings the same way for oneshot `review` / `status --pretty`. */
export function renderFindings(
  findings: ReviewFindings | null | undefined,
  opts: RenderFindingsOptions = {},
): void {
  for (const line of formatFindingsLines(findings, opts)) console.log(line);
}
