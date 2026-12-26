import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isSupportedNode } from "./node-version.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliTs = path.join(here, "cli.ts");

/** Node binary that satisfies engines.node >= 22 (skip suite if none available). */
function resolveNode22(): string | null {
  const candidates = [
    process.execPath,
    process.env.NPM_NODE_EXEC_PATH,
    // Prefer a local nvm install when PATH points at an older Node.
    path.join(process.env.HOME ?? "", ".nvm/versions/node/v22.22.3/bin/node"),
  ].filter((p): p is string => Boolean(p));
  for (const bin of candidates) {
    if (!fs.existsSync(bin)) continue;
    const v = spawnSync(bin, ["-p", "process.versions.node"], { encoding: "utf8" });
    if (v.status === 0 && isSupportedNode((v.stdout ?? "").trim())) return bin;
  }
  return null;
}

const nodeBin = resolveNode22();

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  assert.ok(nodeBin, "Node 22+ required to smoke-test CLI help exits");
  const r = spawnSync(nodeBin, ["--import", "tsx/esm", cliTs, ...args], {
    encoding: "utf8",
    env: { ...process.env, MERGESTORM_API_KEY: "" },
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

describe("CLI help exits", { skip: !nodeBin }, () => {
  it("mergestorm --help exits 0 with usage on stdout", () => {
    const r = runCli(["--help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Usage:/);
    assert.match(r.stdout, /--swarm on\|off/);
    assert.doesNotMatch(r.stdout, /--router|--specialists/);
    assert.match(r.stdout, /mergestorm queue add/);
    assert.match(r.stdout, /mergestorm queue pause <owner\/repo>/);
    assert.match(r.stdout, /mergestorm queue resume <owner\/repo>/);
    assert.match(r.stdout, /stack wait <stack-id>/);
    assert.match(r.stdout, /1 MB \/ 1_000_000/);
    assert.match(r.stdout, /HTTP 413/);
    assert.equal(r.stderr.trim(), "");
  });

  it("mergestorm review --help mentions the 1 MB upload cap", () => {
    const r = runCli(["review", "--help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /usage: mergestorm review/);
    assert.match(r.stdout, /1 MB \/ 1_000_000/);
    assert.match(r.stdout, /HTTP 413/);
    assert.match(r.stdout, /do not create a job/);
    assert.doesNotMatch(r.stdout + r.stderr, /unknown flag/);
  });

  it("mergestorm help exits 0", () => {
    const r = runCli(["help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Usage:/);
  });

  it("mergestorm stack --help exits 0", () => {
    const r = runCli(["stack", "--help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /stack land/);
    assert.match(r.stdout, /stack wait <stack-id> \[--json\] \[--timeout <s>\]/);
    assert.doesNotMatch(r.stdout, /unknown stack subcommand/);
  });

  it("mergestorm stack help exits 0", () => {
    const r = runCli(["stack", "help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /stack land/);
    assert.match(r.stdout, /stack wait <stack-id> \[--json\] \[--timeout <s>\]/);
    assert.doesNotMatch(r.stdout, /unknown stack subcommand/);
  });

  it("mergestorm queue --help exits 0", () => {
    const r = runCli(["queue", "--help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /queue add <stack-id>/);
    assert.match(r.stdout, /queue front <entry-id\|stack-id>/);
    assert.match(r.stdout, /queue rm <entry-id\|stack-id>/);
    assert.match(r.stdout, /queue pause <owner\/repo> \[--reason <text>\] \[--for <90m\|2h\|1d>\]/);
    assert.match(r.stdout, /queue resume <owner\/repo>/);
    assert.doesNotMatch(r.stdout, /unknown queue subcommand/);
  });

  it("mergestorm queue help exits 0", () => {
    const r = runCli(["queue", "help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /live and recent bounced merge-queue entries/);
  });

  it("a wrong mergestorm queue pause exits 2 before it needs an account", () => {
    const r = runCli(["queue", "pause", "acme/widgets", "--for", "soon"]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--for takes a whole number with m, h or d/);
  });

  it("mergestorm skill --help exits 0", () => {
    const r = runCli(["skill", "--help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /--claude/);
    assert.match(r.stdout, /--cursor/);
    assert.doesNotMatch(r.stdout, /unknown skill subcommand/);
  });

  it("mergestorm skill help exits 0", () => {
    const r = runCli(["skill", "help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /--claude/);
  });

  it("starts every git with the working folder left out of the Windows program search", { skip: process.platform === "win32" }, (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "mg-cli-git-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const repo = path.join(base, "repo");
    const bin = path.join(base, "bin");
    const log = path.join(base, "log");
    fs.mkdirSync(bin);
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    spawnSync(realGit, ["init", "-q", repo]);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$NoDefaultCurrentDirectoryInExePath $*" >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, MERGESTORM_HOME: path.join(base, "home"), MERGESTORM_API_KEY: "" };
    delete env.NoDefaultCurrentDirectoryInExePath;
    const tsx = import.meta.resolve("tsx/esm");
    spawnSync(nodeBin!, ["--import", tsx, cliTs, "stack", "create", "one", "--onto", "main"], { cwd: repo, env });
    const starts = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.ok(starts.some((line) => line.endsWith("rev-parse --git-dir")), starts.join("\n"));
    assert.deepEqual(starts.filter((line) => !line.startsWith("1 ")), []);
  });

  it("unknown command still exits non-zero", () => {
    const r = runCli(["definitely-not-a-command"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /unknown command/);
  });
});
