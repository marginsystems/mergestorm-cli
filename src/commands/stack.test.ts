import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { CommandError, REVIEW_EXIT } from "../errors.js";
import { createPrs, createPrsOnRepository, findOpenPrNumber, GraphqlBlockedError, type GhResult, type GithubApi, type GraphqlRunner } from "../gh.js";
import { type StackMeta } from "../stack-meta.js";
import { assertMayParentOntoRegistered, buildStackListLines, cmdStack, cmdStackStatus, cmdStackWatch, cmdStackCreate, cmdStackSet, cmdStackPublish, cmdStackSubmit, openStackWatch, findRegisteredParent, issueReviewModeFor, openPolicyPatch, parseAdoptTarget, parseStackAdoptArgs, parseStackCreateArgs, parseStackPublishArgs, parseStackResetArgs, parseStackSetArgs, parseStackSubmitArgs, requireStackId, stackPolicyLabels, stackRepairLine, stackSetSummary, stackShapeLine, type StackSubmitDeps, type StackCreateDeps, cmdStackWait } from "./stack.js";
import { type IssueReviewStatus, type StackDto, type StackPublication, type StackPublicationRequest } from "../api.js";
import { type RunStackWatchOptions, type StackWatchLoopResult } from "../stack-watch-loop.js";
import { publishBranchServerSide, type ServerPublishInput, type ServerPublishResult } from "../server-publish.js";
import { spawnSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { StackWatchError, StackWatchTimeoutError, type StackWatchEnvelope } from "../stack-watch.js";
import { STACK_WATCH_NOT_DONE_SENTENCE, stackWatchBackgroundCommand, stackWatchObligation } from "../stack-watch-obligation.js";
import { encodeCiFailureSeen } from "../stack-blockers.js";
import { stackVerdict } from "../stack-verdict.js";
import { ACME, GLOBEX, printed, signedIn, teamServer } from "../team-server.testkit.js";
import { loadConfig } from "../config.js";
import { withTeam } from "../team-choice.js";

const SAMPLE_META: StackMeta = {
  version: 2,
  trunk: "main",
  stacks: [
    {
      layers: [
        {
          branch: "feat/layer-1",
          parentBranch: "main",
        },
      ],
    },
  ],
  active: 0,
};

type SubmitHarness = {
  deps: StackSubmitDeps;
  saved: StackMeta[];
  createPrCalls: number;
  createPrBases: string[];
  createPrBatches: string[][];
  events: string[];
  adoptCalls: number;
  /** PR numbers passed to adoptStack, in call order. */
  adoptPrs: number[];
  adoptPolicies: Array<{ autoEnqueueWhenReady?: boolean } | undefined>;
  /** Stack ids returned by adoptStack, in call order. */
  adoptStackIds: string[];
  ensureParkCalls: number;
  pushCalls: string[];
};

function makeSubmitHarness(overrides: Partial<StackSubmitDeps> = {}): SubmitHarness {
  const saved: StackMeta[] = [];
  const pushCalls: string[] = [];
  const createPrBases: string[] = [];
  const createPrBatches: string[][] = [];
  const events: string[] = [];
  const adoptPrs: number[] = [];
  const adoptPolicies: Array<{ autoEnqueueWhenReady?: boolean } | undefined> = [];
  const adoptStackIds: string[] = [];
  let createPrCalls = 0;
  let adoptCalls = 0;
  let ensureParkCalls = 0;
  const {
    ensureUpperPark: ensureUpperParkOverride,
    createPrs: createPrsOverride,
    adoptStack: adoptStackOverride,
    ...rest
  } = overrides;
  const deps: StackSubmitDeps = {
    cwd: "/tmp/fake-repo",
    gitTopLevel: () => "/tmp/fake-repo",
    loadStackMeta: async (_cwd?: string, _stacksRoot?: string) =>
      structuredClone(SAMPLE_META),
    saveStackMeta: async (meta, _cwd?: string, _stacksRoot?: string) => {
      saved.push(structuredClone(meta));
    },
    parseGithubOriginRepo: () => ({ owner: "acme", repo: "widgets" }),
    ghReady: () => true,
    branchExists: () => true,
    fetchRemoteBranch: () => {},
    pushBranch: (branch) => {
      pushCalls.push(branch);
    },
    findOpenPrNumber: () => null,
    commitsAheadOf: () => 1,
    tipCommitSubject: () => "feat: layer one",
    tipCommitMessage: () => "feat: layer one\n\nBody.\n",
    buildPrBodyFromCommit: () => "## Summary\n- feat: layer one\n",
    createPrs: (input) => {
      events.push(`createPrs:${input.prs.length}`);
      createPrBatches.push(input.prs.map((pr) => pr.head));
      for (const pr of input.prs) createPrBases.push(pr.base);
      if (createPrsOverride) {
        const numbers = createPrsOverride(input);
        createPrCalls += input.prs.length;
        return numbers;
      }
      return input.prs.map(() => {
        createPrCalls += 1;
        return 40 + createPrCalls;
      });
    },
    loadConfig: async () => ({ apiKey: "msk_live_test", apiBase: "https://api.example.test" }),
    claimStackPulls: async (_cfg, input) => {
      events.push(`claim:${input.heads.join(",")}`);
    },
    listStacks: async () => [],
    issueReviewMode: async () => "off" as const,
    adoptStack: async (owner, repo, prNumber, cfg, policy) => {
      events.push(`adopt:${prNumber}`);
      adoptCalls += 1;
      adoptPrs.push(prNumber);
      adoptPolicies.push(policy);
      const result = adoptStackOverride
        ? await adoptStackOverride(owner, repo, prNumber, cfg, policy)
        : {
            stack: { id: "11111111-1111-4111-8111-111111111111", trunkBranch: "main" },
            chain: [],
          };
      const adoptData = result as { stack?: { id?: unknown } | null };
      adoptStackIds.push(
        adoptData && typeof adoptData.stack?.id === "string"
          ? adoptData.stack.id
          : "",
      );
      return result;
    },
    ensureUpperPark: async (stackId, cfg) => {
      events.push("ensureUpperPark");
      ensureParkCalls += 1;
      if (ensureUpperParkOverride) return ensureUpperParkOverride(stackId, cfg);
      throw new Error("ensureUpperPark should not run");
    },
    ...rest,
  };
  return {
    deps,
    saved,
    get createPrCalls() {
      return createPrCalls;
    },
    createPrBases,
    createPrBatches,
    events,
    get adoptCalls() {
      return adoptCalls;
    },
    adoptPrs,
    adoptPolicies,
    adoptStackIds,
    get ensureParkCalls() {
      return ensureParkCalls;
    },
    pushCalls,
  };
}

async function captureStackOutput(
  fn: () => Promise<void>,
): Promise<{ stdout: string[]; stderr: string[]; error: unknown }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
  try {
    await fn();
    return { stdout, stderr, error: null };
  } catch (error) {
    return { stdout, stderr, error };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

test("parseStackCreateArgs parses name, onto, trunk, extend, json", () => {
  assert.deepEqual(parseStackCreateArgs(["feat/foo", "--onto", "main", "--json"]), {
    name: "feat/foo",
    onto: "main",
    trunk: undefined,
    extend: false,
    autoLand: undefined,
    autoReview: undefined,
    autoPatch: undefined,
    autoResolveConflicts: undefined,
    autoFixCi: undefined,
    asJson: true,
  });
  assert.deepEqual(parseStackCreateArgs(["--onto=ms/a", "--trunk", "master", "--extend"]), {
    name: undefined,
    onto: "ms/a",
    trunk: "master",
    extend: true,
    autoLand: undefined,
    autoReview: undefined,
    autoPatch: undefined,
    autoResolveConflicts: undefined,
    autoFixCi: undefined,
    asJson: false,
  });
  assert.equal(parseStackCreateArgs(["--auto-land", "on"]).autoLand, true);
  assert.equal(parseStackCreateArgs(["--auto-land=off"]).autoLand, false);
});

test("parseStackCreateArgs reads --auto-review / --auto-patch as on|off only", () => {
  const parsed = parseStackCreateArgs(["--auto-review", "off", "--auto-patch=on"]);
  assert.equal(parsed.autoReview, false);
  assert.equal(parsed.autoPatch, true);
  assert.equal(parsed.autoLand, undefined);
  // Absent means "follow the account flag"; there is no `default` at open.
  assert.equal(parseStackCreateArgs([]).autoReview, undefined);
  assert.throws(() => parseStackCreateArgs(["--auto-patch", "default"]), /--auto-patch on\|off/);
});

test("cmdStackCreate persists --auto-review / --auto-patch in the saved stack metadata", async () => {
  const saved: StackMeta[] = [];
  const deps: StackCreateDeps = {
    cwd: "/tmp/fake-repo",
    gitTopLevel: () => "/tmp/fake-repo",
    worktreeDirty: () => false,
    currentBranch: () => "main",
    branchExists: (branch) => branch === "main",
    defaultLayerBranchName: () => "feat/new",
    createBranchFromHead: () => {},
    deleteBranch: () => {},
    discoverTrunk: () => "main",
    loadStackMeta: async () => null,
    saveStackMeta: async (meta) => {
      saved.push(structuredClone(meta));
    },
    parseGithubOriginRepo: () => null,
  };

  await cmdStackCreate(["--auto-patch", "off", "--json"], deps);

  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.stacks[0]!.autoPatchOverride, false);
  assert.equal(saved[0]!.stacks[0]!.autoReviewOverride, undefined);
  assert.equal(saved[0]!.stacks[0]!.autoEnqueueWhenReady, undefined);
});

test("parseStackCreateArgs reads --auto-resolve-conflicts / --auto-fix-ci as on|off only", () => {
  const parsed = parseStackCreateArgs(["--auto-resolve-conflicts", "on", "--auto-fix-ci=off"]);
  assert.equal(parsed.autoResolveConflicts, true);
  assert.equal(parsed.autoFixCi, false);
  assert.equal(parseStackCreateArgs([]).autoFixCi, undefined);
  assert.throws(() => parseStackCreateArgs(["--auto-fix-ci", "default"]), /--auto-fix-ci on\|off/);
  assert.equal(parseStackSubmitArgs(["--auto-fix-ci", "on"]).autoFixCi, true);
  assert.equal(parseStackSubmitArgs(["--auto-resolve-conflicts=off"]).autoResolveConflicts, false);
  const adopt = parseStackAdoptArgs(["acme/widgets#12", "--auto-resolve-conflicts", "on"]);
  assert.equal(adopt.autoResolveConflicts, true);
  assert.equal(adopt.autoFixCi, undefined);
});

test("cmdStackCreate persists --auto-resolve-conflicts / --auto-fix-ci in the saved stack metadata", async () => {
  const saved: StackMeta[] = [];
  const deps: StackCreateDeps = {
    cwd: "/tmp/fake-repo",
    gitTopLevel: () => "/tmp/fake-repo",
    worktreeDirty: () => false,
    currentBranch: () => "main",
    branchExists: (branch) => branch === "main",
    defaultLayerBranchName: () => "feat/new",
    createBranchFromHead: () => {},
    deleteBranch: () => {},
    discoverTrunk: () => "main",
    loadStackMeta: async () => null,
    saveStackMeta: async (meta) => {
      saved.push(structuredClone(meta));
    },
    parseGithubOriginRepo: () => null,
  };

  await cmdStackCreate(["--auto-resolve-conflicts", "on", "--auto-fix-ci", "off", "--json"], deps);

  assert.equal(saved[0]!.stacks[0]!.autoResolveConflictsOverride, true);
  assert.equal(saved[0]!.stacks[0]!.autoFixCiOverride, false);
});

test("parseStackSetArgs reads auto-resolve-conflicts and auto-fix-ci tri-state", () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(
    parseStackSetArgs([stackId, "--auto-resolve-conflicts", "on", "--auto-fix-ci=default"]),
    { stackId, autoResolveConflicts: true, autoFixCi: null, asJson: false },
  );
  assert.throws(() => parseStackSetArgs([stackId, "--auto-fix-ci", "maybe"]), /on\|off\|default/);
  assert.deepEqual(
    stackSetSummary({ stackId, autoResolveConflicts: true, autoFixCi: null, asJson: false }),
    ["Auto-resolve merge conflicts on", "Auto-fix failing CI default (account setting)"],
  );
  assert.deepEqual(
    openPolicyPatch({ autoResolveConflicts: true, autoFixCi: false }),
    { autoResolveConflictsOverride: true, autoFixCiOverride: false },
  );
  assert.deepEqual(
    stackPolicyLabels({ autoResolveConflictsOverride: true, autoFixCiOverride: false }),
    ["auto-resolve-conflicts on", "auto-fix-ci off"],
  );
});

test("parseStackCreateArgs rejects unknown flags", () => {
  assert.throws(() => parseStackCreateArgs(["--nope"]), CommandError);
});

test("cmdStackCreate persists --auto-land in the saved stack metadata", async () => {
  const saved: StackMeta[] = [];
  const deps: StackCreateDeps = {
    cwd: "/tmp/fake-repo",
    gitTopLevel: () => "/tmp/fake-repo",
    worktreeDirty: () => false,
    currentBranch: () => "main",
    branchExists: (branch) => branch === "main",
    defaultLayerBranchName: () => "feat/new",
    createBranchFromHead: () => {},
    deleteBranch: () => {},
    discoverTrunk: () => "main",
    loadStackMeta: async () => null,
    saveStackMeta: async (meta) => {
      saved.push(structuredClone(meta));
    },
    parseGithubOriginRepo: () => null,
  };

  await cmdStackCreate(["--auto-land", "on", "--json"], deps);

  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.stacks[0]!.autoEnqueueWhenReady, true);
  assert.deepEqual(saved[0]!.stacks[0]!.layers, [
    { branch: "feat/new", parentBranch: "main" },
  ]);
});

test("parseStackSubmitArgs accepts --extend and --json", () => {
  assert.deepEqual(parseStackSubmitArgs(["--extend", "--json"]), {
    extend: true,
    autoLand: undefined,
    autoReview: undefined,
    autoPatch: undefined,
    autoResolveConflicts: undefined,
    autoFixCi: undefined,
    rest: false,
    serverSide: false,
    asJson: true,
  });
  assert.deepEqual(parseStackSubmitArgs([]), {
    extend: false,
    autoLand: undefined,
    autoReview: undefined,
    autoPatch: undefined,
    autoResolveConflicts: undefined,
    autoFixCi: undefined,
    rest: false,
    serverSide: false,
    asJson: false,
  });
  assert.equal(parseStackSubmitArgs(["--rest"]).rest, true);
  assert.equal(parseStackSubmitArgs(["--auto-land", "on"]).autoLand, true);
  assert.equal(parseStackSubmitArgs(["--auto-land=off"]).autoLand, false);
  assert.equal(parseStackSubmitArgs(["--auto-review", "on"]).autoReview, true);
  assert.equal(parseStackSubmitArgs(["--auto-patch=off"]).autoPatch, false);
  assert.throws(() => parseStackSubmitArgs(["--auto-review", "default"]), /--auto-review on\|off/);
});

test("parseStackSubmitArgs rejects unknown flags", () => {
  assert.throws(() => parseStackSubmitArgs(["--force"]), /stack submit/);
});

test("parseStackSetArgs requires a stack id and at least one policy flag", () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(parseStackSetArgs([stackId, "--auto-land", "on", "--json"]), {
    stackId,
    autoLand: true,
    asJson: true,
  });
  assert.equal(
    parseStackSetArgs(["--auto-land=off", stackId]).autoLand,
    false,
  );
  assert.throws(() => parseStackSetArgs([stackId]), /stack set/);
});

test("parseStackSetArgs reads tri-state overrides where default writes null", () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(
    parseStackSetArgs([stackId, "--auto-review", "off", "--auto-patch=default"]),
    { stackId, autoReview: false, autoPatch: null, asJson: false },
  );
  assert.deepEqual(parseStackSetArgs([stackId, "--auto-patch", "on"]), {
    stackId,
    autoPatch: true,
    asJson: false,
  });
  // Auto land stays boolean-only: no `default` on the account-seeded flag.
  assert.throws(() => parseStackSetArgs([stackId, "--auto-land", "default"]), /on\|off/);
  assert.throws(() => parseStackSetArgs([stackId, "--auto-review", "maybe"]), /on\|off\|default/);
});

test("cmdStackSet writes Auto land and prints the API JSON response", async () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  let call: { stackId: string; policy: unknown } | undefined;
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
  try {
    await cmdStackSet([stackId, "--auto-land", "on", "--json"], {
      loadConfig: async () => ({
        apiKey: "msk_live_test",
        apiBase: "https://api.example.test",
      }),
      setStackPolicy: async (seenId, policy) => {
        call = { stackId: seenId, policy };
        return { autoEnqueueWhenReady: policy.autoEnqueueWhenReady };
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(call, { stackId, policy: { autoEnqueueWhenReady: true } });
  assert.deepEqual(JSON.parse(output.join("\n")), {
    autoEnqueueWhenReady: true,
    watch: openStackWatch(stackId, { unread: true }),
  });
});

test("cmdStackSet sends only the override keys given, with default as null", async () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  let call: { stackId: string; policy: unknown } | undefined;
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
  try {
    await cmdStackSet([stackId, "--auto-patch", "off", "--auto-review", "default", "--json"], {
      loadConfig: async () => ({
        apiKey: "msk_live_test",
        apiBase: "https://api.example.test",
      }),
      setStackPolicy: async (seenId, policy) => {
        call = { stackId: seenId, policy };
        return { autoReviewOverride: null, autoPatchOverride: false };
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(call, {
    stackId,
    policy: { autoReviewOverride: null, autoPatchOverride: false },
  });
  assert.deepEqual(JSON.parse(output.join("\n")), {
    autoReviewOverride: null,
    autoPatchOverride: false,
    watch: openStackWatch(stackId, { unread: true }),
  });
});

test("stackSetSummary names each flag written", () => {
  assert.deepEqual(
    stackSetSummary({
      stackId: "x",
      autoLand: true,
      autoReview: null,
      autoPatch: false,
      asJson: false,
    }),
    ["Auto land on", "Auto-review default (account setting)", "Auto-patch off"],
  );
});

test("stackPolicyLabels prints only pinned overrides next to Auto land", () => {
  assert.deepEqual(stackPolicyLabels({ autoEnqueueWhenReady: false }), []);
  assert.deepEqual(
    stackPolicyLabels({
      autoEnqueueWhenReady: true,
      autoReviewOverride: false,
      autoPatchOverride: null,
    }),
    ["auto-land on", "auto-review off"],
  );
  assert.deepEqual(
    stackPolicyLabels({ autoPatchOverride: true }),
    ["auto-patch on"],
  );
});

const REGISTERED: StackDto[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    owner: "acme",
    repo: "widgets",
    trunkBranch: "mg-stack-1",
    landTarget: "main",
    archivedAt: null,
    layers: [
      {
        branch: "fix/existing-tip",
        parentBranch: "mg-stack-1",
        prNumber: 99,
        openedAt: null,
        mergedAt: null,
        closedAt: null,
        additions: null,
        deletions: null,
        openAdditions: null,
        openDeletions: null,
        position: 1,
        state: "clean",
        title: "existing",
        htmlUrl: null,
        ciStatus: "unknown",
        reviewStatus: "none",
        checks: null,
        vortexStatus: null,
        cycloneStatus: null,
        conflictDetail: null,
        lastRestackedSha: null,
        mergeable: null,
        mergeableState: null,
      },
    ],
  },
];

test("findRegisteredParent matches a registered layer branch", () => {
  const hit = findRegisteredParent(REGISTERED, "fix/existing-tip");
  assert.ok(hit);
  assert.equal(hit!.stackId, REGISTERED[0]!.id);
  assert.equal(hit!.prNumber, 99);
  assert.equal(findRegisteredParent(REGISTERED, "main"), null);
});

test("findRegisteredParent scopes the match to the given owner/repo", () => {
  assert.ok(findRegisteredParent(REGISTERED, "fix/existing-tip", "acme", "widgets"));
  assert.equal(
    findRegisteredParent(REGISTERED, "fix/existing-tip", "other", "repo"),
    null,
  );
});

test("assertMayParentOntoRegistered refuses without --extend", () => {
  assert.throws(
    () => assertMayParentOntoRegistered("fix/existing-tip", REGISTERED, false, "create"),
    /--extend/,
  );
});

test("assertMayParentOntoRegistered allows with --extend", () => {
  const hit = assertMayParentOntoRegistered(
    "fix/existing-tip",
    REGISTERED,
    true,
    "submit",
  );
  assert.ok(hit);
  assert.equal(hit!.prNumber, 99);
});

function stackCreateDepsOn(current: string) {
  const saved: StackMeta[] = [];
  const branchedFrom: string[] = [];
  const deps: StackCreateDeps = {
    cwd: "/tmp/fake-repo",
    gitTopLevel: () => "/tmp/fake-repo",
    worktreeDirty: () => false,
    currentBranch: () => current,
    branchExists: (branch) => branch === "main" || branch === current,
    defaultLayerBranchName: () => "feat/new",
    createBranchFromHead: () => {
      branchedFrom.push("HEAD");
    },
    createBranchFrom: (_name, start) => {
      branchedFrom.push(start);
    },
    trunkStartRef: (trunk) => `origin/${trunk}`,
    deleteBranch: () => {},
    discoverTrunk: () => "main",
    loadStackMeta: async () => null,
    saveStackMeta: async (meta) => {
      saved.push(structuredClone(meta));
    },
    parseGithubOriginRepo: () => null,
  };
  return { deps, saved, branchedFrom };
}

test("cmdStackCreate on an old layer's branch starts a new single PR from trunk by default", async () => {
  const h = stackCreateDepsOn("feat/old-pr");
  const out = await captureStackOutput(() => cmdStackCreate([], h.deps));
  assert.equal(out.error, null);
  assert.deepEqual(h.branchedFrom, ["origin/main"]);
  assert.deepEqual(h.saved[0]!.stacks[0]!.layers, [{ branch: "feat/new", parentBranch: "main" }]);
  assert.match([...out.stdout, ...out.stderr].join("\n"), /a new single PR onto main \(branched from origin\/main\)/);
});

test("cmdStackCreate stacks onto the checked-out branch only with --extend", async () => {
  const h = stackCreateDepsOn("feat/old-pr");
  const out = await captureStackOutput(() => cmdStackCreate(["--extend"], h.deps));
  assert.equal(out.error, null);
  assert.deepEqual(h.branchedFrom, ["HEAD"]);
  assert.deepEqual(h.saved[0]!.stacks[0]!.layers, [{ branch: "feat/new", parentBranch: "feat/old-pr" }]);
  assert.match([...out.stdout, ...out.stderr].join("\n"), /a layer stacked on feat\/old-pr \(--extend\)/);
});

test("cmdStackCreate refuses --onto a non-trunk branch without --extend", async () => {
  const h = stackCreateDepsOn("main");
  await assert.rejects(
    cmdStackCreate(["--onto", "feat/old-pr", "--json"], h.deps),
    (err: unknown) => err instanceof CommandError && err.code === "implicit_stack" &&
      /mg stack create <name> --onto feat\/old-pr --extend/.test(err.message) &&
      /New stack from `main`: `mg stack create <name>`/.test(err.message),
  );
  assert.deepEqual(h.branchedFrom, []);
  assert.equal(h.saved.length, 0);
});

test("cmdStackCreate on trunk branches from HEAD", async () => {
  const h = stackCreateDepsOn("main");
  await cmdStackCreate(["--json"], h.deps);
  assert.deepEqual(h.branchedFrom, ["HEAD"]);
  assert.deepEqual(h.saved[0]!.stacks[0]!.layers, [{ branch: "feat/new", parentBranch: "main" }]);
});

test("stackShapeLine says how the PRs were made", () => {
  assert.equal(stackShapeLine({ layers: 1, base: "main", extendedStack: false }), "  A new single PR onto main.");
  assert.equal(stackShapeLine({ layers: 2, base: "main", extendedStack: false }), "  A new stack of 2 layers onto main.");
  assert.equal(stackShapeLine({ layers: 1, base: "main", extendedStack: true }), "  Added 1 layer to an existing stack (--extend).");
});

test("stack reset requires the explicit --force guard", () => {
  assert.doesNotThrow(() => parseStackResetArgs(["--force"]));
  assert.throws(() => parseStackResetArgs([]), /stack reset --force/);
  assert.throws(() => parseStackResetArgs(["--json"]), /stack reset --force/);
  assert.throws(
    () => parseStackResetArgs(["--force", "extra"]),
    /stack reset --force/,
  );
});

test("parseAdoptTarget accepts owner/repo#pr", () => {
  assert.deepEqual(parseAdoptTarget(["acme/widgets#12"]), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
  });
});

test("parseAdoptTarget accepts owner/repo and pr as separate args", () => {
  assert.deepEqual(parseAdoptTarget(["acme/widgets", "12"]), {
    owner: "acme",
    repo: "widgets",
    prNumber: 12,
  });
});

test("parseAdoptTarget rejects junk", () => {
  assert.throws(() => parseAdoptTarget(["nope"]), CommandError);
  assert.throws(() => parseAdoptTarget(["acme/widgets"]), CommandError);
});

test("parseStackAdoptArgs parses Auto land without consuming the target", () => {
  assert.deepEqual(
    parseStackAdoptArgs(["acme/widgets#12", "--auto-land", "on", "--json"]),
    {
      owner: "acme",
      repo: "widgets",
      prNumber: 12,
      autoLand: true,
      autoReview: undefined,
      autoPatch: undefined,
      autoResolveConflicts: undefined,
      autoFixCi: undefined,
      asJson: true,
    },
  );
  assert.equal(
    parseStackAdoptArgs(["--auto-land=off", "acme/widgets", "12"]).autoLand,
    false,
  );
  assert.throws(
    () => parseStackAdoptArgs(["acme/widgets#12", "--auto-land", "default"]),
    /on\|off/,
  );
  assert.deepEqual(
    parseStackAdoptArgs(["acme/widgets#12", "--auto-review=off", "--auto-patch", "on"]),
    {
      owner: "acme",
      repo: "widgets",
      prNumber: 12,
      autoLand: undefined,
      autoReview: false,
      autoPatch: true,
      autoResolveConflicts: undefined,
      autoFixCi: undefined,
      asJson: false,
    },
  );
  assert.throws(
    () => parseStackAdoptArgs(["acme/widgets#12", "--auto-patch", "default"]),
    /--auto-patch on\|off/,
  );
});

test("openPolicyPatch maps on|off flags to the wire policy and drops absent keys", () => {
  assert.equal(openPolicyPatch({}), undefined);
  assert.deepEqual(openPolicyPatch({ autoLand: true }), { autoEnqueueWhenReady: true });
  assert.deepEqual(
    openPolicyPatch({ autoReview: false, autoPatch: true }),
    { autoReviewOverride: false, autoPatchOverride: true },
  );
});

test("requireStackId accepts a UUID", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(requireStackId(id, "usage"), id);
});

test("requireStackId rejects non-UUID", () => {
  assert.throws(() => requireStackId("not-a-uuid", "usage"), CommandError);
  assert.throws(() => requireStackId(undefined, "usage"), CommandError);
});

test("cmdStackSubmit happy path pushes, creates PR, adopts, clears local state", async () => {
  const h = makeSubmitHarness();
  await cmdStackSubmit(["--json"], h.deps);
  assert.deepEqual(h.pushCalls, ["feat/layer-1"]);
  assert.equal(h.createPrCalls, 1);
  assert.equal(h.adoptCalls, 1);
  assert.deepEqual(h.adoptPolicies, [undefined]);
  assert.equal(h.saved.length, 1);
  // Active stack cleared — no layers left to submit.
  assert.equal(h.saved[0]!.stacks[0]!.layers.length, 0);
});

function waitFor(state: IssueReviewStatus["state"], round: number | null): IssueReviewStatus["wait"] {
  const status = state === "needs_answers" ? "points" : state === "pending" || state === "unreviewed" ? "round_running" : "approved";
  return { status, reason: state, verdictRound: round, verdictAt: null, answeredAt: null, retryAt: null, minutes: null };
}

function issueStatus(number: number, overrides: Partial<IssueReviewStatus> = {}): IssueReviewStatus {
  return {
    owner: "acme",
    repo: "widgets",
    number,
    enabled: true,
    mode: "auto",
    state: "approved",
    approvedBy: "vortex",
    round: 1,
    maxRounds: 4,
    verdict: "ready",
    summary: null,
    points: [],
    commentUrl: null,
    next: "",
    wait: waitFor(overrides.state ?? "approved", overrides.round === undefined ? 1 : overrides.round),
    ...overrides,
  };
}

test("cmdStackSubmit opens the PR once every issue a new layer links is approved or reviews are off", async () => {
  const asked: number[] = [];
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    tipCommitMessage: (branch) => (branch === "feat/a" ? "A\n\nFixes #12\n" : "B\n\nCloses #13\n"),
    getIssueReview: async (_cfg, target) => {
      asked.push(target.number);
      return issueStatus(target.number, target.number === 13 ? { state: "off", enabled: false } : {});
    },
    issueReviewMode: async () => {
      throw new Error("settings must not be read when every layer links an issue");
    },
  });
  await cmdStackSubmit([], h.deps);
  assert.deepEqual(asked, [12, 13]);
  assert.equal(h.createPrCalls, 2);
});

test("cmdStackSubmit refuses a layer whose linked issue is not approved and pushes nothing", async () => {
  const h = makeSubmitHarness({
    tipCommitMessage: () => "A\n\nFixes #12\n",
    getIssueReview: async (_cfg, target) =>
      issueStatus(target.number, {
        state: "needs_answers",
        approvedBy: null,
        verdict: "needs_answers",
        points: [{ kind: "question", text: "Which repo?" }],
        commentUrl: "https://github.com/acme/widgets/issues/12#issuecomment-1",
        next: "Answer the point in a comment on #12.",
      }),
  });
  const out = await captureStackOutput(() => cmdStackSubmit([], h.deps));
  assert.ok(out.error instanceof CommandError);
  assert.equal(out.error.code, "issue_not_approved");
  assert.equal(
    out.error.message,
    [
      "Vortex has not approved the linked issue yet; refusing to open the pull request.",
      "acme/widgets#12: needs_answers (round 1 of 4)",
      "  1. [question] Which repo?",
      "  Review: https://github.com/acme/widgets/issues/12#issuecomment-1",
      "  Next: Answer the point in a comment on #12.",
      "  Reply once in a comment on #12, accepting each blocking point's suggested fix or saying why not; then run `mergestorm issue wait 12 --repo acme/widgets --after-round 1` once.",
    ].join("\n"),
  );
  assert.deepEqual(h.pushCalls, []);
  assert.deepEqual(h.events, []);
});

test("cmdStackSubmit with issue reviews on refuses a new layer that links no issue", async () => {
  const h = makeSubmitHarness({ issueReviewMode: async () => "auto" as const });
  const out = await captureStackOutput(() => cmdStackSubmit([], h.deps));
  assert.ok(out.error instanceof CommandError);
  assert.equal(out.error.code, "issue_not_approved");
  assert.match(out.error.message, /feat\/layer-1 links no issue/);
  assert.match(out.error.message, /add `Fixes #N`/);
  assert.deepEqual(h.pushCalls, []);
});

test("cmdStackSubmit in mention mode opens PRs whose linked issue is not approved and PRs that link no issue", async () => {
  const linked = makeSubmitHarness({
    tipCommitMessage: () => "A\n\nFixes #12\n",
    getIssueReview: async (_cfg, target) => issueStatus(target.number, { mode: "mention", state: "needs_answers", approvedBy: null, verdict: "needs_answers" }),
  });
  await cmdStackSubmit([], linked.deps);
  assert.equal(linked.createPrCalls, 1);
  const unlinked = makeSubmitHarness({ issueReviewMode: async () => "mention" as const });
  await cmdStackSubmit([], unlinked.deps);
  assert.equal(unlinked.createPrCalls, 1);
});

test("cmdStackSubmit does not gate a layer whose PR is already open", async () => {
  const h = makeSubmitHarness({
    findOpenPrNumber: () => 99,
    getIssueReview: async () => {
      throw new Error("an open PR must not be gated");
    },
    issueReviewMode: async () => {
      throw new Error("an open PR must not be gated");
    },
  });
  await cmdStackSubmit([], h.deps);
  assert.equal(h.adoptCalls, 1);
});

test("cmdStackSubmit passes with a warning on a server without issue reviews and fails closed when it cannot ask", async () => {
  const older = makeSubmitHarness({ tipCommitMessage: () => "A\n\nFixes #12\n", getIssueReview: async () => null });
  const passed = await captureStackOutput(() => cmdStackSubmit([], older.deps));
  assert.equal(passed.error, null);
  assert.ok(passed.stdout.some((line) => line.includes("does not check issue reviews yet")));
  assert.equal(older.createPrCalls, 1);

  const notConnected = makeSubmitHarness({
    tipCommitMessage: () => "A\n\nFixes #12\n",
    getIssueReview: async () => {
      throw new CommandError("acme/widgets is not connected to this Mergestorm account. Connect it in Mergestorm, then try again.", 1, "not_found");
    },
  });
  const refused = await captureStackOutput(() => cmdStackSubmit([], notConnected.deps));
  assert.match(String((refused.error as Error | null)?.message), /Could not verify the Vortex reviews of the linked issues \(acme\/widgets is not connected/);
  assert.deepEqual(notConnected.pushCalls, []);

  const unreachable = makeSubmitHarness({
    tipCommitMessage: () => "A\n\nFixes #12\n",
    getIssueReview: async () => {
      throw new CommandError("Request timed out after 8000ms", 1, "api_timeout");
    },
  });
  const failed = await captureStackOutput(() => cmdStackSubmit([], unreachable.deps));
  assert.ok(failed.error instanceof CommandError);
  assert.match(failed.error.message, /Could not verify the Vortex reviews of the linked issues \(Request timed out after 8000ms\); refusing to submit/);
  assert.deepEqual(unreachable.pushCalls, []);

  const noSettings = makeSubmitHarness({
    issueReviewMode: async () => {
      throw new Error("fetch failed");
    },
  });
  const closed = await captureStackOutput(() => cmdStackSubmit([], noSettings.deps));
  assert.match(String((closed.error as Error | null)?.message), /Could not verify the Vortex reviews/);
});

test("cmdStackSubmit claims new heads before opening their PRs so Work never paints them unadopted", async () => {
  const h = makeSubmitHarness();
  await cmdStackSubmit([], h.deps);
  assert.deepEqual(h.events, ["claim:feat/layer-1", "createPrs:1", "adopt:41"]);
});

test("cmdStackSubmit claims nothing for a layer whose PR is already open", async () => {
  const h = makeSubmitHarness({ findOpenPrNumber: () => 99 });
  await cmdStackSubmit([], h.deps);
  assert.equal(h.events.some((event) => event.startsWith("claim:")), false);
});

test("cmdStackSubmit still opens and adopts when the claim fails", async () => {
  const h = makeSubmitHarness({
    claimStackPulls: async () => {
      throw new CommandError("Could not claim feat/layer-1: HTTP 503");
    },
  });
  await cmdStackSubmit([], h.deps);
  assert.equal(h.createPrCalls, 1);
  assert.equal(h.adoptCalls, 1);
});

test("cmdStackSubmit carries create-time Auto land metadata into a new stack", async () => {
  const meta: StackMeta = {
    ...structuredClone(SAMPLE_META),
    stacks: [
      {
        ...structuredClone(SAMPLE_META.stacks[0]!),
        autoEnqueueWhenReady: true,
      },
    ],
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
  });
  await cmdStackSubmit([], h.deps);
  assert.deepEqual(h.adoptPolicies, [{ autoEnqueueWhenReady: true }]);
});

test("cmdStackSubmit explicit Auto land flag beats metadata", async () => {
  const meta: StackMeta = {
    ...structuredClone(SAMPLE_META),
    stacks: [
      {
        ...structuredClone(SAMPLE_META.stacks[0]!),
        autoEnqueueWhenReady: true,
      },
    ],
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
  });
  await cmdStackSubmit(["--auto-land", "off"], h.deps);
  assert.deepEqual(h.adoptPolicies, [{ autoEnqueueWhenReady: false }]);
});

test("cmdStackSubmit keeps local state when adopt fails", async () => {
  const h = makeSubmitHarness({
    adoptStack: async () => {
      throw new CommandError("Failed to import stack (HTTP 500): {\"error\":\"boom\"}");
    },
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), CommandError);
  assert.equal(h.createPrCalls, 1);
  assert.equal(h.saved.length, 0);
});

test("cmdStackSubmit skips createPr when an open PR already exists", async () => {
  const h = makeSubmitHarness({
    findOpenPrNumber: () => 99,
  });
  await cmdStackSubmit([], h.deps);
  assert.equal(h.createPrCalls, 0);
  assert.equal(h.adoptCalls, 1);
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0]!.stacks[0]!.layers.length, 0);
});

test("cmdStackSubmit tells the human to leave an mg-stack-* bottom base", async () => {
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    adoptStack: async () => ({
      stack: { id: "11111111-1111-4111-8111-111111111111", trunkBranch: "mg-stack-7" },
      chain: [],
    }),
  });
  const out = await captureStackOutput(() => cmdStackSubmit([], h.deps));
  assert.equal(out.error, null);
  assert.match(
    out.stdout.join("\n"),
    /Bottom base is now mg-stack-7 \(Mergestorm-owned trunk\)\. Leave it\./,
  );
});

test("cmdStackSubmit prints no bottom-base line when the trunk is main", async () => {
  const h = makeSubmitHarness();
  const out = await captureStackOutput(() => cmdStackSubmit([], h.deps));
  assert.equal(out.error, null);
  assert.match(out.stdout.join("\n"), /Registered stack/);
  assert.doesNotMatch(out.stdout.join("\n"), /Bottom base is now/);
});

function apiOpenerHarness(overrides: Partial<StackSubmitDeps> = {}) {
  const apiCalls: string[] = [];
  const opened: Array<{ head: string; base: string; title: string; body: string }> = [];
  const h = makeSubmitHarness({
    ghReady: () => false,
    findOpenPrNumber: () => {
      throw new Error("gh lookup must not run");
    },
    createPrs: () => {
      throw new Error("gh create must not run");
    },
    findStackPull: async (_cfg, input) => {
      apiCalls.push(`find:${input.head}`);
      return null;
    },
    openStackPull: async (_cfg, input) => {
      apiCalls.push(`open:${input.head}->${input.base}`);
      opened.push({ head: input.head, base: input.base, title: input.title, body: input.body });
      return { number: 70 + opened.length, url: "", created: true };
    },
    ...overrides,
  });
  return { h, apiCalls, opened };
}

test("cmdStackSubmit with a ready gh keeps gh lookup/create and never calls the API opener", async () => {
  const h = makeSubmitHarness({
    findStackPull: async () => {
      throw new Error("API lookup must not run");
    },
    openStackPull: async () => {
      throw new Error("API opener must not run");
    },
  });
  await cmdStackSubmit([], h.deps);
  assert.equal(h.createPrCalls, 1);
  assert.deepEqual(h.adoptPrs, [41]);
});

test("cmdStackSubmit without a ready gh opens through the API with the gh title and body, then adopts", async () => {
  const { h, apiCalls, opened } = apiOpenerHarness();
  await cmdStackSubmit([], h.deps);
  assert.deepEqual(apiCalls, ["find:feat/layer-1", "open:feat/layer-1->main"]);
  assert.deepEqual(opened, [
    {
      head: "feat/layer-1",
      base: "main",
      title: "feat: layer one",
      body: "## Summary\n- feat: layer one\n",
    },
  ]);
  assert.deepEqual(h.pushCalls, ["feat/layer-1"]);
  assert.deepEqual(h.adoptPrs, [71]);
  assert.equal(h.saved.length, 1);
});

test("cmdStackSubmit through the API reuses an open PR without opening one", async () => {
  const { h, apiCalls } = apiOpenerHarness({
    findStackPull: async () => 99,
  });
  await cmdStackSubmit(["--json"], h.deps);
  assert.deepEqual(apiCalls, []);
  assert.deepEqual(h.adoptPrs, [99]);
});

test("cmdStackSubmit through the API reports created from the response", async () => {
  const { h } = apiOpenerHarness({
    openStackPull: async () => ({ number: 12, url: "", created: false }),
  });
  const out = await captureStackOutput(() => cmdStackSubmit(["--json"], h.deps));
  assert.equal(out.error, null);
  const json = JSON.parse(out.stdout.join("\n")) as { layers: Array<{ prNumber: number; created: boolean }> };
  assert.deepEqual(json.layers.map((l) => [l.prNumber, l.created]), [[12, false]]);
});

test("cmdStackSubmit opens a 3-layer stack onto the park through the API", async () => {
  const { h, apiCalls } = apiOpenerHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b", "feat/c"]),
    ensureUpperPark: async () => ({ freezeBranch: "mg-park-abc", created: true }),
  });
  await cmdStackSubmit([], h.deps);
  assert.deepEqual(apiCalls, [
    "find:feat/a",
    "find:feat/b",
    "find:feat/c",
    "open:feat/a->main",
    "open:feat/b->feat/a",
    "open:feat/c->mg-park-abc",
  ]);
  assert.deepEqual(h.adoptPrs, [71, 73]);
});

test("cmdStackSubmit stops before pushing when Cyclone is not installed and gh is not ready", async () => {
  const sentence =
    "Opening PRs needs either the GitHub CLI (gh auth login) or Mergestorm Surge installed on acme/widgets " +
    "(https://github.com/apps/mergestorm-surge/installations/new).";
  const { h } = apiOpenerHarness({
    findStackPull: async () => {
      throw new CommandError(sentence, 1, "cyclone_not_installed");
    },
  });
  await assert.rejects(
    () => cmdStackSubmit([], h.deps),
    (err: unknown) => err instanceof CommandError && err.message === sentence,
  );
  assert.deepEqual(h.pushCalls, []);
  assert.equal(h.adoptCalls, 0);
});

test("cmdStackSubmit refuses parenting onto a registered tip without --extend", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [
      {
        layers: [
          {
            branch: "feat/extra",
            parentBranch: "fix/existing-tip",
          },
        ],
      },
    ],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => structuredClone(REGISTERED),
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /--extend/);
  assert.equal(h.createPrCalls, 0);
  assert.equal(h.adoptCalls, 0);
});

test("cmdStackSubmit refuses a registered tip masquerading as meta.trunk", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "fix/existing-tip",
    stacks: [
      {
        layers: [
          {
            branch: "feat/extra",
            parentBranch: "fix/existing-tip",
          },
        ],
      },
    ],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => structuredClone(REGISTERED),
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /--extend/);
  assert.equal(h.createPrCalls, 0);
  assert.equal(h.adoptCalls, 0);
});

test("cmdStackSubmit allows registered tip parent with --extend", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [
      {
        autoEnqueueWhenReady: true,
        layers: [
          {
            branch: "feat/extra",
            parentBranch: "fix/existing-tip",
          },
        ],
      },
    ],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => structuredClone(REGISTERED),
  });
  await cmdStackSubmit(["--extend"], h.deps);
  assert.equal(h.createPrCalls, 1);
  assert.equal(h.adoptCalls, 1);
  assert.deepEqual(h.adoptPolicies, [undefined]);
});

test("cmdStackSubmit refuses a mid-stack layer that parents onto a registered tip", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [
      {
        layers: [
          { branch: "feat/a", parentBranch: "main" },
          { branch: "feat/b", parentBranch: "fix/existing-tip" },
        ],
      },
    ],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => structuredClone(REGISTERED),
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /--extend/);
  assert.equal(h.createPrCalls, 0);
  assert.equal(h.adoptCalls, 0);
});

test("cmdStackSubmit fails closed when registered stacks cannot be listed", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [
      {
        layers: [{ branch: "feat/extra", parentBranch: "feat/base" }],
      },
    ],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /registered stacks/);
  assert.equal(h.createPrCalls, 0);
  assert.equal(h.adoptCalls, 0);
});

test("cmdStackSubmit retries the registered-stack read once after a timeout", async () => {
  let listCalls = 0;
  const h = makeSubmitHarness({
    listStacks: async () => {
      listCalls += 1;
      if (listCalls === 1) {
        throw new CommandError(
          "Request timed out after 8s. Check network connectivity and API status.",
          1,
          "api_timeout",
        );
      }
      return [];
    },
  });
  await cmdStackSubmit([], h.deps);
  assert.equal(listCalls, 2);
  assert.equal(h.createPrCalls, 1);
});

test("cmdStackSubmit reads registered stacks twice at most before refusing", async () => {
  let listCalls = 0;
  const h = makeSubmitHarness({
    listStacks: async () => {
      listCalls += 1;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /registered stacks/);
  assert.equal(listCalls, 2);
  assert.equal(h.createPrCalls, 0);
});

test("cmdStackSubmit does not retry a registered-stack read the API rejected", async () => {
  let listCalls = 0;
  const h = makeSubmitHarness({
    listStacks: async () => {
      listCalls += 1;
      throw new CommandError("Failed to list stacks (HTTP 500): {}");
    },
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /registered stacks/);
  assert.equal(listCalls, 1);
  assert.equal(h.createPrCalls, 0);
});

function extraLayer(
  branch: string,
  parentBranch: string | null,
  position: number,
): StackDto["layers"][number] {
  return {
    ...REGISTERED[0]!.layers[0]!,
    branch,
    parentBranch,
    position,
    prNumber: 90 + position,
    title: branch,
  };
}

test("cmdStackSubmit opens a 3-layer stack onto the park freeze for PR3", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [
      {
        layers: [
          { branch: "feat/a", parentBranch: "main" },
          { branch: "feat/b", parentBranch: "feat/a" },
          { branch: "feat/c", parentBranch: "feat/b" },
        ],
      },
    ],
    active: 0,
  };
  const STACK_A = "11111111-1111-4111-8111-111111111111";
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    ensureUpperPark: async () => ({ freezeBranch: "mg-park-1-g1", created: true }),
    adoptStack: async (owner, repo, prNumber) => ({
      // Simulate the fixed server: the re-adopt of the freeze-based PR rejoins
      // the same stack instead of insertStack-ing a separate unit-less stack.
      stack: { id: STACK_A, trunkBranch: "main" },
      chain: prNumber === 43 ? [{ branch: "feat/c", parentBranch: "mg-park-1-g1", prNumber: 43, position: 3 }] : [],
    }),
  });
  await cmdStackSubmit(["--json", "--auto-land", "on"], h.deps);
  assert.deepEqual(h.pushCalls, ["feat/a", "feat/b", "feat/c"]);
  assert.deepEqual(h.createPrBases, ["main", "feat/a", "mg-park-1-g1"]);
  assert.equal(h.ensureParkCalls, 1);
  assert.equal(h.adoptCalls, 2);
  assert.equal(h.createPrCalls, 3);
  // First adopt registers PR1/PR2; the second adopts the park-based PR3 and
  // must land it in the same stack that owns PR1/PR2 — not an orphan stack.
  assert.deepEqual(h.adoptPrs, [41, 43]);
  assert.deepEqual(h.adoptPolicies, [
    { autoEnqueueWhenReady: true },
    { autoEnqueueWhenReady: true },
  ]);
  assert.deepEqual(h.adoptStackIds, [STACK_A, STACK_A]);
});

test("cmdStackSubmit --json stdout is one JSON value without park/push progress (#2036)", async () => {
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [
      {
        layers: [
          { branch: "feat/a", parentBranch: "main" },
          { branch: "feat/b", parentBranch: "feat/a" },
          { branch: "feat/c", parentBranch: "feat/b" },
        ],
      },
    ],
    active: 0,
  };
  const STACK_A = "11111111-1111-4111-8111-111111111111";
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    ensureUpperPark: async () => ({ freezeBranch: "mg-park-1-g1", created: true }),
    adoptStack: async (_owner, _repo, prNumber) => ({
      stack: { id: STACK_A, trunkBranch: "main" },
      chain: prNumber === 43
        ? [{ branch: "feat/c", parentBranch: "mg-park-1-g1", prNumber: 43, position: 3 }]
        : [],
    }),
  });
  const captured = await captureStackOutput(() => cmdStackSubmit(["--json"], h.deps));
  assert.equal(captured.error, null);
  const stdout = captured.stdout.join("\n");
  assert.doesNotMatch(stdout, /Pushing /);
  assert.doesNotMatch(stdout, /Ensuring upper-park/);
  assert.doesNotMatch(stdout, /Opening PR /);
  assert.doesNotMatch(stdout, /Registering stack/);
  const body = JSON.parse(stdout);
  assert.equal(body.owner, "acme");
  assert.equal(body.repo, "widgets");
  assert.equal(body.stackId, STACK_A);
  assert.equal(body.trunk, "main");
  assert.deepEqual(body.watch, openStackWatch(STACK_A));
  assert.equal(body.watch.done, false);
  assert.deepEqual(body.watch.next, {
    tool: "stack_wait", args: { stack_id: STACK_A, timeout_s: 45 }, command: `mg stack wait ${STACK_A} --json`,
    background: `mg stack watch ${STACK_A}`,
  });
  assert.match(captured.stderr.join("\n"), /Pushing /);
  assert.match(captured.stderr.join("\n"), /Ensuring upper-park/);
});

test("cmdStackSubmit --extend onto a 2-layer tip mints park then opens onto it", async () => {
  const registered: StackDto[] = [
    {
      ...REGISTERED[0]!,
      layers: [
        extraLayer("feat/a", "mg-stack-1", 1),
        extraLayer("feat/b", "feat/a", 2),
      ],
    },
  ];
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [{ layers: [{ branch: "feat/c", parentBranch: "feat/b" }] }],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => structuredClone(registered),
    ensureUpperPark: async () => ({ freezeBranch: "mg-park-1-g1", created: true }),
  });
  await cmdStackSubmit(["--extend"], h.deps);
  assert.deepEqual(h.createPrBases, ["mg-park-1-g1"]);
  assert.equal(h.ensureParkCalls, 1);
  assert.equal(h.adoptCalls, 1);
});

test("cmdStackSubmit --extend onto a parked tip reuses the freeze without minting", async () => {
  const registered: StackDto[] = [
    {
      ...REGISTERED[0]!,
      layers: [
        extraLayer("feat/a", "mg-stack-1", 1),
        extraLayer("feat/b", "feat/a", 2),
        extraLayer("feat/c", "mg-park-1-g1", 3),
      ],
    },
  ];
  const meta: StackMeta = {
    version: 2,
    trunk: "main",
    stacks: [{ layers: [{ branch: "feat/d", parentBranch: "feat/c" }] }],
    active: 0,
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    listStacks: async () => structuredClone(registered),
  });
  await cmdStackSubmit(["--extend"], h.deps);
  assert.deepEqual(h.createPrBases, ["mg-park-1-g1"]);
  assert.equal(h.ensureParkCalls, 0);
  assert.equal(h.adoptCalls, 1);
});

function chainMeta(branches: string[], parent = "main"): StackMeta {
  return {
    version: 2,
    trunk: "main",
    stacks: [
      {
        layers: branches.map((branch, i) => ({
          branch,
          parentBranch: i === 0 ? parent : branches[i - 1]!,
        })),
      },
    ],
    active: 0,
  };
}

function fakeGraphql(options: { failOnRequest?: number } = {}) {
  const mutations: number[] = [];
  let next = 100;
  const runner: GraphqlRunner = (request) => {
    const aliases = Object.keys(request.variables);
    mutations.push((request.query.match(/createPullRequest\(/g) ?? []).length);
    if (options.failOnRequest === mutations.length) {
      return {
        data: null,
        errors: [{ message: "Head sha can't be blank, Base sha can't be blank" }],
      };
    }
    const data: Record<string, unknown> = {};
    aliases.forEach((_, i) => {
      next += 1;
      data[`pr${i}`] = { pullRequest: { number: next } };
    });
    return { data };
  };
  return { runner, mutations };
}

const SEVEN = ["feat/l1", "feat/l2", "feat/l3", "feat/l4", "feat/l5", "feat/l6", "feat/l7"];

test("cmdStackSubmit opens a fresh 7-layer stack in two GraphQL creates around the park", async () => {
  const gql = fakeGraphql();
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(SEVEN),
    createPrs: (input) => createPrsOnRepository("R_repo", input.prs, gql.runner),
    ensureUpperPark: async () => ({ freezeBranch: "mg-park-1-g1", created: true }),
  });
  const captured = await captureStackOutput(() => cmdStackSubmit(["--json"], h.deps));
  assert.equal(captured.error, null);
  assert.deepEqual(h.pushCalls, SEVEN);
  assert.deepEqual(gql.mutations, [2, 5]);
  assert.deepEqual(h.createPrBatches, [SEVEN.slice(0, 2), SEVEN.slice(2)]);
  assert.deepEqual(h.createPrBases, [
    "main",
    "feat/l1",
    "mg-park-1-g1",
    "mg-park-1-g1",
    "mg-park-1-g1",
    "mg-park-1-g1",
    "mg-park-1-g1",
  ]);
  assert.deepEqual(h.events, [
    "claim:feat/l1,feat/l2,feat/l3,feat/l4,feat/l5,feat/l6,feat/l7",
    "createPrs:2",
    "adopt:101",
    "ensureUpperPark",
    "createPrs:5",
    "adopt:107",
  ]);
  const body = JSON.parse(captured.stdout.join("\n"));
  assert.deepEqual(
    body.layers.map((row: { branch: string; prNumber: number }) => [row.branch, row.prNumber]),
    SEVEN.map((branch, i) => [branch, 101 + i]),
  );
});

test("cmdStackSubmit opens a 2-layer stack in one request without a park", async () => {
  const gql = fakeGraphql();
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    createPrs: (input) => createPrsOnRepository("R_repo", input.prs, gql.runner),
  });
  await cmdStackSubmit([], h.deps);
  assert.deepEqual(gql.mutations, [2]);
  assert.deepEqual(h.createPrBases, ["main", "feat/a"]);
  assert.equal(h.ensureParkCalls, 0);
  assert.deepEqual(h.adoptPrs, [101]);
});

test("cmdStackSubmit skips an already-open PR inside a wave and keeps layer order", async () => {
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    findOpenPrNumber: (_owner, _repo, branch) => (branch === "feat/a" ? 99 : null),
  });
  const captured = await captureStackOutput(() => cmdStackSubmit(["--json"], h.deps));
  assert.equal(captured.error, null);
  assert.deepEqual(h.createPrBatches, [["feat/b"]]);
  assert.deepEqual(h.adoptPrs, [99]);
  const body = JSON.parse(captured.stdout.join("\n"));
  assert.deepEqual(
    body.layers.map((row: { branch: string; prNumber: number; created: boolean }) => [
      row.branch,
      row.prNumber,
      row.created,
    ]),
    [
      ["feat/a", 99, false],
      ["feat/b", 41, true],
    ],
  );
});

test("cmdStackSubmit --extend onto a parked tip opens 7 layers as one wave chunked 5 + 2", async () => {
  const registered: StackDto[] = [
    {
      ...REGISTERED[0]!,
      layers: [
        extraLayer("feat/a", "mg-stack-1", 1),
        extraLayer("feat/b", "feat/a", 2),
        extraLayer("feat/c", "mg-park-1-g1", 3),
      ],
    },
  ];
  const gql = fakeGraphql();
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(SEVEN, "feat/c"),
    listStacks: async () => structuredClone(registered),
    createPrs: (input) => createPrsOnRepository("R_repo", input.prs, gql.runner),
  });
  await cmdStackSubmit(["--extend"], h.deps);
  assert.deepEqual(h.createPrBatches, [SEVEN]);
  assert.deepEqual(gql.mutations, [5, 2]);
  assert.equal(h.ensureParkCalls, 0);
  assert.deepEqual(h.adoptPrs, [101]);
});

test("cmdStackSubmit fails the first wave on a GraphQL error without adopting", async () => {
  const gql = fakeGraphql({ failOnRequest: 1 });
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    createPrs: (input) => createPrsOnRepository("R_repo", input.prs, gql.runner),
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), (err: unknown) => {
    assert.ok(err instanceof CommandError);
    assert.match(err.message, /Head sha can't be blank/);
    assert.doesNotMatch(err.message, /GitHub did open/);
    return true;
  });
  assert.equal(h.adoptCalls, 0);
  assert.equal(h.saved.length, 0);
});

test("cmdStackSubmit fails the upper wave on a GraphQL error after the first adopt only", async () => {
  const gql = fakeGraphql({ failOnRequest: 2 });
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(SEVEN),
    createPrs: (input) => createPrsOnRepository("R_repo", input.prs, gql.runner),
    ensureUpperPark: async () => ({ freezeBranch: "mg-park-1-g1", created: true }),
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /Head sha can't be blank/);
  assert.deepEqual(h.events, [
    "claim:feat/l1,feat/l2,feat/l3,feat/l4,feat/l5,feat/l6,feat/l7",
    "createPrs:2",
    "adopt:101",
    "ensureUpperPark",
    "createPrs:5",
  ]);
  assert.equal(h.saved.length, 0);
});

function recordApiModes(overrides: Partial<StackSubmitDeps> = {}) {
  const lookups: Array<GithubApi | undefined> = [];
  const creates: Array<GithubApi | undefined> = [];
  const h = makeSubmitHarness({
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    findOpenPrNumber: (_owner, _repo, _branch, _cwd, options) => {
      lookups.push(options?.api);
      return null;
    },
    createPrs: (input) => {
      creates.push(input.api);
      return input.prs.map((_, i) => 101 + i);
    },
    ...overrides,
  });
  return { h, lookups, creates };
}

test("cmdStackSubmit uses GraphQL when neither --rest nor MERGESTORM_GITHUB_API is set", async () => {
  const { h, lookups, creates } = recordApiModes({ env: {} });
  await cmdStackSubmit([], h.deps);
  assert.ok(lookups.length > 0);
  assert.ok(lookups.every((api) => api === "graphql"));
  assert.deepEqual(creates, ["graphql"]);
});

test("cmdStackSubmit --rest forces REST for PR lookup and create", async () => {
  const { h, lookups, creates } = recordApiModes({ env: {} });
  await cmdStackSubmit(["--rest"], h.deps);
  assert.ok(lookups.length > 0);
  assert.ok(lookups.every((api) => api === "rest"));
  assert.deepEqual(creates, ["rest"]);
});

test("cmdStackSubmit honors MERGESTORM_GITHUB_API=rest", async () => {
  const { h, lookups, creates } = recordApiModes({ env: { MERGESTORM_GITHUB_API: "rest" } });
  await cmdStackSubmit([], h.deps);
  assert.ok(lookups.length > 0);
  assert.ok(lookups.every((api) => api === "rest"));
  assert.deepEqual(creates, ["rest"]);
});

test("cmdStackSubmit opens the stack over REST when the proxy blocks GitHub GraphQL", async () => {
  const blockMessage =
    "HTTP 403: GitHub GraphQL is not available from Claude Code sessions; use the REST API (gh api repos/{owner}/{repo}/...)";
  const ghCalls: string[][] = [];
  let nextPr = 300;
  const gh = (args: string[], input?: string): GhResult => {
    ghCalls.push(args);
    if (args[0] === "pr") return { ok: false, status: 1, stderr: blockMessage };
    if (args.includes("GET")) return { ok: true, stdout: "[]" };
    assert.ok(input);
    nextPr += 1;
    return { ok: true, stdout: JSON.stringify({ number: nextPr }) };
  };
  const graphql: GraphqlRunner = () => {
    throw new GraphqlBlockedError(`gh api graphql failed: ${blockMessage}`);
  };
  const h = makeSubmitHarness({
    env: {},
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    findOpenPrNumber: (owner, repo, branch, cwd, options) =>
      findOpenPrNumber(owner, repo, branch, cwd, { ...options, gh }),
    createPrs: (input) => createPrs({ ...input, repo: "widgets-blocked", graphql, gh }),
  });
  const captured = await captureStackOutput(() => cmdStackSubmit(["--json"], h.deps));
  assert.equal(captured.error, null);
  assert.deepEqual(h.adoptPrs, [301]);
  const body = JSON.parse(captured.stdout.join("\n"));
  assert.deepEqual(
    body.layers.map((row: { branch: string; prNumber: number }) => [row.branch, row.prNumber]),
    [
      ["feat/a", 301],
      ["feat/b", 302],
    ],
  );
  assert.ok(ghCalls.some((args) => args.includes("POST")));
});

test("cmdStackSubmit does not retry over REST on an ordinary GitHub GraphQL error", async () => {
  const ghCalls: string[][] = [];
  const gh = (args: string[]): GhResult => {
    ghCalls.push(args);
    return { ok: true, stdout: "[]" };
  };
  let call = 0;
  const graphql: GraphqlRunner = () => {
    call += 1;
    if (call === 1) return { data: { repository: { id: "R_plain" } } };
    return { data: null, errors: [{ message: "Head sha can't be blank" }] };
  };
  const h = makeSubmitHarness({
    env: {},
    loadStackMeta: async () => chainMeta(["feat/a", "feat/b"]),
    createPrs: (input) => createPrs({ ...input, repo: "widgets-plain-error", graphql, gh }),
  });
  await assert.rejects(() => cmdStackSubmit([], h.deps), /Head sha can't be blank/);
  assert.equal(ghCalls.length, 0);
  assert.equal(h.adoptCalls, 0);
});

const STRIP = /\u001b\[[0-9;]*m/g;
const strip = (s: string): string => s.replace(STRIP, "");

test("buildStackListLines empty state tells you how to start", () => {
  const text = strip(buildStackListLines([]).join("\n"));
  assert.match(text, /None yet/);
  assert.match(text, /stack create/);
  assert.match(text, /stack adopt/);
});

test("buildStackListLines lists a registered stack", () => {
  const text = strip(
    buildStackListLines([
      { ...REGISTERED[0]!, autoEnqueueWhenReady: true },
    ]).join("\n"),
  );
  assert.match(text, /acme\/widgets/);
  assert.match(text, /#99/);
  assert.match(text, /auto-land on/);
  assert.doesNotMatch(text, /None yet/);
});


test("stack status prints the enriched stack as one JSON value", async () => {
  const stack = structuredClone(REGISTERED[0]!);
  stack.layers[0]!.headSha = "abc1234567890";
  stack.layers[0]!.ciStatus = "failure";
  stack.layers[0]!.vortexStatus = "findings";
  const cfg = { apiKey: "msk_live_status_test", apiBase: "https://api.example.test" };
  const captured = await captureStackOutput(() => cmdStackStatus([stack.id, "--json"], {
    loadConfig: async () => cfg,
    getEnrichedStack: async (id, seenCfg) => {
      assert.equal(id, stack.id);
      assert.equal(seenCfg, cfg);
      return stack;
    },
    listMergeQueueEntries: async () => [],
  }));
  assert.equal(captured.error, null);
  assert.equal(captured.stdout.length, 1);
  const { attention, held, repair, queueWait, watch, ...printed } = JSON.parse(captured.stdout[0]!);
  assert.deepEqual(printed, stack);
  assert.equal(attention.prNumber, stack.layers[0]!.prNumber);
  assert.equal(held, null);
  assert.equal(queueWait, null);
  assert.equal(repair.kind, "ci_failure");
  assert.equal(repair.prNumber, stack.layers[0]!.prNumber);
  assert.equal(watch.done, false);
  assert.equal(watch.until, "landed");
  assert.deepEqual(watch.next.args, { stack_id: stack.id, enrolled_head_sha: "abc1234567890", timeout_s: 45 });
});

test("stack status names a merge conflict held while Cyclone pushes, to act on after the agents", async () => {
  const stack = { ...structuredClone(REGISTERED[0]!), cycloneConflictOff: "account_auto_resolve_off" as const };
  const head = "abc1234567890";
  Object.assign(stack.layers[0]!, {
    headSha: head, mergeableHeadSha: head, mergeable: false, mergeableState: "dirty", parentBranch: "main",
    cycloneStatus: "patching", agentRuns: [{ agent: "cyclone", status: "patching", sha: head }],
  });
  const deps = {
    loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
    getEnrichedStack: async () => stack,
    listMergeQueueEntries: async () => [],
  };
  const json = await captureStackOutput(() => cmdStackStatus([stack.id, "--json"], deps));
  const body = JSON.parse(json.stdout[0]!);
  assert.deepEqual(body.held, {
    prNumber: stack.layers[0]!.prNumber, headSha: head, blocker: "Merge conflicts vs main", bounceKind: null,
    actAfter: "agents_idle", waitingOn: ["cyclone"],
  });
  assert.equal(body.repair.kind, "merge_conflict");
  const human = await captureStackOutput(() => cmdStackStatus([stack.id], deps));
  const text = strip(human.stdout.join("\n"));
  assert.match(text, new RegExp(`Held: #${stack.layers[0]!.prNumber} Merge conflicts vs main\\. Plan the fix; act once Cyclone is idle and the watch returns attention\\.`));
  assert.ok(text.indexOf("Held:") < text.indexOf("Repair #"));
});

test("stack status shows the server verdict's blocker when the stack carries one and the local rule's when it does not", async () => {
  const local = structuredClone(REGISTERED[0]!);
  const head = "abc1234567890";
  Object.assign(local.layers[0]!, { headSha: head, ciStatus: "failure" });
  const pr = local.layers[0]!.prNumber;
  const deps = (stack: StackDto) => ({
    loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
    getEnrichedStack: async () => stack,
    listMergeQueueEntries: async () => [],
  });
  const today = JSON.parse((await captureStackOutput(() => cmdStackStatus([local.id, "--json"], deps(local)))).stdout[0]!);
  assert.equal(today.attention.blocker, "CI failed");
  assert.equal(today.held, null);
  assert.equal(today.repair.kind, "ci_failure");

  const verdict = {
    ...stackVerdict(local, [], {}, Date.now()),
    state: "progressing" as const, reason: "cyclone_patching", blocker: "Merge conflicts vs main", bounceKind: null,
    prNumber: pr, headSha: head, actAfter: "agents_idle" as const, repair: null,
    detail: { issues: [], currentCandidate: { prNumber: pr, headSha: head }, busy: [], waitingOn: ["cyclone" as const],
      agents: null, landGatePending: null, queueWait: null },
  };
  const served = { ...local, verdict };
  const json = JSON.parse((await captureStackOutput(() => cmdStackStatus([local.id, "--json"], deps(served)))).stdout[0]!);
  assert.equal(json.attention, null);
  assert.deepEqual(json.held, { prNumber: pr, headSha: head, blocker: "Merge conflicts vs main", bounceKind: null,
    actAfter: "agents_idle", waitingOn: ["cyclone"] });
  assert.equal(json.repair, null);
  const human = strip((await captureStackOutput(() => cmdStackStatus([local.id], deps(served)))).stdout.join("\n"));
  assert.match(human, new RegExp(`Held: #${pr} Merge conflicts vs main\\.`));
  assert.doesNotMatch(human, /CI failed/);
});

test("stack status --json reports missing stacks as one document and preserves failure status", async () => {
  const stackId = REGISTERED[0]!.id;
  const previousExitCode = process.exitCode;
  try {
    const captured = await captureStackOutput(() => cmdStackStatus([stackId, "--json"], {
      loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
      getEnrichedStack: async () => null,
    }));
    assert.equal(captured.error, null);
    assert.equal(captured.stdout.length, 1);
    const body = JSON.parse(captured.stdout[0]!);
    assert.deepEqual(body.error, { code: "not_found", stack_id: stackId });
    assert.deepEqual(
      { done: body.watch.done, reason: body.watch.reason, next: body.watch.next },
      { done: true, reason: "not_found", next: null },
    );
    assert.deepEqual(captured.stderr, []);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test("stack status human output includes enriched PR checks and head", async () => {
  const stack = structuredClone(REGISTERED[0]!);
  stack.layers[0]!.headSha = "abc1234567890";
  stack.layers[0]!.ciStatus = "pending";
  stack.layers[0]!.vortexStatus = "reviewing";
  const captured = await captureStackOutput(() => cmdStackStatus([stack.id], {
    loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
    getEnrichedStack: async () => stack,
    listMergeQueueEntries: async () => [],
  }));
  assert.equal(captured.error, null);
  const text = strip(captured.stdout.join("\n"));
  assert.match(text, /acme\/widgets/);
  assert.match(text, /#99@abc1234/);
  assert.match(text, /1\s+#99@abc1234\s+clean\s+fix\/existing-tip/);
  assert.equal((text.match(/#99/g) ?? []).length, 1);
  assert.match(text, /CI: pending/);
  assert.match(text, /Vortex: reviewing/);
});

test("stack status reports a live merge-queue wait in human and JSON output", async () => {
  const stack = structuredClone(REGISTERED[0]!);
  const entry = {
    id: "queue-entry", stackId: stack.id, owner: stack.owner, repo: stack.repo,
    state: "waiting" as const, position: 1, waitReason: "CI pending on abc1234", bounceReason: null,
    bounceDetail: null, enqueuedBy: "agent" as const, enqueuedVia: "cli" as const,
    enqueuedAt: new Date(Date.now() - 15 * 60_000).toISOString(), attempts: 1,
    landedPrNumbers: [], verifyHeadSha: null, verifyBaseSha: null, finishedAt: null,
    claimedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
  };
  const deps = {
    loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
    getEnrichedStack: async () => stack,
    listMergeQueueEntries: async (_cfg: unknown, opts?: { stackId?: string }) => {
      assert.equal(opts?.stackId, stack.id);
      return [entry];
    },
  };
  const json = await captureStackOutput(() => cmdStackStatus([stack.id, "--json"], deps));
  assert.deepEqual(JSON.parse(json.stdout[0]!).queueWait, {
    prNumber: stack.layers[0]!.prNumber,
    headSha: stack.layers[0]!.headSha ?? null,
    text: "Merge queue waiting for 12m: CI pending on abc1234",
    since: entry.claimedAt,
    waitReason: "CI pending on abc1234",
  });
  const human = await captureStackOutput(() => cmdStackStatus([stack.id], deps));
  assert.match(strip(human.stdout.join("\n")), /Queue: #99 Merge queue waiting for 12m: CI pending on abc1234/);
});

test("stack status uses a dash for enriched layers without a PR", async () => {
  const stack = structuredClone(REGISTERED[0]!);
  stack.layers[0]!.prNumber = 0;
  stack.layers[0]!.headSha = "abc1234567890";
  const captured = await captureStackOutput(() => cmdStackStatus([stack.id], {
    loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
    getEnrichedStack: async () => stack,
    listMergeQueueEntries: async () => [],
  }));
  assert.equal(captured.error, null);
  const text = strip(captured.stdout.join("\n"));
  assert.match(text, /—@abc1234\s+clean\s+fix\/existing-tip\s+CI:/);
  assert.doesNotMatch(text, /#0/);
});

test("stack status uses unknown for missing enriched check statuses", async () => {
  const stack = structuredClone(REGISTERED[0]!);
  Object.assign(stack.layers[0]!, { ciStatus: undefined, reviewStatus: undefined });
  const captured = await captureStackOutput(() => cmdStackStatus([stack.id], {
    loadConfig: async () => ({ apiKey: "test", apiBase: "https://api.example.test" }),
    getEnrichedStack: async () => stack,
    listMergeQueueEntries: async () => [],
  }));
  assert.equal(captured.error, null);
  const text = strip(captured.stdout.join("\n"));
  assert.match(text, /CI: unknown  review: unknown/);
  assert.doesNotMatch(text, /undefined/);
});

test("stack status dispatch rejects missing ids, extra arguments and unknown flags", async () => {
  for (const args of [[], ["not-a-uuid"], [REGISTERED[0]!.id, "extra"], [REGISTERED[0]!.id, "--wat"]]) {
    await assert.rejects(() => cmdStack(["status", ...args]), /usage: mergestorm stack status/);
  }
});

test("stack repair line prints a conflict note after the steps", () => {
  const repair = {
    kind: "merge_conflict" as const, prNumber: 7, headSha: "abc", branch: "feat/a", liveParent: "main", files: [],
    steps: "Merge main into feat/a.", note: "Cyclone will not resolve this conflict by itself.",
  };
  assert.deepEqual(stackRepairLine(repair), ["Repair #7 merge_conflict: Merge main into feat/a. Cyclone will not resolve this conflict by itself."]);
  assert.deepEqual(stackRepairLine({ ...repair, note: undefined }), ["Repair #7 merge_conflict: Merge main into feat/a."]);
});

function serverSideHarness(meta: StackMeta = SAMPLE_META) {
  const published: ServerPublishInput[] = [];
  const policies: Array<{ stackId: string; policy: unknown }> = [];
  const forbidden = (name: string) => () => {
    throw new Error(`${name} must not run with --server-side`);
  };
  const h = makeSubmitHarness({
    loadStackMeta: async () => structuredClone(meta),
    ghReady: forbidden("gh auth status"),
    pushBranch: forbidden("git push"),
    fetchRemoteBranch: forbidden("git fetch"),
    findOpenPrNumber: forbidden("gh pr list"),
    createPrs: forbidden("gh pr create"),
    findStackPull: async () => null,
    openStackPull: forbidden("the pulls endpoint"),
    adoptStack: forbidden("the adopt endpoint"),
    getStackPublication: forbidden("the parent publication read"),
    setStackPolicy: async (stackId, policy) => {
      policies.push({ stackId, policy });
      return {};
    },
    publishBranchServerSide: async (input): Promise<ServerPublishResult> => {
      published.push(input);
      const n = published.length;
      return {
        state: "registered",
        owner: input.owner,
        repo: input.repo,
        branch: input.branch,
        base: { branch: input.baseBranch, sha: "b".repeat(40) },
        baseBranch: input.baseBranch,
        head: { sha: String(n).repeat(40), tree: "e".repeat(40) },
        commits: [],
        branchCreated: true,
        branchUpdated: false,
        pr: { number: 50 + n, url: `https://github.com/acme/widgets/pull/${50 + n}`, created: true },
        stack: { id: "22222222-2222-4222-8222-222222222222", autoPatchOverride: null, autoLand: true },
      };
    },
  });
  return { h, published, policies };
}

const TWO_LAYER_META: StackMeta = {
  version: 2,
  trunk: "main",
  stacks: [
    {
      layers: [
        { branch: "feat/layer-1", parentBranch: "main" },
        { branch: "feat/layer-2", parentBranch: "feat/layer-1" },
      ],
    },
  ],
  active: 0,
};

test("parseStackSubmitArgs reads --server-side", () => {
  assert.equal(parseStackSubmitArgs(["--server-side"]).serverSide, true);
  assert.equal(parseStackSubmitArgs([]).serverSide, false);
});

test("cmdStackSubmit --server-side publishes each layer through Mergestorm and never runs gh, git push or adopt", async () => {
  const { h, published, policies } = serverSideHarness(TWO_LAYER_META);
  const captured = await captureStackOutput(() => cmdStackSubmit(["--server-side", "--json"], h.deps));
  assert.equal(captured.error, null);
  assert.deepEqual(h.pushCalls, []);
  assert.equal(h.createPrCalls, 0);
  assert.equal(h.adoptCalls, 0);
  assert.deepEqual(published.map((input) => [input.branch, input.baseBranch]), [
    ["feat/layer-1", "main"],
    ["feat/layer-2", "feat/layer-1"],
  ]);
  assert.equal(published[0]!.localBaseRef, undefined);
  assert.equal(published[0]!.remoteBaseSha, undefined);
  assert.equal(published[1]!.localBaseRef, "feat/layer-1");
  assert.equal(published[1]!.remoteBaseSha, "1".repeat(40));
  assert.equal(published[0]!.title, "feat: layer one");
  assert.equal(published[0]!.autoLand, undefined);
  assert.deepEqual(policies, []);
  const output = JSON.parse(captured.stdout.join("\n")) as {
    serverSide: boolean;
    autoPatchOverride: boolean | null;
    stackId: string;
    layers: Array<{ prNumber: number; head: string }>;
    watch: { done: boolean };
  };
  assert.equal(output.serverSide, true);
  assert.equal(output.autoPatchOverride, null);
  assert.equal(output.stackId, "22222222-2222-4222-8222-222222222222");
  assert.deepEqual(output.layers.map((layer) => layer.prNumber), [51, 52]);
  assert.equal(output.watch.done, false);
  assert.equal(h.saved.length, 1);
});

test("cmdStackSubmit --server-side refuses a layer that needs a park freeze before publishing anything", async () => {
  const deep = serverSideHarness({
    ...TWO_LAYER_META,
    stacks: [{ layers: [...TWO_LAYER_META.stacks[0]!.layers, { branch: "feat/layer-3", parentBranch: "feat/layer-2" }] }],
  });
  await assert.rejects(
    () => cmdStackSubmit(["--server-side"], deep.h.deps),
    (err) => err instanceof CommandError && err.code === "unsupported_publication" && /feat\/layer-3/.test(err.message),
  );
  assert.deepEqual(deep.published, []);
  assert.equal(deep.h.saved.length, 0);
});

test("cmdStackSubmit --server-side passes Auto land through and applies the other pins after the stack exists", async () => {
  const { h, published, policies } = serverSideHarness();
  await captureStackOutput(() => cmdStackSubmit(["--server-side", "--auto-land", "off", "--auto-review", "off", "--auto-patch", "off"], h.deps));
  assert.equal(published[0]!.autoLand, false);
  assert.deepEqual(policies, [{ stackId: "22222222-2222-4222-8222-222222222222", policy: { autoReviewOverride: false, autoPatchOverride: false } }]);
});

test("parseStackPublishArgs reads its flags and rejects a short head SHA", () => {
  assert.deepEqual(parseStackPublishArgs(["--branch", "a", "--base", "main", "--title", "T", "--auto-land", "off", "--json"]), {
    branch: "a",
    base: "main",
    title: "T",
    autoLand: false,
    extend: false,
    status: false,
    asJson: true,
  });
  assert.equal(parseStackPublishArgs(["--base", "feat/a", "--extend"]).extend, true);
  assert.equal(parseStackPublishArgs(["--status"]).status, true);
  assert.equal(parseStackPublishArgs(["--replace-head", "a".repeat(40)]).replaceHead, "a".repeat(40));
  assert.throws(() => parseStackPublishArgs(["--replace-head", "abc123"]), /40-character/);
  assert.throws(() => parseStackPublishArgs(["--branch"]), /usage: mergestorm stack publish/);
  assert.throws(() => parseStackPublishArgs(["--wat"]), /usage: mergestorm stack publish/);
});

test("stack submit --server-side and stack publish reach GitHub only through Mergestorm: no gh and no git push, fetch or remote write is spawned", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "mg-no-gh-"));
  const previousPath = process.env.PATH;
  try {
    const work = path.join(root, "work");
    const bin = path.join(root, "bin");
    mkdirSync(work);
    mkdirSync(bin);
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const git = (args: string[]) => {
      const result = spawnSync(realGit, args, { cwd: work, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(["init", "-q", "--initial-branch=main", "."]);
    git(["config", "user.name", "Dot Agent"]);
    git(["config", "user.email", "dot@example.com"]);
    git(["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
    writeFileSync(path.join(work, "README.md"), "# widgets\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "Initial commit"]);
    git(["checkout", "-q", "-b", "feat/layer-1"]);
    writeFileSync(path.join(work, "logo.bin"), Buffer.from([0, 255, 1, 254]));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "feat: layer one"]);
    const tree = git(["rev-parse", "feat/layer-1^{tree}"]);

    const ghMarker = path.join(root, "gh-was-called");
    const gitLog = path.join(root, "git-calls.log");
    writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${ghMarker}"\nexit 1\n`);
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$@" >> "${gitLog}"\nexec "${realGit}" "$@"\n`);
    chmodSync(path.join(bin, "gh"), 0o755);
    chmodSync(path.join(bin, "git"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;

    const requests: StackPublicationRequest[] = [];
    let remoteHead: { sha: string; tree: string } | null = null;
    const publish = (input: ServerPublishInput) =>
      publishBranchServerSide(input, {
        getStackPublication: async () => ({
          state: remoteHead ? "registered" : "absent",
          owner: "acme",
          repo: "widgets",
          branch: input.branch,
          head: remoteHead,
          pr: remoteHead ? { number: 77, url: "https://github.com/acme/widgets/pull/77", base: "main" } : null,
          stack: null,
        }),
        submitStackPublication: async (_cfg, request): Promise<StackPublication> => {
          requests.push(request);
          remoteHead = { sha: "a".repeat(40), tree: request.commits.at(-1)?.tree ?? remoteHead!.tree };
          return {
            state: "registered",
            owner: request.owner,
            repo: request.repo,
            branch: request.branch,
            base: request.base,
            head: remoteHead,
            commits: [],
            branchCreated: request.expectedHead === null,
            branchUpdated: request.expectedHead !== null,
            pr: { number: 77, url: "https://github.com/acme/widgets/pull/77", created: request.expectedHead === null },
            stack: { id: "33333333-3333-4333-8333-333333333333", autoPatchOverride: null, autoLand: true },
          };
        },
      });
    const loadConfig = async () => ({ apiKey: "msk_live_test", apiBase: "https://api.example.test" });

    const submitted = await captureStackOutput(() =>
      cmdStackSubmit(["--server-side", "--json"], {
        cwd: work,
        loadStackMeta: async () => structuredClone(SAMPLE_META),
        saveStackMeta: async () => {},
        loadConfig,
        listStacks: async () => [],
        findStackPull: async () => null,
        claimStackPulls: async () => {},
        issueReviewMode: async () => "off" as const,
        publishBranchServerSide: publish,
      }),
    );
    assert.equal(submitted.error, null);
    assert.equal(requests[0]!.commits[0]!.tree, tree);
    assert.equal(requests[0]!.expectedHead, null);

    writeFileSync(path.join(work, "fix.txt"), "fix\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "Fix a review finding"]);
    const followUp = await captureStackOutput(() => cmdStackPublish(["--json"], { cwd: work, loadConfig, publishBranchServerSide: publish }));
    assert.equal(followUp.error, null);
    assert.equal(requests[1]!.onto, "head");
    assert.equal(requests[1]!.expectedHead, "a".repeat(40));
    assert.deepEqual(requests[1]!.commits.map((entry) => entry.message), ["Fix a review finding\n"]);

    assert.equal(existsSync(ghMarker), false, "gh was spawned");
    const spawned = readFileSync(gitLog, "utf8").trim().split("\n").map((line) => line.split(" ")[0]);
    assert.ok(spawned.length > 0);
    for (const verb of spawned) {
      assert.ok(!["push", "fetch", "pull", "ls-remote", "clone", "send-pack"].includes(verb!), `git ${verb} was spawned`);
    }
  } finally {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stack watch restarts with the bounce cursor from --bounce-id and --after-finished-at", async () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  const seen: RunStackWatchOptions[] = [];
  const runStackWatch = async (_cfg: unknown, _id: string, opts: RunStackWatchOptions = {}) => {
    seen.push(opts);
    return { outcome: "landed", exitCode: 0, envelope: null } as StackWatchLoopResult;
  };
  await cmdStackWatch([stackId, "--bounce-id", "22222222-2222-4222-8222-222222222222",
    "--after-finished-at=2026-10-18T10:00:00.000Z"], { loadConfig: async () => ({}), runStackWatch });
  await cmdStackWatch([stackId, "--head", "ABCDEF1", "--bounce-id", "22222222-2222-4222-8222-222222222222"],
    { loadConfig: async () => ({}), runStackWatch });
  assert.deepEqual(seen.map((opts) => opts.cursor), [
    { stackId, enrolledHeadSha: null, bounceId: "22222222-2222-4222-8222-222222222222", afterFinishedAt: "2026-10-18T10:00:00.000Z" },
    { stackId, enrolledHeadSha: "abcdef1", bounceId: "22222222-2222-4222-8222-222222222222" },
  ]);
  for (const args of [["--bounce-id", "has space"], ["--after-finished-at", "yesterday"]]) {
    await assert.rejects(() => cmdStack(["watch", stackId, ...args]), /usage: mergestorm stack watch/);
  }
});

test("#8144 #8171: a printed restart command carrying both --ci-failure-seen and --ci-pending-seen parses into one cursor", async () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  const token = encodeCiFailureSeen({ headSha: "a".repeat(40), seenAt: "2026-12-01T15:41:30.000Z", check: "lint", failures: 1 });
  const cursor = { enrolledHeadSha: null, bounceId: "22222222-2222-4222-8222-222222222222",
    afterFinishedAt: "2026-12-01T15:00:00.000Z", ciFailureSeen: token, ciPendingSeenAt: "2026-12-01T15:39:02.000Z" };
  const restart = stackWatchBackgroundCommand(stackId, cursor);
  assert.ok(restart.includes(" --ci-failure-seen ") && restart.includes(" --ci-pending-seen "));
  const seen: RunStackWatchOptions[] = [];
  const runStackWatch = async (_cfg: unknown, _id: string, opts: RunStackWatchOptions = {}) => {
    seen.push(opts);
    return { outcome: "landed", exitCode: 0, envelope: null } as StackWatchLoopResult;
  };
  await cmdStackWatch(restart.split(" ").slice(3), { loadConfig: async () => ({}), runStackWatch });
  assert.deepEqual(seen[0]?.cursor, { stackId, ...cursor });
  await assert.rejects(() => cmdStack(["watch", stackId, "--ci-failure-seen", "not-a-token", "--ci-pending-seen", "2026-12-01T15:39:02.000Z"]),
    /--ci-failure-seen must be the token/);
  await assert.rejects(() => cmdStack(["watch", stackId, "--ci-failure-seen", token, "--ci-pending-seen", "yesterday"]),
    /--ci-pending-seen must be an ISO timestamp/);
});

test("#8884: a printed restart command carrying --queue-stalled-seen parses into the cursor", async () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  const cursor = { enrolledHeadSha: null, queueStalledSeenAt: "2026-12-10T14:18:23.000Z" };
  const restart = stackWatchBackgroundCommand(stackId, cursor);
  assert.equal(restart, `mg stack watch ${stackId} --queue-stalled-seen 2026-12-10T14:18:23.000Z`);
  const seen: RunStackWatchOptions[] = [];
  const runStackWatch = async (_cfg: unknown, _id: string, opts: RunStackWatchOptions = {}) => {
    seen.push(opts);
    return { outcome: "landed", exitCode: 0, envelope: null } as StackWatchLoopResult;
  };
  await cmdStackWatch(restart.split(" ").slice(3), { loadConfig: async () => ({}), runStackWatch });
  assert.deepEqual(seen[0]?.cursor, { stackId, ...cursor });
  await assert.rejects(() => cmdStack(["watch", stackId, "--queue-stalled-seen", "yesterday"]),
    /--queue-stalled-seen must be an ISO timestamp/);
});

test("stack watch prints MS-WATCH ATTENTION failed when it cannot start, so a loop waiting for a marker wakes", async () => {
  const stackId = "86dfb7ca-9e21-4b07-890f-c91c74570924";
  const joined = "--head a248217b24ffb007eb77cc305327736c3de782a9 --bounce-id feddf111-0de4-4451-b965-67ebe3fd504b " +
    "--after-finished-at 2026-10-23T14:32:51.95+00:00";
  let ran = 0;
  const runStackWatch = async () => {
    ran += 1;
    return { outcome: "landed", exitCode: 0, envelope: null } as StackWatchLoopResult;
  };
  const cases: Array<{ args: string[]; loadConfig: () => Promise<object>; error: RegExp }> = [
    { args: [stackId, joined], loadConfig: async () => ({}), error: /usage: mergestorm stack watch/ },
    { args: ["not-a-stack"], loadConfig: async () => ({}), error: /usage: mergestorm stack watch/ },
    { args: [stackId], loadConfig: async () => { throw new Error("config unreadable"); }, error: /config unreadable/ },
  ];
  for (const { args, loadConfig, error } of cases) {
    const markers: string[] = [];
    await assert.rejects(() => cmdStackWatch(args, { loadConfig, runStackWatch, writeMarker: (line) => markers.push(line) }), error);
    assert.equal(markers.length, 1, args.join(" "));
    assert.match(markers[0]!, /^MS-WATCH ATTENTION failed stack=\S+ error=/);
  }
  assert.equal(ran, 0);
  const crashed: string[] = [];
  await assert.rejects(() => cmdStackWatch([stackId], {
    loadConfig: async () => ({}),
    runStackWatch: async () => { throw new TypeError("boom"); },
    writeMarker: (line) => crashed.push(line),
  }), /boom/);
  assert.deepEqual(crashed, [`MS-WATCH ATTENTION failed stack=${stackId} error="boom"`]);
});

async function runDrainingWatch(args: string[]) {
  const script = `
    const { cmdStackWatch } = await import(${JSON.stringify(new URL("./stack.ts", import.meta.url).pathname)});
    const { runStackWatch } = await import(${JSON.stringify(new URL("../stack-watch-loop.ts", import.meta.url).pathname)});
    cmdStackWatch(${JSON.stringify(args)}, {
      loadConfig: async () => ({}),
      runStackWatch: (cfg, id, opts) => runStackWatch(cfg, id, { ...opts, poll: () => new Promise(() => {}) }),
    }).catch((err) => { process.exitCode = err.exitCode ?? 1; });
  `;
  const child = spawn(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const status = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
  return { status, stdout, stderr };
}

test("stack watch whose poll never settles and holds no handle exits 3 with MS-WATCH ATTENTION failed instead of a silent exit 0 (#8698)", async () => {
  const stackId = "86dfb7ca-9e21-4b07-890f-c91c74570924";
  const failedLine = `MS-WATCH ATTENTION failed stack=${stackId} error="watch loop drained before a result"`;
  const text = await runDrainingWatch([stackId]);
  assert.equal(text.status, 3, text.stderr);
  assert.equal(text.stdout, `${failedLine}\n`);
  assert.match(text.stderr, new RegExp(`Stopped watching stack ${stackId}: the watch loop drained before a result; it is not landed\\.`));
  const json = await runDrainingWatch([stackId, "--json"]);
  assert.equal(json.status, 3, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { stackId, outcome: "failed" });
  assert.match(json.stderr, new RegExp(`^${failedLine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
});

test("stack watch removes its drain guard on every return path", async () => {
  const stackId = "86dfb7ca-9e21-4b07-890f-c91c74570924";
  const before = process.listenerCount("beforeExit");
  await cmdStackWatch([stackId], {
    loadConfig: async () => ({}),
    runStackWatch: async () => ({ outcome: "landed", exitCode: 0, envelope: null }) as StackWatchLoopResult,
  });
  assert.equal(process.listenerCount("beforeExit"), before);
  await assert.rejects(() => cmdStackWatch([stackId], {
    loadConfig: async () => ({}),
    runStackWatch: async () => ({ outcome: "attention", exitCode: 3, envelope: null, closingPrinted: true }) as StackWatchLoopResult,
  }));
  assert.equal(process.listenerCount("beforeExit"), before);
  await assert.rejects(() => cmdStackWatch([stackId], {
    loadConfig: async () => ({}),
    runStackWatch: async () => { throw new TypeError("boom"); },
    writeMarker: () => {},
    writeNote: () => {},
  }), /boom/);
  assert.equal(process.listenerCount("beforeExit"), before);
});

describe("stack-wait", { concurrency: false }, () => {
  const stackId = "11111111-1111-4111-8111-111111111111";
  const envelope: StackWatchEnvelope = {
    issues: [], currentCandidate: null, assessment: "available", busy: [], actAfter: null, waitingOn: [], agents: null,
    schema: "mergestorm.stack_watch/v1", status: "attention", stackId,
    blocker: "Conflict", bounceKind: null, prNumber: 12, headSha: "head",
    cursor: { stackId, enrolledHeadSha: "enrolled" },
    repair: {
      kind: "restack_conflict", prNumber: 12, headSha: "head", branch: "feat/c", liveParent: "mg-stack-79",
      files: ["src/a.ts"], steps: "Merge mg-stack-79 into feat/c",
    },
    landGatePending: null,
    watch: stackWatchObligation({ stackId, terminal: null, cursor: { enrolledHeadSha: "enrolled" }, status: "attention" }),
  };

  test("stack wait prints one human summary and defaults to 45 seconds", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const signal = new AbortController().signal;
    await cmdStackWait([stackId], { loadConfig: async () => ({}), pollStackWatch: async (_cfg, id, opts) => {
      assert.equal(id, stackId);
      assert.equal(opts?.timeoutMs, 45_000);
      assert.equal(opts?.signal, signal);
      return envelope;
    }, signal });
    assert.equal(log.mock.calls.length, 1);
    const lines = String(log.mock.calls[0]!.arguments[0]).split("\n");
    assert.equal(lines[0], `Stack ${stackId} · attention · blocked: #12 Conflict`);
    assert.equal(lines[1], "Repair #12 restack_conflict (files: src/a.ts): Merge mg-stack-79 into feat/c");
    assert.equal(lines[2], `Only with a confirmed host notification that resumes this task: run mg stack watch ${stackId} as a background command (notify on MS-WATCH (ATTENTION|LANDED)), then end your turn`);
    assert.equal(lines[3], `Or poll: mg stack wait ${stackId} --json (MCP: stack_wait {"stack_id":"${stackId}","enrolled_head_sha":"enrolled","timeout_s":45})`);
    assert.equal(lines.at(-1), STACK_WATCH_NOT_DONE_SENTENCE);
  });

  test("stack wait text for a landed stack ends with the done message, not the obligation", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const landed = { ...envelope, status: "waiting" as const, blocker: null, repair: null,
      watch: stackWatchObligation({ stackId, terminal: "landed" }) };
    await cmdStackWait([stackId], { loadConfig: async () => ({}), pollStackWatch: async () => landed });
    const lines = String(log.mock.calls[0]!.arguments[0]).split("\n");
    assert.equal(lines.at(-1), landed.watch.message);
    assert.doesNotMatch(lines.join("\n"), /Your task is not done/);
  });

  test("stack wait --json prints the envelope and forwards timeout", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    await cmdStackWait(["--timeout", "12", stackId, "--json"], { loadConfig: async () => ({}), pollStackWatch: async (_cfg, _id, opts) => {
      assert.equal(opts?.timeoutMs, 12_000);
      return envelope;
    } });
    assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), envelope);
  });

  test("stack wait accepts an equals-form timeout", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    await cmdStackWait([stackId, "--timeout=12"], {
      loadConfig: async () => ({}),
      pollStackWatch: async (_cfg, _id, opts) => {
        assert.equal(opts?.timeoutMs, 12_000);
        return envelope;
      },
    });
    assert.match(log.mock.calls[0].arguments[0], /attention/);
  });

  test("stack wait timeout prints waiting envelope and throws review_timeout exit 5", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const last = { ...envelope, status: "waiting" as const, blocker: null };
    await assert.rejects(() => cmdStackWait([stackId, "--json"], {
      loadConfig: async () => ({}),
      pollStackWatch: async () => { throw new StackWatchTimeoutError(last); },
    }), (err: unknown) => err instanceof CommandError && err.exitCode === REVIEW_EXIT.timeout && err.code === "review_timeout");
    assert.equal(REVIEW_EXIT.timeout, 5);
    assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), last);
  });

  test("stack wait maps exhausted 429 retries to exit 7 with a rate-limited envelope", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const last = { ...envelope, status: "rate_limited" as const, blocker: null };
    await assert.rejects(() => cmdStackWait([stackId, "--json"], {
      loadConfig: async () => ({}),
      pollStackWatch: async () => { throw new StackWatchError("Stack poll failed (HTTP 429)", last, undefined, 12); },
    }), (err: unknown) => err instanceof CommandError &&
      err.exitCode === REVIEW_EXIT.rate_limited && err.code === "rate_limited" &&
      err.retryAfterSeconds === 12);
    const printed = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(printed.status, "rate_limited");
    assert.equal(printed.retry_after_seconds, 12);
  });

  test("stack wait prints a failed envelope before rethrowing the poll error", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const issues = [{ prNumber: 12, headSha: null, blocker: "Conflict", bounceKind: null }];
    const last = { ...envelope, status: "failed" as const, assessment: "unavailable" as const, issues };
    const error = new StackWatchError("Stack poll failed", last);
    await assert.rejects(() => cmdStackWait([stackId, "--json"], {
      loadConfig: async () => ({}),
      pollStackWatch: async () => { throw error; },
    }), (err: unknown) => err === error);
    assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), last);
  });

  test("cmdStack routes wait and validates arguments", async () => {
    for (const args of [[], [stackId, "extra"], [stackId, "--other"], [stackId, "--timeout"],
      ...["-1", "301", "NaN", "Infinity", ""].map(value => [stackId, "--timeout", value])]) {
      await assert.rejects(() => cmdStack(["wait", ...args]), /usage: mergestorm stack wait/);
    }
  });

  test("CLI zero timeout reads one snapshot and exits successfully", async (t) => {
    const routes: string[] = [];
    const server = createServer((request, response) => {
      routes.push(request.url!);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/queue") ? { entries: [] } : { stacks: [{ id: stackId, layers: [] }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const child = spawn(process.execPath, ["--import", "tsx/esm",
      new URL("../cli.ts", import.meta.url).pathname,
      "stack", "wait", stackId, "--json", "--timeout", "0"], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${address.port}` },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
    assert.equal(status, 0, stderr);
    const data = JSON.parse(stdout);
    assert.equal(data.schema, "mergestorm.stack_watch/v1");
    assert.equal(data.status, "waiting");
    assert.equal(data.assessment, "available");
    assert.deepEqual(data.issues, []);
    assert.equal(data.stackId, stackId);
    assert.deepEqual(routes, [`/api/v1/stacks/enrich?stackId=${stackId}`, `/api/v1/stacks/queue?stackId=${stackId}`]);
  });

  async function runCli(port: number, args: string[]) {
    const child = spawn(process.execPath, ["--import", "tsx/esm",
      new URL("../cli.ts", import.meta.url).pathname, ...args], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${port}` },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
    return { status, stdout, stderr };
  }

  async function serve(t: { after: (fn: () => void) => void }, body: (url: string) => unknown) {
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(body(request.url!)));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return address.port;
  }

  const openLayer = {
    branch: "feat/a", parentBranch: "main", prNumber: 7, position: 1, state: "clean", headSha: "a".repeat(40),
    ciStatus: "success", reviewStatus: "none", checks: null, vortexStatus: null, cycloneStatus: null,
    conflictDetail: null, lastRestackedSha: null, mergeable: true, mergeableState: "clean", mergeableHeadSha: "a".repeat(40),
  };

  test("CLI --json writes exactly one JSON document to stdout when the wait times out; the reason goes to stderr", async (t) => {
    const port = await serve(t, url => url.includes("/queue")
      ? { entries: [] }
      : { stacks: [{ id: stackId, trunkBranch: "main", archivedAt: null, layers: [openLayer] }] });
    const { status, stdout, stderr } = await runCli(port, ["stack", "wait", stackId, "--json", "--timeout", "1"]);
    assert.equal(status, REVIEW_EXIT.timeout);
    const data = JSON.parse(stdout);
    assert.equal(data.status, "waiting");
    assert.equal(data.watch.done, false);
    assert.equal(data.watch.reason, "open");
    assert.deepEqual(data.watch.next.args, { stack_id: stackId, enrolled_head_sha: "a".repeat(40), timeout_s: 45 });
    assert.match(data.watch.message, /^This stack is not landed\. Your task is not done\. Call stack_wait again with this cursor\./);
    assert.match(stderr, /Timed out waiting for stack/);
    assert.doesNotMatch(stdout, /Timed out/);
  });

  test("CLI --json reports a vanished stack as one JSON document with watch done: not_found", async (t) => {
    const port = await serve(t, url => url.includes("/queue") ? { entries: [] } : { stacks: [] });
    const { status, stdout, stderr } = await runCli(port, ["stack", "wait", stackId, "--json", "--timeout", "0"]);
    assert.equal(status, 1);
    const data = JSON.parse(stdout);
    assert.equal(data.status, "failed");
    assert.deepEqual({ done: data.watch.done, reason: data.watch.reason, next: data.watch.next },
      { done: true, reason: "not_found", next: null });
    assert.match(stderr, /Stack not found or not owned by the current user/);
  });

  test("CLI text wait on an open stack prints the not-done sentence last", async (t) => {
    const port = await serve(t, url => url.includes("/queue")
      ? { entries: [] }
      : { stacks: [{ id: stackId, trunkBranch: "main", archivedAt: null, layers: [openLayer] }] });
    const { status, stdout } = await runCli(port, ["stack", "wait", stackId, "--timeout", "0"]);
    assert.equal(status, 0);
    assert.equal(stdout.trimEnd().split("\n").at(-1), STACK_WATCH_NOT_DONE_SENTENCE);
  });
});

describe("stack-watch", { concurrency: false }, () => {
  const stackId = "11111111-1111-4111-8111-111111111111";

  function fakeRun(result: Partial<StackWatchLoopResult>, seen: RunStackWatchOptions[] = []) {
    return async (_cfg: unknown, id: string, opts: RunStackWatchOptions = {}) => {
      assert.equal(id, stackId);
      seen.push(opts);
      return { outcome: "landed", exitCode: 0, envelope: null, ...result } as StackWatchLoopResult;
    };
  }

  test("stack watch passes until, every ignore, max, head, and json to the watcher", async () => {
    const seen: RunStackWatchOptions[] = [];
    await cmdStackWatch([stackId, "--until", "landed", "--ignore", "Seam", "--ignore=Draft", "--max", "90",
      "--head", "ABCDEF1", "--json"], { loadConfig: async () => ({}), runStackWatch: fakeRun({}, seen) });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.until, "landed");
    assert.deepEqual(seen[0]!.ignore, ["Seam", "Draft"]);
    assert.equal(seen[0]!.maxMs, 90 * 60_000);
    assert.equal(seen[0]!.json, true);
    assert.deepEqual(seen[0]!.cursor, { stackId, enrolledHeadSha: "abcdef1" });
  });

  test("stack watch defaults to until attention with no cursor and no limit", async () => {
    const seen: RunStackWatchOptions[] = [];
    await cmdStackWatch([stackId], { loadConfig: async () => ({}), runStackWatch: fakeRun({}, seen) });
    assert.equal(seen[0]!.until, "attention");
    assert.deepEqual(seen[0]!.ignore, []);
    assert.equal(seen[0]!.maxMs, undefined);
    assert.equal(seen[0]!.cursor, undefined);
    assert.equal(seen[0]!.json, false);
  });

  test("stack watch maps attention and repeated failure to exit 3", async () => {
    for (const outcome of ["attention", "failed"] as const) {
      await assert.rejects(() => cmdStackWatch([stackId], {
        loadConfig: async () => ({}), runStackWatch: fakeRun({ outcome, exitCode: 3 }),
      }), (err: unknown) => err instanceof CommandError && err.exitCode === 3 && err.code === "stack_attention");
    }
  });

  test("stack watch leaves a closing sentence the watcher already wrote unprinted, and prints one it did not", async () => {
    for (const closingPrinted of [true, undefined]) {
      await assert.rejects(() => cmdStackWatch([stackId], {
        loadConfig: async () => ({}), runStackWatch: fakeRun({ outcome: "attention", exitCode: 3, closingPrinted }),
      }), (err: unknown) => err instanceof CommandError && err.alreadyPrinted === closingPrinted &&
        /needs attention; it is not landed/.test(err.message));
    }
    await assert.rejects(() => cmdStackWatch([stackId], {
      loadConfig: async () => ({}), runStackWatch: fakeRun({ outcome: "aborted", exitCode: 130 }),
    }), (err: unknown) => err instanceof CommandError && err.alreadyPrinted === undefined && /Stopped watching stack/.test(err.message));
  });

  test("stack watch that cannot start writes its error before the MS-WATCH line", async () => {
    const output: string[] = [];
    await assert.rejects(() => cmdStackWatch([stackId], {
      loadConfig: async () => { throw new Error("config unreadable"); },
      writeMarker: (line) => output.push(line),
      writeNote: (line) => output.push(line),
    }), (err: unknown) => err instanceof CommandError && err.alreadyPrinted === true && err.exitCode === 1);
    assert.deepEqual(output, ["config unreadable", `MS-WATCH ATTENTION failed stack=${stackId} error="config unreadable"`]);
    const usage: string[] = [];
    await assert.rejects(() => cmdStackWatch([stackId, "--until", "sometime"], {
      loadConfig: async () => ({}),
      writeMarker: (line) => usage.push(line),
      writeNote: (line) => usage.push(line),
    }), (err: unknown) => err instanceof CommandError && err.alreadyPrinted === true && err.exitCode === REVIEW_EXIT.usage && err.code === "usage");
    assert.match(usage.at(-1)!, /^MS-WATCH ATTENTION failed /);
    assert.equal(usage.length, 2);
  });

  test("stack watch maps --max expiry to exit 5", async () => {
    await assert.rejects(() => cmdStackWatch([stackId, "--max", "1"], {
      loadConfig: async () => ({}), runStackWatch: fakeRun({ outcome: "timeout", exitCode: 5 }),
    }), (err: unknown) => err instanceof CommandError && err.exitCode === REVIEW_EXIT.timeout && err.code === "review_timeout");
  });

  test("cmdStack routes watch and validates arguments", async () => {
    for (const args of [[], [stackId, "extra"], [stackId, "--other"], [stackId, "--until"], [stackId, "--until", "forever"],
      [stackId, "--ignore"], [stackId, "--ignore", " "], [stackId, "--max", "0"], [stackId, "--max", "NaN"],
      [stackId, "--head", "not-a-sha"], ["not-a-stack-id"]]) {
      await assert.rejects(() => cmdStack(["watch", ...args]), /usage: mergestorm stack watch/);
    }
  });

  test("CLI stack land says the layers above were not updated when the cascade failed after the merge", async (t) => {
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ mergedPrNumber: 41, mergedBranch: "feat/l1", cascadeFailed: "cascade read failed" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const child = spawn(process.execPath, ["--import", "tsx/esm", new URL("../cli.ts", import.meta.url).pathname,
      "stack", "land", stackId], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${address.port}` },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
    assert.equal(status, 0, stderr);
    assert.match(stdout, /Landed #41 \(feat\/l1\)/);
    assert.match(stdout, /The layers above it were not updated: cascade read failed/);
  });

  test("CLI stack watch prints one MS-WATCH ATTENTION line and exits 3 on a conflicted layer", async (t) => {
    const head = "a".repeat(40);
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/queue") ? { entries: [] } : { stacks: [{
        id: stackId, trunkBranch: "main", archivedAt: null, layers: [{
          branch: "feat/a", parentBranch: "main", prNumber: 7, position: 1, state: "conflict", headSha: head,
          ciStatus: "success", reviewStatus: "none", checks: null, vortexStatus: null, cycloneStatus: null,
          conflictDetail: null, lastRestackedSha: null, mergeable: false, mergeableState: "dirty", mergeableHeadSha: head,
        }],
      }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const child = spawn(process.execPath, ["--import", "tsx/esm", new URL("../cli.ts", import.meta.url).pathname,
      "stack", "watch", stackId], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${address.port}` },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
    assert.equal(status, 3, stderr);
    assert.equal(stdout, `MS-WATCH ATTENTION pr=7 head=${head} blocker="Conflict" repair=restack_conflict\n`);
    assert.match(stderr, /needs attention; it is not landed/);
    const merged = spawn("sh", ["-c", 'exec "$0" "$@" 2>&1', process.execPath, "--import", "tsx/esm",
      new URL("../cli.ts", import.meta.url).pathname, "stack", "watch", stackId], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${address.port}` },
    });
    let both = "";
    merged.stdout.on("data", (chunk) => { both += chunk; });
    const mergedStatus = await new Promise<number | null>((resolve, reject) => { merged.on("close", resolve); merged.on("error", reject); });
    assert.equal(mergedStatus, 3, both);
    assert.deepEqual(both.trimEnd().split("\n"), [
      `Stack ${stackId} needs attention; it is not landed.`,
      `MS-WATCH ATTENTION pr=7 head=${head} blocker="Conflict" repair=restack_conflict`,
    ]);
  });

  test("CLI stack watch --json writes exactly one JSON document to stdout and the marker to stderr", async (t) => {
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/queue") ? { entries: [] } : { stacks: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const child = spawn(process.execPath, ["--import", "tsx/esm", new URL("../cli.ts", import.meta.url).pathname,
      "stack", "watch", stackId, "--json"], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${address.port}` },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const status = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
    assert.equal(status, 3, stderr);
    const document = JSON.parse(stdout);
    assert.equal(document.stackId, stackId);
    assert.equal(document.watch.done, true);
    assert.equal(document.watch.reason, "not_found");
    assert.doesNotMatch(stdout, /MS-WATCH/);
    assert.doesNotMatch(stderr, /MS-WATCH LANDED/);
    assert.match(stderr, /landing is unconfirmed/);
    assert.match(stderr, new RegExp(`^MS-WATCH ATTENTION stack=${stackId} reason=not_found$`, "m"));
  });

  test("CLI stack resume-seam, ensure-land-pr, and sync call control endpoints and distinguish deleted stacks from landing", async (t) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.setHeader("Content-Type", "application/json");
      if (request.url?.endsWith("/resume-seam")) {
        response.end(JSON.stringify({ seamPrNumber: 15, headSha: "a".repeat(40), duplicate: false }));
        return;
      }
      if (request.url?.endsWith("/ensure-land-pr")) {
        response.end(JSON.stringify({ landPrNumber: 16, created: true, unitId: "u-1", uNumber: 4 }));
        return;
      }
      if (request.url?.endsWith("/sync")) {
        response.end(JSON.stringify({ stack: null, chain: [], deleted: true }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const runCli = (args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx/esm", new URL("../cli.ts", import.meta.url).pathname, ...args], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, MERGESTORM_API_KEY: "test", MERGESTORM_API_URL: `http://127.0.0.1:${address.port}` },
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.on("error", reject);
    });

    const resumed = await runCli(["stack", "resume-seam", stackId, "--json"]);
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumeDoc = JSON.parse(resumed.stdout);
    assert.equal(resumeDoc.seamPrNumber, 15);
    assert.equal(resumeDoc.watch.done, false);

    const ensured = await runCli(["stack", "ensure-land-pr", stackId, "--json"]);
    assert.equal(ensured.status, 0, ensured.stderr);
    const ensureDoc = JSON.parse(ensured.stdout);
    assert.equal(ensureDoc.landPrNumber, 16);
    assert.equal(ensureDoc.watch.done, false);

    const synced = await runCli(["stack", "sync", stackId, "--json"]);
    assert.equal(synced.status, 0, synced.stderr);
    const syncDoc = JSON.parse(synced.stdout);
    assert.equal(syncDoc.deleted, true);
    assert.equal(syncDoc.watch.done, true);
    assert.equal(syncDoc.watch.reason, "not_found");
    assert.match(syncDoc.watch.message, /landing is unconfirmed/i);

    assert.deepEqual(requests, [
      `POST /api/v1/stacks/${stackId}/resume-seam`,
      `POST /api/v1/stacks/${stackId}/ensure-land-pr`,
      `POST /api/v1/stacks/${stackId}/sync`,
    ]);
  });
});

test("stack list says which team it lists, in the text and the JSON", async (t) => {
  await signedIn(t);
  teamServer(t, { answer: () => ({ body: { stacks: [] } }) });
  await withTeam("Acme", async () => {
    assert.match(await printed(() => cmdStack(["list"])), /Team {2}Acme \(member\)/);
    assert.deepEqual(JSON.parse(await printed(() => cmdStack(["list", "--json"]))), { stacks: [], workspace: { type: "team", ...ACME } });
  });
});

test("the issue review mode of an older server is read in the account that has the repository", async (t) => {
  await signedIn(t);
  const calls = teamServer(t, {
    ownerOf: ({ route }) => (route.includes("owner=acme") ? GLOBEX.id : null),
    answer: ({ route }) => {
      if (route.includes("review-mode")) return { status: 404, body: {} };
      return { body: route.endsWith("/repos") ? { repos: [] } : { issue_review_enabled: true, issue_auto_review_enabled: true } };
    },
  });
  assert.equal(await issueReviewModeFor(await loadConfig(), "acme", "app"), "auto");
  assert.equal(calls.at(-1)?.team, GLOBEX.id);
});
