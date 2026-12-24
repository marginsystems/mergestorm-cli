import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { CommandError, REVIEW_EXIT } from "./errors.js";

export type CheckoutArchiveLimits = {
  compressedBytes: number;
  unpackedBytes: number;
  entries: number;
  diffBytes: number;
};

export const CHECKOUT_ARCHIVE_LIMITS: CheckoutArchiveLimits = {
  compressedBytes: 100_000_000,
  unpackedBytes: 1_000_000_000,
  entries: 200_000,
  diffBytes: 32_000_000,
};

export const LEFT_OUT_DIRECTORIES: readonly string[] = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "out",
  "vendor",
  "target",
  "coverage",
  ".turbo",
  ".cache",
];

export const LEFT_OUT_EXTENSIONS: readonly string[] = [
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "psd", "ai",
  "svg", "woff", "woff2", "ttf", "otf", "eot",
  "mp4", "mov", "avi", "mkv", "webm", "m4v", "mp3", "wav", "flac", "ogg",
  "zip", "tar", "gz", "tgz", "rar", "7z", "bz2", "xz",
  "pdf", "exe", "dll", "so", "dylib", "bin", "wasm", "class", "jar",
  "sqlite", "db", "parquet", "onnx", "pt", "pth", "ckpt", "safetensors",
  "npy", "npz", "nc4", "cdf", "hdf5", "h5", "hdf",
];

export const LEFT_OUT_FILE_BYTES = 1_500_000;

const TREE_LIST_MAX_BYTES = 256_000_000;
const NC_SAMPLE_BYTES = 8_000;
const BLOCK_BYTES = 512;
const TAR_NAME_BYTES = 100;

export function isLeftOutOfCheckout(filePath: string): boolean {
  const extension = path.posix.extname(filePath).slice(1).toLowerCase();
  return LEFT_OUT_EXTENSIONS.includes(extension) ||
    filePath.split("/").some((segment) => LEFT_OUT_DIRECTORIES.includes(segment));
}

export function isBinaryNcFile(filePath: string, start: Buffer): boolean {
  return path.posix.extname(filePath).toLowerCase() === ".nc" && start.subarray(0, NC_SAMPLE_BYTES).includes(0);
}

function tooLarge(what: string): CommandError {
  return new CommandError(
    `${what}. Nothing was uploaded and no review was started.`,
    REVIEW_EXIT.failed,
    "payload_too_large",
  );
}

function gitBytes(args: string[], cwd: string, maxBytes: number): Buffer | null {
  const result = spawnSync("git", args, { cwd, maxBuffer: maxBytes });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") return null;
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.toString("utf8").trim() || `git ${args[0]} failed`);
  }
  return result.stdout;
}

export function commitDiff(
  root: string,
  base: string,
  headCommit: string,
  maxBytes = CHECKOUT_ARCHIVE_LIMITS.diffBytes,
): Buffer {
  const diff = gitBytes(
    ["diff", "--no-ext-diff", "--no-textconv", "--end-of-options", `${base}...${headCommit}`, "--"],
    root,
    maxBytes,
  );
  if (!diff) throw tooLarge(`The diff is over ${maxBytes.toLocaleString("en-US")} bytes`);
  return diff;
}

type TreeFile = { path: string; sha: string; kind: "file" | "executable" | "link" };

function treeFiles(root: string, commit: string): TreeFile[] {
  const listing = gitBytes(["ls-tree", "-r", "-z", "--full-tree", commit], root, TREE_LIST_MAX_BYTES);
  if (!listing) throw tooLarge("The repository has too many files");
  const files: TreeFile[] = [];
  for (const record of listing.toString("utf8").split("\0")) {
    const match = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(record);
    if (!match || isLeftOutOfCheckout(match[3]!)) continue;
    const [, mode, sha, filePath] = match;
    files.push({
      path: filePath!,
      sha: sha!,
      kind: mode === "120000" ? "link" : mode === "100755" ? "executable" : "file",
    });
  }
  return files;
}

function tarHeader(name: Buffer, size: number, type: string, mode = 0o644): Buffer {
  const header = Buffer.alloc(BLOCK_BYTES);
  name.copy(header, 0, 0, TAR_NAME_BYTES);
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write(type, 156);
  header.write("ustar\u000000", 257);
  header.fill(" ", 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

function tarPadding(size: number): Buffer {
  return Buffer.alloc((BLOCK_BYTES - (size % BLOCK_BYTES)) % BLOCK_BYTES);
}

function paxPath(filePath: string): Buffer {
  const body = ` path=${filePath}\n`;
  const bodyBytes = Buffer.byteLength(body);
  let length = bodyBytes + 1;
  while (bodyBytes + String(length).length !== length) length += 1;
  return Buffer.from(`${length}${body}`);
}

function tarEntryHeaders(entryPath: string, size: number, type: string, mode?: number): Buffer[] {
  const name = Buffer.from(entryPath);
  if (name.length <= TAR_NAME_BYTES) return [tarHeader(name, size, type, mode)];
  const extended = paxPath(entryPath);
  return [
    tarHeader(Buffer.from("././@PaxHeader"), extended.length, "x"),
    extended,
    tarPadding(extended.length),
    tarHeader(name, size, type, mode),
  ];
}

class GitObjects {
  private pending: Buffer = Buffer.alloc(0);
  private readonly source: AsyncIterator<Buffer>;

  constructor(stdout: AsyncIterable<Buffer>, private readonly failure: () => Error | null) {
    this.source = stdout[Symbol.asyncIterator]();
  }

  private async fill(): Promise<void> {
    const next = await this.source.next();
    if (next.done) throw this.failure() ?? new Error("git cat-file stopped early");
    this.pending = next.value;
  }

  async size(sha: string): Promise<number> {
    let line = "";
    for (;;) {
      const end = this.pending.indexOf(10);
      line += this.pending.subarray(0, end === -1 ? undefined : end).toString("latin1");
      this.pending = end === -1 ? Buffer.alloc(0) : this.pending.subarray(end + 1);
      if (end !== -1) break;
      await this.fill();
    }
    const match = /^[0-9a-f]+ blob (\d+)$/.exec(line);
    if (!match) throw new Error(`git object ${sha} could not be read: ${line}`);
    return Number(match[1]);
  }

  async *content(size: number): AsyncGenerator<Buffer> {
    let left = size;
    while (left > 0) {
      if (this.pending.length === 0) await this.fill();
      const chunk = this.pending.subarray(0, left);
      this.pending = this.pending.subarray(chunk.length);
      left -= chunk.length;
      yield chunk;
    }
    if (this.pending.length === 0) await this.fill();
    this.pending = this.pending.subarray(1);
  }
}

export async function buildCheckoutArchive(input: {
  root: string;
  commit: string;
  diff: Buffer;
  limits?: Partial<CheckoutArchiveLimits>;
  signal?: AbortSignal;
}): Promise<{ archive: Buffer; files: number }> {
  const limits = { ...CHECKOUT_ARCHIVE_LIMITS, ...input.limits };
  const tree = treeFiles(input.root, input.commit);
  const contents = tree.filter((file) => file.kind !== "link");
  const child = spawn("git", ["cat-file", "--batch"], { cwd: input.root, stdio: ["pipe", "pipe", "pipe"] });
  let spawnError: Error | null = null;
  let stderr = "";
  child.on("error", (error) => {
    spawnError = error;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(0, 2_000);
  });
  child.stdin.on("error", () => undefined);
  const requests = Readable.from((function* () {
    for (const file of contents) yield `${file.sha}\n`;
  })());
  requests.pipe(child.stdin);
  const objects = new GitObjects(child.stdout, () => spawnError ?? (stderr.trim() ? new Error(stderr.trim()) : null));

  let entries = 0;
  const end = Buffer.alloc(BLOCK_BYTES * 2);
  let unpackedBytes = end.length;
  const count = (headers: Buffer[], size: number): Buffer => {
    entries += headers.length === 1 ? 1 : 2;
    if (entries > limits.entries) {
      throw tooLarge(`The repository has more than ${limits.entries.toLocaleString("en-US")} files`);
    }
    const bytes = Buffer.concat(headers);
    unpackedBytes += bytes.length + size + tarPadding(size).length;
    if (unpackedBytes > limits.unpackedBytes) {
      throw tooLarge(`The repository is over ${limits.unpackedBytes.toLocaleString("en-US")} bytes unpacked`);
    }
    return bytes;
  };

  async function* tar(): AsyncGenerator<Buffer> {
    yield count(tarEntryHeaders("change.diff", input.diff.length, "0"), input.diff.length);
    yield input.diff;
    yield tarPadding(input.diff.length);
    for (const file of tree) {
      const entryPath = `head/${file.path}`;
      const pathOnly = () => count(tarEntryHeaders(entryPath, 0, "2"), 0);
      if (file.kind === "link") {
        yield pathOnly();
        continue;
      }
      const size = await objects.size(file.sha);
      if (size > LEFT_OUT_FILE_BYTES) {
        for await (const _ of objects.content(size));
        yield pathOnly();
        continue;
      }
      const content = objects.content(size);
      const chunks: Buffer[] = [];
      if (path.posix.extname(file.path).toLowerCase() === ".nc") {
        for await (const chunk of content) chunks.push(chunk);
        if (isBinaryNcFile(file.path, Buffer.concat(chunks))) {
          yield pathOnly();
          continue;
        }
      }
      yield count(tarEntryHeaders(entryPath, size, "0", file.kind === "executable" ? 0o755 : 0o644), size);
      yield* chunks;
      yield* content;
      yield tarPadding(size);
    }
    yield end;
  }

  const compressed: Buffer[] = [];
  let compressedBytes = 0;
  const stop = () => {
    requests.destroy();
    child.kill();
  };
  input.signal?.addEventListener("abort", stop, { once: true });
  try {
    await pipeline(
      tar,
      createGzip(),
      async (source: AsyncIterable<Buffer>) => {
        for await (const chunk of source) {
          compressedBytes += chunk.length;
          if (compressedBytes > limits.compressedBytes) {
            throw tooLarge(`The repository is over ${limits.compressedBytes.toLocaleString("en-US")} bytes compressed`);
          }
          compressed.push(chunk);
        }
      },
      { signal: input.signal },
    );
  } finally {
    input.signal?.removeEventListener("abort", stop);
    stop();
  }
  return { archive: Buffer.concat(compressed), files: tree.length };
}
