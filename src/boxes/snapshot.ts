import { copyFile, mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isInsideFolder } from "../inside-folder.js";
import { FETCH_DRAFT_PREFIX } from "./fetch-files.js";
import { gitText, runGit, splitNul } from "./git-run.js";
import { looksLikeSecretFile } from "./secret-files.js";

export type Worktree = { root: string; prefix: string };

export type WithheldSecret = { path: string; reason: "left_out" | "head_version" };

export type Snapshot = {
  root: string;
  head: string;
  commit: string;
  tree: string;
  objectDirectory: string;
  changedBlobs: string[];
  dispose: () => Promise<void>;
  withheld: WithheldSecret[];
  submodules: string[];
  lfsFiles: string[];
};

const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "Mergestorm Run",
  GIT_AUTHOR_EMAIL: "run@mergestorm.ai",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00 +0000",
  GIT_COMMITTER_NAME: "Mergestorm Run",
  GIT_COMMITTER_EMAIL: "run@mergestorm.ai",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00 +0000",
};
const SUBMODULE_MODE = "160000";
const SKIPPED_BY_SPARSE_CHECKOUT = "S ";
const ALL_BUT_FETCH_DRAFTS = ["--", ".", `:(exclude,glob)**/${FETCH_DRAFT_PREFIX}*`];

export async function findWorktree(cwd: string, signal?: AbortSignal): Promise<Worktree> {
  let root: string;
  try {
    root = await gitText(["rev-parse", "--show-toplevel"], { cwd, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("This folder is not inside a git worktree. `mergestorm run` sends a git snapshot of the worktree it is started in.");
  }
  const prefix = await gitText(["rev-parse", "--show-prefix"], { cwd, signal });
  return { root: await realpath(root), prefix: prefix.replace(/\/$/, "") };
}

async function headCommit(root: string, signal?: AbortSignal): Promise<string> {
  try {
    return await gitText(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("This repository has no commits yet. Make a first commit, then run the command again.");
  }
}

async function copyIndexKeepingItsAge(root: string, copy: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const source = path.resolve(root, await gitText(["rev-parse", "--git-path", "index"], { cwd: root, signal }));
  try {
    const { mtimeMs } = await stat(source);
    await copyFile(source, copy);
    const wholeSecond = Math.floor(mtimeMs / 1000);
    await utimes(copy, wholeSecond, wholeSecond);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await runGit(["read-tree", "HEAD"], { cwd: root, signal, env });
  }
}

async function onlySkippedFiles(root: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<boolean> {
  const files = splitNul(await runGit(["ls-files", "-t", "-c", "-o", "--exclude-standard", "-z", ...ALL_BUT_FETCH_DRAFTS], { cwd: root, env, signal }));
  return files.length > 0 && files.every((file) => file.startsWith(SKIPPED_BY_SPARSE_CHECKOUT));
}

async function addWorktree(root: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const settings = ["-c", "advice.addEmbeddedRepo=false", "-c", "core.splitIndex=false", "-c", "core.safecrlf=false"];
  try {
    await runGit([...settings, "add", "-A", ...ALL_BUT_FETCH_DRAFTS], { cwd: root, env, signal });
  } catch (error) {
    const nothingToAdd = await onlySkippedFiles(root, env, signal).catch(() => false);
    if (!nothingToAdd) throw error;
  }
}

type IndexChange = { path: string; status: string; headMode: string; headBlob: string; mode: string; blob: string };

function parseRawDiff(output: Buffer): IndexChange[] {
  const fields = output.toString("latin1").split("\0").filter(Boolean);
  const changes: IndexChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [headMode = "", mode = "", headBlob = "", blob = "", status = ""] = fields[i]!.slice(1).split(" ");
    changes.push({ path: fields[i + 1]!, status, headMode, headBlob, mode, blob });
  }
  return changes;
}

async function prepareChanges(root: string, head: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Pick<Snapshot, "withheld" | "changedBlobs">> {
  const diff = await runGit(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", head], { cwd: root, env, signal });
  const secrets: IndexChange[] = [];
  const changedBlobs: string[] = [];
  for (const change of parseRawDiff(diff)) {
    if (change.status === "D") continue;
    if (looksLikeSecretFile(change.path)) secrets.push(change);
    else if (change.mode !== SUBMODULE_MODE && change.headBlob !== change.blob) changedBlobs.push(change.blob);
  }
  if (secrets.length === 0) return { withheld: [], changedBlobs };
  const entries = secrets.map((change) =>
    change.status === "A" ? `0 ${"0".repeat(change.headBlob.length)}\t${change.path}\0` : `${change.headMode} ${change.headBlob}\t${change.path}\0`,
  );
  await runGit(["update-index", "-z", "--index-info"], { cwd: root, env, signal, input: Buffer.from(entries.join(""), "latin1") });
  const withheld: WithheldSecret[] = secrets.map((change) => ({ path: Buffer.from(change.path, "latin1").toString("utf8"), reason: change.status === "A" ? "left_out" : "head_version" }));
  return { withheld, changedBlobs };
}

async function submodulePaths(root: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string[]> {
  const entries = splitNul(await runGit(["ls-files", "-s", "-z"], { cwd: root, env, signal }));
  return entries.filter((entry) => entry.startsWith(`${SUBMODULE_MODE} `)).map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

export async function takeSnapshot(root: string, signal?: AbortSignal): Promise<Snapshot> {
  const head = await headCommit(root, signal);
  const original = path.resolve(root, await gitText(["rev-parse", "--git-path", "objects"], { cwd: root, signal }));
  const temp = await realpath(tmpdir());
  if (isInsideFolder(await realpath(root), temp)) {
    throw new Error("Choose a temporary directory outside the worktree before taking a snapshot.");
  }
  const scratch = await mkdtemp(path.join(temp, "mergestorm-run-"));
  let removal: Promise<void> | undefined;
  const dispose = () => removal ??= rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  try {
    const objectDirectory = path.join(scratch, "objects");
    await mkdir(path.join(objectDirectory, "info"), { recursive: true });
    await writeFile(path.join(objectDirectory, "info", "alternates"), JSON.stringify(original) + "\n");
    const index = path.join(scratch, "index");
    const env = { ...process.env, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objectDirectory, GIT_LITERAL_PATHSPECS: "0" };
    await copyIndexKeepingItsAge(root, index, env, signal);
    await addWorktree(root, env, signal);
    const { withheld, changedBlobs } = await prepareChanges(root, head, env, signal);
    const submodules = await submodulePaths(root, env, signal);
    const lfsFiles = splitNul(await runGit(["ls-files", "-z", "--", ":(attr:filter=lfs)"], { cwd: root, env, signal }));
    const tree = await gitText(["write-tree"], { cwd: root, env, signal });
    const commit = await gitText(["-c", "i18n.commitEncoding=UTF-8", "commit-tree", tree, "-p", head, "-m", "mergestorm run snapshot"], {
      cwd: root,
      env: { ...env, ...SNAPSHOT_IDENTITY },
      signal,
    });
    return { root, head, commit, tree, objectDirectory, changedBlobs, dispose, withheld, submodules, lfsFiles };
  } catch (error) {
    await dispose();
    throw error;
  }
}
