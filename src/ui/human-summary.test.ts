import assert from "node:assert/strict";
import { test } from "node:test";
import { humanSummary } from "./human-summary.js";

test("humanSummary strips tool payloads and stray JSON and returns null when nothing readable remains", () => {
  const rows: Array<[string, string, string | null]> = [
    ["a fenced JSON tool payload", 'Useful prose.\n```json\n{"name":"review","arguments":{"base":"main"}}\n```', "Useful prose."],
    ["a bare tool object", '{"tool_calls":[{"function":{"name":"review","arguments":"{}"}}]}', null],
    ["a standalone JSON array line", "Readable summary.\n[1,2,3]\nStill readable.", "Readable summary.\nStill readable."],
    ["prose followed by a JSON payload", 'Review completed successfully.\n{"verdict":"approve","comments":[]}', "Review completed successfully."],
    ["a multi-line tool payload between prose", 'Review finished.\n{\n  "tool": "browser",\n  "arguments": "goto"\n}\nThanks!', "Review finished.\nThanks!"],
    ["a multi-line Anthropic tool-use payload between prose",
      'Reviewing now.\n{\n  "type": "tool_use",\n  "name": "view_file",\n  "input": {"path": "package.json"}\n}\nDone.', "Reviewing now.\nDone."],
    ["leftover fence ticks and orphan braces", "Readable summary.\n```\n}\n{", "Readable summary."],
    ["nothing readable", '```json\n{"name":"review","arguments":{}}\n```\n```', null],
  ];
  for (const [name, input, expected] of rows) assert.equal(humanSummary(input), expected, name);
});

test("humanSummary keeps prose, JSON examples and fenced code unchanged", () => {
  const rows: Array<[string, string]> = [
    ["a multi-line JSON example", "Suggested:\n{\n  \"retries\": 3\n}\nOK?"],
    ["a multi-line JSON example opened mid-line", 'Suggested config: {\n  "retries": 3\n}\nOK?'],
    ["an inline JSON example with a name", 'The new config block {"name": "api", "version": 2} is fine.\nMore text.'],
    ["a multi-line schema JSON example", 'Suggested:\n{\n  "name": "user",\n  "arguments": "email"\n}\nOK?'],
    ["nested JSON example elements", 'Suggested:\n{\n  "x": [\n    {"a": 1}\n  ]\n}\nOK?'],
    ["clean prose", "The implementation is clear.\nNo changes requested."],
    ["a TypeScript code example", "Example:\n```ts\nconst result = { ok: true };\n```"],
    ["brace-only lines inside fenced code", "Example:\n```ts\nif (x) {\n  run();\n}\n```"],
    ["brace-only lines inside an unlabeled fence", "Example:\n```\n{\n}\n```"],
    ["JSON values inside a code fence", "Example:\n```\n{\"a\": 1}\n```"],
    ["tool-shaped JSON inside a labeled code fence", 'Example:\n```ts\nconst call = {"tool": "browser", "arguments": "goto"};\n```\nDone.'],
    ["tool-shaped JSON inside an unlabeled code fence", 'Example:\n```\n{"tool": "browser"}\n```'],
  ];
  for (const [name, summary] of rows) assert.equal(humanSummary(summary), summary, name);
});
