import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFindingsLines, renderFindings } from "./findings.js";

test("renderFindings prints inline and camelCase offDiff", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    renderFindings({
      inline: [
        {
          path: "a.ts",
          line: 3,
          severity: "warning",
          title: "nits",
          body: "tighten this",
        },
      ],
      offDiff: [{ path: "b.ts", severity: "info", body: "docs" }],
    });
    assert.ok(lines.some((l) => l.includes("[warning] a.ts:3 — nits")));
    assert.ok(lines.some((l) => l.includes("tighten this")));
    assert.ok(lines.some((l) => l.includes("[info] off-diff b.ts")));
    assert.ok(lines.some((l) => l.includes("docs")));
    assert.equal(lines.some((l) => l.includes("No findings.")), false);
  } finally {
    console.log = original;
  }
});

test("formatFindingsLines says when a finding was held back by an owner decision and leaves other lines as they were", () => {
  const lines = formatFindingsLines({
    inline: [
      { path: "a.ts", line: 9, severity: "info", title: "Slow polling", body: "Polling every 5s is slow", ownerDecision: { text: "The 5s polling interval is deliberate." } },
      { path: "a.ts", line: 20, severity: "info", title: "Rename", body: "Rename this" },
      { path: "a.ts", line: 30, severity: "info", body: "No title", ownerDecision: {} },
    ],
    offDiff: [
      { path: "c.ts", severity: "info", body: "Retries are unbounded", ownerDecision: {} },
      { path: "d.ts", severity: "info", body: "docs" },
    ],
  });
  assert.deepEqual(lines.filter((line) => line.startsWith("[")), [
    "[info] a.ts:9 — Slow polling (held back: owner decision)",
    "[info] a.ts:20 — Rename",
    "[info] a.ts:30 (held back: owner decision)",
    "[info] off-diff c.ts (held back: owner decision)",
    "[info] off-diff d.ts",
  ]);
});

test("renderFindings prefers off_diff over offDiff and honors emptyMessage", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    renderFindings(
      {
        off_diff: [{ path: "snake.ts", severity: "error", body: "from snake" }],
        offDiff: [{ path: "camel.ts", severity: "error", body: "from camel" }],
      },
      { emptyMessage: true },
    );
    assert.ok(lines.some((l) => l.includes("off-diff snake.ts")));
    assert.equal(lines.some((l) => l.includes("camel.ts")), false);

    lines.length = 0;
    renderFindings({}, { emptyMessage: true });
    assert.ok(lines.some((l) => l.includes("No findings.")));

    lines.length = 0;
    renderFindings({}, { emptyMessage: false });
    assert.equal(lines.length, 0);
  } finally {
    console.log = original;
  }
});

test("renderFindings(null | undefined) prints empty message", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    renderFindings(null, { emptyMessage: true });
    assert.ok(lines.some((l) => l.includes("No findings.")));

    lines.length = 0;
    renderFindings(undefined, { emptyMessage: true });
    assert.ok(lines.some((l) => l.includes("No findings.")));
  } finally {
    console.log = original;
  }
});

test("formatFindingsLines prints listed findings after the others under their own line", () => {
  const finding = { path: "a.ts", line: 1, severity: "info", body: "body" };
  const lines = formatFindingsLines({
    inline: [{ ...finding, title: "Listed", listed: true }, { ...finding, title: "Real", severity: "warning" }],
    offDiff: [{ path: "b.ts", severity: "info", body: "far", listed: true }, { path: "c.ts", severity: "warning", body: "near" }],
  });
  assert.deepEqual(lines, [
    "[warning] a.ts:1 — Real", "body", "[warning] off-diff c.ts", "near",
    "More findings (lower confidence):", "[info] a.ts:1 — Listed", "body", "[info] off-diff b.ts", "far",
  ]);
});
