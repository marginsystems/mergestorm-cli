import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, link, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { BoxApiError, MAX_TRANSFER_BYTES, type BoxApi, type BoxFile } from "./box-api.js";
import { isHidden, patternMatcher, type FetchPattern } from "./file-pattern.js";
import { gitText, runGit, splitNul } from "./git-run.js";
import { isRetryable, withRetry, type Clock } from "./retry.js";
import { looksLikeSecretFile } from "./secret-files.js";

const FILE_TYPE_BITS = 0o170000;
const REGULAR_FILE = 0o100000;
const PARALLEL_DOWNLOADS = 6;
export const FETCH_DRAFT_PREFIX = ".mergestorm-fetch-";
const TOO_LARGE = `it is larger than ${MAX_TRANSFER_BYTES / 1024 ** 2} MiB, the most one file can have`;
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

export class RefusedFileError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RefusedFileError";
  }
}

class IncompleteFileError extends Error {}

function nameOnMac(filePath: string): string {
  return filePath.replace(HFS_IGNORED, "").toLowerCase();
}

function windowsReadsAnotherPath(part: string): boolean {
  return /[\\:]|[. ]$|^git~\d+$|^(con|conin\$|conout\$|clock\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(part);
}

export function refusalReason(filePath: string, matches: (filePath: string) => boolean, platform: NodeJS.Platform = process.platform): string | null {
  if (!filePath || filePath.includes("\0")) return "its path is not valid";
  if (path.posix.isAbsolute(filePath)) return "its path is absolute";
  const parts = filePath.split("/");
  if (parts.includes("..")) return "its path leaves the worktree";
  if (parts.some((part) => part === "" || part === ".")) return "its path is not valid";
  if (parts.some((part) => nameOnMac(part) === ".git")) return "it is inside .git";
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

function isExecutable(mode: number): boolean {
  return (mode & 0o111) !== 0;
}

async function lstatOrNull(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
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

async function* wholeFile(content: AsyncIterable<Uint8Array>, expected: number): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const chunk of content) {
    size += chunk.length;
    yield chunk;
  }
  if (size !== expected) throw new IncompleteFileError(`${size} of ${expected} bytes arrived`);
}

async function blobId(content: AsyncIterable<Uint8Array>, size: number, idLength: number): Promise<string> {
  const hash = createHash(idLength === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);
  for await (const chunk of content) hash.update(chunk);
  return hash.digest("hex");
}

async function hooksFolder(root: string, signal?: AbortSignal): Promise<string | null> {
  const named = path.resolve(root, await gitText(["rev-parse", "--git-path", "hooks"], { cwd: root, signal, ownHooksPath: true }));
  const folder = path.relative(root, await realpath(named).catch(() => named));
  if (!folder || folder === ".." || folder.startsWith(`..${path.sep}`) || path.isAbsolute(folder)) return null;
  return nameOnMac(`${folder.split(path.sep).join("/")}/`);
}

type SentFile = { executable: boolean; blob: string };
export type SnapshotFiles = Map<string, SentFile>;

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

type FetchedFile = { root: string; file: BoxFile; content: AsyncIterable<Uint8Array>; sent?: SentFile; worktreeChanged?: boolean };
type FetchOutcome = "written" | "replaced" | "unchanged" | "kept" | "hidden";

async function leaveInBox({ root, file, content, sent }: FetchedFile): Promise<FetchOutcome> {
  if (looksLikeSecretFile(file.path) && (await lstatOrNull(path.join(root, file.path)))) return "kept";
  if (!sent || sent.executable !== isExecutable(modeBits(file.mode))) return "hidden";
  return (await blobId(wholeFile(content, file.size), file.size, sent.blob.length)) === sent.blob ? "unchanged" : "hidden";
}

async function checkLocalFile(input: FetchedFile & { sent: SentFile; fetchedBlob: string }): Promise<"missing" | "same" | "replaceable"> {
  const { root, file, fetchedBlob, sent, worktreeChanged } = input;
  const target = path.join(root, file.path);
  const local = await lstatOrNull(target);
  if (!local) return "missing";
  if (worktreeChanged) throw new RefusedFileError("this worktree changed since the box got it, so your version was kept; move it away and fetch again");
  const known = [sent.blob, fetchedBlob];
  let blob = await blobId(createReadStream(target), local.size, sent.blob.length);
  if (!known.includes(blob)) blob = await gitText(["hash-object", "--", file.path], { cwd: root });
  if (!known.includes(blob)) throw new RefusedFileError("it changed here while the command ran, so your version was kept");
  return blob === fetchedBlob && isExecutable(local.mode) === isExecutable(modeBits(file.mode)) ? "same" : "replaceable";
}

export async function writeFetchedFile(input: FetchedFile): Promise<FetchOutcome> {
  const { root, file, sent } = input;
  const mode = modeBits(file.mode);
  if (!isRegularFile(mode)) throw new RefusedFileError("it is not a regular file");
  const executable = isExecutable(mode);
  const draft = path.join(await safeParent(root, file.path), `${FETCH_DRAFT_PREFIX}${randomUUID()}`);
  const target = path.join(root, file.path);
  const privateFile = looksLikeSecretFile(file.path);
  if (privateFile && (await lstatOrNull(target))) return "kept";
  try {
    const handle = await open(draft, "wx", 0o600);
    try {
      for await (const chunk of wholeFile(input.content, file.size)) await handle.writeFile(chunk);
    } finally {
      await handle.close();
    }
    const fetchedBlob = sent ? await blobId(createReadStream(draft), file.size, sent.blob.length) : "";
    if (sent && sent.executable === executable && fetchedBlob === sent.blob) return "unchanged";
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
      return "written";
    }
    const local = sent ? await checkLocalFile({ ...input, sent, fetchedBlob }) : "missing";
    if (local === "same") return "unchanged";
    await rename(draft, target);
    return local === "missing" ? "written" : "replaced";
  } finally {
    await rm(draft, { force: true });
  }
}

export type FetchResult = {
  written: number;
  bytes: number;
  replaced: string[];
  hidden: string[];
  failed: { path: string; reason: string }[];
  keptSecrets: string[];
  emptyPatterns: string[];
  stopped: boolean;
};

export type FetchOptions = {
  api: BoxApi;
  boxId: string;
  root: string;
  sent: SnapshotFiles;
  patterns: FetchPattern[];
  keepLocal: ReadonlySet<string>;
  worktreeChanged?: boolean;
  clock: Clock;
  signal?: AbortSignal;
  maxBytes?: number;
};

type WantedFile = { file: BoxFile; leave: boolean };

export async function fetchFiles(options: FetchOptions): Promise<FetchResult> {
  const { api, boxId, root, worktreeChanged, clock, signal, maxBytes = MAX_TRANSFER_BYTES } = options;
  const result: FetchResult = { written: 0, bytes: 0, replaced: [], hidden: [], failed: [], keptSecrets: [], emptyPatterns: [], stopped: false };
  const wanted = new Map<string, WantedFile>();
  const hooks = options.patterns.some(({ hiddenFrom }) => hiddenFrom !== null) ? await hooksFolder(root, signal) : null;
  for (const { fromRoot, hiddenFrom } of options.patterns) {
    const files = await withRetry(() => api.files(boxId, fromRoot, signal), { clock, signal });
    const matches = patternMatcher(fromRoot);
    if (files.length === 0) result.emptyPatterns.push(fromRoot);
    for (const file of files) {
      const reason = refusalReason(file.path, matches);
      const name = nameOnMac(file.path);
      const leave = hiddenFrom !== null && (isHidden(name, hiddenFrom) || (hooks !== null && name.startsWith(hooks)));
      if (reason) result.failed.push({ path: file.path, reason });
      else if (options.keepLocal.has(file.path)) result.keptSecrets.push(file.path);
      else if (!leave || !wanted.has(file.path)) wanted.set(file.path, { file, leave });
    }
  }
  if (wanted.size === 0) return result;
  const sent = options.sent;
  const queue = [...wanted.values()];
  const giveUp = ({ file, leave }: WantedFile, reason: string) => {
    if (leave) result.hidden.push(file.path);
    else result.failed.push({ path: file.path, reason });
  };
  const download = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { file: current, leave } = next;
      if (current.size > maxBytes) {
        giveUp(next, TOO_LARGE);
        continue;
      }
      const take: (input: FetchedFile) => Promise<FetchOutcome> = leave ? leaveInBox : writeFetchedFile;
      const attempt = () => withRetry(() => take({ root, file: current, content: api.file(boxId, current.path, signal), sent: sent.get(current.path), worktreeChanged }), { clock, signal });
      try {
        const outcome = await attempt().catch((error: unknown) => {
          if (error instanceof IncompleteFileError) return attempt();
          throw error;
        });
        if (outcome === "unchanged") continue;
        if (outcome === "kept" || outcome === "hidden") {
          result[outcome === "kept" ? "keptSecrets" : "hidden"].push(current.path);
          continue;
        }
        if (outcome === "replaced") result.replaced.push(current.path);
        result.written += 1;
        result.bytes += current.size;
      } catch (error) {
        if (signal?.aborted) {
          result.stopped = true;
          return;
        }
        const reason = error instanceof Error ? error.message : String(error);
        const unreachable = isRetryable(error) || (error instanceof BoxApiError && error.status === 410);
        for (const lost of unreachable ? [next, ...queue.splice(0)] : [next]) giveUp(lost, reason);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, download));
  result.replaced.sort();
  result.hidden.sort();
  return result;
}
