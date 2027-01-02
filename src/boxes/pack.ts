import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { runGit } from "./git-run.js";
import { MAX_TRANSFER_BYTES, type BoxSnapshot } from "./box-api.js";

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const TOO_LARGE =
  `the source to send is larger than ${MAX_TRANSFER_BYTES / 1024 ** 2} MiB, the most one upload can have. ` +
  "Add large files that the command does not need to .gitignore or .git/info/exclude. " +
  "When Git already tracks one, also remove it with git rm --cached and commit that";

export type PackSource = { root: string; commit: string; head: string; objectDirectory: string; changedBlobs: string[] };

function packGit(source: PackSource) {
  return { cwd: source.root, env: { ...process.env, GIT_OBJECT_DIRECTORY: source.objectDirectory } };
}

export async function snapshotsKnownHere(source: PackSource, snapshots: BoxSnapshot[], signal?: AbortSignal): Promise<string[]> {
  const previous = snapshots.filter(({ commit }) => COMMIT_ID.test(commit));
  if (!previous.length) return [];
  const trees = [...new Set(previous.map(({ tree }) => tree).filter((tree) => COMMIT_ID.test(tree)))];
  if (trees.length === 0) return [];
  const input = trees.join("\n") + "\n";
  const { cwd, env } = packGit(source);
  const answers = await runGit(["cat-file", "--batch-check=%(objecttype)"], { cwd, env: { ...env, GIT_NO_LAZY_FETCH: "1" }, signal, input });
  const types = answers.toString("utf8").split("\n");
  return trees.filter((_, i) => types[i] === "tree");
}

export async function objectsToSend(source: PackSource, have: string[], signal?: AbortSignal, knownBlobs?: ReadonlySet<string>): Promise<Buffer> {
  const wanted = [`${source.commit}^{tree}`, `${source.head}^{tree}`, ...have.map((commit) => `^${commit}^{tree}`)];
  const objects = await runGit(["rev-list", "--objects", "--stdin"], { ...packGit(source), signal, input: `${wanted.join("\n")}\n` });
  const header = Buffer.from(`${source.commit}\n${source.head}\n`);
  if (!knownBlobs?.size) return Buffer.concat([header, objects]);
  const missing = objects.toString("latin1").split("\n").filter((line) => !knownBlobs.has(line.slice(0, source.head.length)));
  return Buffer.concat([header, Buffer.from(missing.join("\n"), "latin1")]);
}

export async function estimatedPackBytes(source: PackSource, objects: Buffer, signal?: AbortSignal): Promise<number> {
  const ids = objects
    .toString("latin1")
    .split("\n")
    .map((line) => line.split(" ", 1)[0])
    .join("\n");
  const sizes = await runGit(["cat-file", "--batch-check=%(objectsize:disk)"], { ...packGit(source), signal, input: ids });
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
    private readonly source: PackSource,
    private readonly objects: Buffer,
    private readonly maxBytes = MAX_TRANSFER_BYTES,
  ) {}

  close(): void {
    this.closed = true;
    this.git?.kill();
    this.git?.stdout?.destroy();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    if (this.closed) return;
    const child = spawn("git", ["pack-objects", "--stdout", "--delta-base-offset", "-q"], { ...packGit(this.source), stdio: ["pipe", "pipe", "pipe"], detached: true });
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
        if (this.bytes + chunk.length > this.maxBytes) {
          this.failure = new Error(TOO_LARGE);
          throw this.failure;
        }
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
