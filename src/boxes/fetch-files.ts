import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { BoxApiError, type BoxApi, type BoxFile } from "./box-api.js";
import { patternMatcher } from "./file-pattern.js";
import { runGit, splitNul } from "./git-run.js";
import { isRetryable, withRetry, type Clock } from "./retry.js";
import { looksLikeSecretFile } from "./secret-files.js";

const FILE_TYPE_BITS = 0o170000;
const REGULAR_FILE = 0o100000;
const PARALLEL_DOWNLOADS = 6;
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

export class RefusedFileError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RefusedFileError";
  }
}

class IncompleteFileError extends Error {}

function windowsReadsAnotherPath(part: string): boolean {
  return /[\\:]|[. ]$|^git~\d+$|^(con|conin\$|conout\$|clock\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(part);
}

export function refusalReason(filePath: string, matches: (filePath: string) => boolean, platform: NodeJS.Platform = process.platform): string | null {
  if (!filePath || filePath.includes("\0")) return "its path is not valid";
  if (path.posix.isAbsolute(filePath)) return "its path is absolute";
  const parts = filePath.split("/");
  if (parts.includes("..")) return "its path leaves the worktree";
  if (parts.some((part) => part === "" || part === ".")) return "its path is not valid";
  if (parts.some((part) => part.replace(HFS_IGNORED, "").toLowerCase() === ".git")) return "it is inside .git";
  if (platform === "win32" && parts.some(windowsReadsAnotherPath)) return "Windows reads its name as another path";
  if (!matches(filePath)) return "it does not match the pattern";
  return null;
}

function modeBits(mode: BoxFile["mode"]): number {
  return typeof mode === "number" ? mode : Number.parseInt(mode, 8);
}

function isRegularFile(mode: number): boolean {
  const type = mode & FILE_TYPE_BITS;
  return type === 0 || type === REGULAR_FILE;
}

async function lstatOrNull(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function safeParent(root: string, filePath: string): Promise<string> {
  let directory = root;
  for (const part of filePath.split("/").slice(0, -1)) {
    directory = path.join(directory, part);
    if (!(await lstatOrNull(directory))) {
      await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const found = await lstat(directory);
    if (found.isSymbolicLink()) throw new RefusedFileError(`${path.relative(root, directory)} is a symlink here`);
    if (!found.isDirectory()) throw new RefusedFileError(`${path.relative(root, directory)} is not a folder here`);
  }
  const target = await lstatOrNull(path.join(root, filePath));
  if (target?.isSymbolicLink()) throw new RefusedFileError("it is a symlink here");
  if (target && !target.isFile()) throw new RefusedFileError("it is not a regular file here");
  return directory;
}

async function blobId(file: string, size: number, idLength: number): Promise<string> {
  const hash = createHash(idLength === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export type SnapshotFiles = Map<string, { executable: boolean; blob: string }>;

export async function snapshotFiles(root: string, tree: string, signal?: AbortSignal, objectDirectory?: string, patterns?: string[]): Promise<SnapshotFiles> {
  const files: SnapshotFiles = new Map();
  const matches = patterns?.map(patternMatcher);
  const env = objectDirectory ? { ...process.env, GIT_OBJECT_DIRECTORY: objectDirectory } : process.env;
  for (const entry of splitNul(await runGit(["ls-tree", "-r", "-z", "--full-tree", tree], { cwd: root, signal, env }))) {
    const [mode = "", , blob = ""] = entry.slice(0, entry.indexOf("\t")).split(" ");
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (!matches || matches.some((match) => match(name))) files.set(name, { executable: mode === "100755", blob });
  }
  return files;
}

export async function writeFetchedFile(input: {
  root: string;
  file: BoxFile;
  content: AsyncIterable<Uint8Array>;
  sent?: { executable: boolean; blob: string };
}): Promise<"written" | "unchanged" | "kept"> {
  const { root, file, sent } = input;
  const mode = modeBits(file.mode);
  if (!isRegularFile(mode)) throw new RefusedFileError("it is not a regular file");
  const executable = (mode & 0o111) !== 0;
  const draft = path.join(await safeParent(root, file.path), `.mergestorm-fetch-${randomUUID()}`);
  const target = path.join(root, file.path);
  const privateFile = looksLikeSecretFile(file.path);
  if (privateFile && (await lstatOrNull(target))) return "kept";
  try {
    const handle = await open(draft, "wx", 0o600);
    let size = 0;
    try {
      for await (const chunk of input.content) {
        size += chunk.length;
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (size !== file.size) throw new IncompleteFileError(`${size} of ${file.size} bytes arrived`);
    if (sent && sent.executable === executable && (await blobId(draft, size, sent.blob.length)) === sent.blob) return "unchanged";
    await chmod(draft, privateFile ? 0o600 : executable ? 0o755 : 0o644);
    await safeParent(root, file.path);
    if (privateFile) {
      try {
        await link(draft, target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return "kept";
        if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code ?? "")) {
          throw new RefusedFileError("saving a private file without overwriting local changes requires hard links on this filesystem");
        }
        throw error;
      }
    } else await rename(draft, target);
    return "written";
  } finally {
    await rm(draft, { force: true });
  }
}

export type FetchResult = {
  written: number;
  bytes: number;
  failed: { path: string; reason: string }[];
  keptSecrets: string[];
  emptyPatterns: string[];
};

export type FetchOptions = {
  api: BoxApi;
  boxId: string;
  root: string;
  sent: SnapshotFiles;
  patterns: string[];
  keepLocal: ReadonlySet<string>;
  clock: Clock;
  signal?: AbortSignal;
};

export async function fetchFiles(options: FetchOptions): Promise<FetchResult> {
  const { api, boxId, root, clock, signal } = options;
  const result: FetchResult = { written: 0, bytes: 0, failed: [], keptSecrets: [], emptyPatterns: [] };
  const wanted = new Map<string, BoxFile>();
  for (const pattern of options.patterns) {
    const files = await withRetry(() => api.files(boxId, pattern, signal), { clock, signal });
    const matches = patternMatcher(pattern);
    if (files.length === 0) result.emptyPatterns.push(pattern);
    for (const file of files) {
      const reason = refusalReason(file.path, matches);
      if (reason) result.failed.push({ path: file.path, reason });
      else if (options.keepLocal.has(file.path)) result.keptSecrets.push(file.path);
      else wanted.set(file.path, file);
    }
  }
  if (wanted.size === 0) return result;
  const sent = options.sent;
  const queue = [...wanted.values()];
  const download = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const current = file;
      const attempt = () =>
        withRetry(() => writeFetchedFile({ root, file: current, content: api.file(boxId, current.path, signal), sent: sent.get(current.path) }), { clock, signal });
      try {
        const outcome = await attempt().catch((error: unknown) => {
          if (error instanceof IncompleteFileError) return attempt();
          throw error;
        });
        if (outcome === "unchanged") continue;
        if (outcome === "kept") {
          result.keptSecrets.push(current.path);
          continue;
        }
        result.written += 1;
        result.bytes += current.size;
      } catch (error) {
        if (signal?.aborted) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        const unreachable = isRetryable(error) || (error instanceof BoxApiError && error.status === 410);
        const lost = unreachable ? [current, ...queue.splice(0)] : [current];
        result.failed.push(...lost.map((item) => ({ path: item.path, reason })));
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, download));
  return result;
}
