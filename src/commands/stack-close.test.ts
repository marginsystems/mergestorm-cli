import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { StackDto } from "../api.js";
import { CommandError } from "../errors.js";
import { stackWatchObligation } from "../stack-watch-obligation.js";
import { cmdStackClose, openPrNumbers, parseStackCloseArgs, type StackCloseDeps } from "./stack-close.js";

describe("stack close", () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  const stack = {
    id: stackId,
    owner: "acme",
    repo: "widgets",
    layers: [
      { prNumber: 12, state: "merged" },
      { prNumber: 14, state: "clean" },
      { prNumber: 13, state: "dirty" },
      { prNumber: 11, state: "closed" },
    ],
    unit: { state: "growing", landPrNumber: 20, landPr: { prNumber: 20, state: "clean" } },
  } as unknown as StackDto;

  async function runClose(args: string[], deps: StackCloseDeps = {}) {
    const closed: string[] = [];
    const questions: string[] = [];
    const output: string[] = [];
    const originalLog = console.log;
    console.log = (...line: unknown[]) => output.push(line.map(String).join(" "));
    let error: unknown;
    try {
      await cmdStackClose(args, {
        loadConfig: async () => ({ apiKey: "msk_live_test", apiBase: "https://api.example.test" }),
        getEnrichedStack: async () => stack,
        closeStack: async (id) => {
          closed.push(id);
          return { closed: [20, 14, 13], abandoned: true, deleted: true };
        },
        ...deps,
        ...(deps.confirm ? { confirm: async (question: string) => { questions.push(question); return deps.confirm!(question); } } : {}),
      });
    } catch (err) {
      error = err;
    } finally {
      console.log = originalLog;
    }
    return { closed, questions, output: output.join("\n"), error };
  }

  test("parses one stack id with --yes and --json, and refuses anything else", () => {
    assert.deepEqual(parseStackCloseArgs(["--yes", stackId, "--json"]), { stackId, yes: true, asJson: true });
    assert.deepEqual(parseStackCloseArgs([stackId]), { stackId, yes: false, asJson: false });
    for (const args of [[], ["--yes"], ["not-a-uuid"], [stackId, stackId], [stackId, "--force"], [stackId, "-y"]]) {
      assert.throws(() => parseStackCloseArgs(args), /usage: mergestorm stack close <stack-id> \[--yes\] \[--json\]/);
    }
  });

  test("counts open layers and an open land PR once", () => {
    assert.deepEqual(openPrNumbers(stack), [13, 14, 20]);
    const landPrOf = (state: string) => ({ ...stack, unit: { ...stack.unit!, landPr: { ...stack.unit!.landPr!, state } } }) as StackDto;
    assert.deepEqual(openPrNumbers(landPrOf("closed")), [13, 14]);
    assert.deepEqual(openPrNumbers({ ...stack, unit: { ...stack.unit!, landPrNumber: 11, landPr: null } }), [13, 14]);
    assert.deepEqual(openPrNumbers({ ...stack, unit: undefined }), [13, 14]);
  });

  test("names the pull requests, asks, and closes on a yes", async () => {
    const run = await runClose([stackId], { confirm: async () => true });
    assert.equal(run.error, undefined);
    assert.deepEqual(run.questions, ["Close #13, #14, #20 on acme/widgets without merging and remove the stack?"]);
    assert.deepEqual(run.closed, [stackId]);
    assert.match(run.output, /Closed #20, #14, #13 without merging/);
  });

  test("closes nothing on a no", async () => {
    const run = await runClose([stackId], { confirm: async () => false });
    assert.equal(run.error, undefined);
    assert.deepEqual(run.closed, []);
    assert.match(run.output, /Nothing was closed/);
  });

  test("closes nothing without --yes when it cannot ask", async () => {
    for (const [args, deps] of [
      [[stackId], { confirm: null }],
      [[stackId, "--json"], { confirm: async () => true }],
    ] as Array<[string[], StackCloseDeps]>) {
      const run = await runClose(args, deps);
      assert.ok(run.error instanceof CommandError);
      assert.equal(run.error.exitCode, 2);
      assert.match(run.error.message, /^Nothing was closed\. This command would: Close #13, #14, #20 on acme\/widgets.*--yes/);
      assert.deepEqual(run.questions, []);
      assert.deepEqual(run.closed, []);
      assert.equal(run.output, "");
    }
  });

  test("--yes --json prints the API result and a finished watch without asking", async () => {
    const run = await runClose([stackId, "--yes", "--json"], {
      confirm: async () => false,
      getEnrichedStack: async () => { throw new Error("--yes needs no read"); },
    });
    assert.equal(run.error, undefined);
    assert.deepEqual(run.questions, []);
    assert.deepEqual(JSON.parse(run.output), {
      closed: [20, 14, 13],
      abandoned: true,
      deleted: true,
      watch: stackWatchObligation({ stackId, terminal: "closed" }),
    });
  });

  test("an unknown stack and a refused close are errors", async () => {
    const missing = await runClose([stackId], { getEnrichedStack: async () => null, confirm: async () => true });
    assert.ok(missing.error instanceof CommandError);
    assert.equal(missing.error.code, "stack_not_found");
    assert.deepEqual(missing.closed, []);
    const refused = new CommandError("Still open: #13", 1, "stack_close_failed");
    const failed = await runClose([stackId, "--yes"], { closeStack: async () => { throw refused; } });
    assert.equal(failed.error, refused);
    assert.equal(failed.output, "");
  });

  test("a stack with no open pull request says so in the question", async () => {
    const promoted = { ...stack, layers: [{ ...stack.layers[0]!, state: "merged" }], unit: { ...stack.unit!, landPrNumber: null, landPr: null } } as StackDto;
    const run = await runClose([stackId], { getEnrichedStack: async () => promoted, confirm: async () => false });
    assert.deepEqual(run.questions, ["Remove the stack on acme/widgets, which has no open pull request?"]);
  });
});
