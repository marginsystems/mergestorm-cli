import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { runGit } from "./git-run.js";
import type { BoxSnapshot } from "./box-api.js";

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export type PackSource = { root: string; commit: string; head: string };

export async function snapshotsKnownHere(root: string, snapshots: BoxSnapshot[], signal?: AbortSignal): Promise<string[]> {
  const commits = [...new Set(snapshots.map((snapshot) => snapshot.commit).filter((commit) => COMMIT_ID.test(commit)))];
  if (commits.length === 0) return [];
  const input = commits.map((commit) => `${commit}^{tree}\n`).join("");
  const answers = (await runGit(["cat-file", "--batch-check=%(objecttype)"], { cwd: root, signal, input })).toString("utf8").split("\n");
  return commits.filter((_, i) => answers[i] === "tree");
}

export async function objectsToSend(source: PackSource, have: string[], signal?: AbortSignal): Promise<Buffer> {
  const wanted = [`${source.commit}^{tree}`, `${source.head}^{tree}`, ...have.map((commit) => `^${commit}^{tree}`)];
  const objects = await runGit(["rev-list", "--objects", "--stdin"], { cwd: source.root, signal, input: `${wanted.join("\n")}\n` });
  return Buffer.concat([Buffer.from(`${source.commit}\n${source.head}\n`), objects]);
}

export async function estimatedPackBytes(root: string, objects: Buffer, signal?: AbortSignal): Promise<number> {
  const ids = objects
    .toString("latin1")
    .split("\n")
    .map((line) => line.split(" ", 1)[0])
    .join("\n");
  const sizes = await runGit(["cat-file", "--batch-check=%(objectsize:disk)"], { cwd: root, signal, input: ids });
  return sizes
    .toString("latin1")
    .split("\n")
    .reduce((total, size) => total + (Number(size) || 0), 0);
}

export class PackStream {
  bytes = 0;
  failure: Error | null = null;
  private git: ChildProcess | null = null;
  private closed = false;

  constructor(
    private readonly root: string,
    private readonly objects: Buffer,
  ) {}

  close(): void {
    this.closed = true;
    this.git?.kill();
    this.git?.stdout?.destroy();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    if (this.closed) return;
    const child = spawn("git", ["pack-objects", "--stdout", "--delta-base-offset", "-q"], { cwd: this.root, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.git = child;
    const errors: Buffer[] = [];
    let spawnError: Error | null = null;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.stdin.on("error", () => {});
    const closed = once(child, "close").catch(() => {});
    child.stdin.end(this.objects);
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        this.bytes += chunk.length;
        yield chunk;
      }
      await closed;
      if (spawnError || child.exitCode !== 0) {
        const detail = Buffer.concat(errors).toString("utf8").trim();
        this.failure = spawnError ?? new Error(`git pack-objects failed: ${detail || `exit ${child.exitCode}`}`);
        throw this.failure;
      }
    } finally {
      child.kill();
    }
  }
}
