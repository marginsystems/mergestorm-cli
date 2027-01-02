import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isInsideFolder } from "./inside-folder.js";

export function git(args: string[], cwd = process.cwd(), env?: NodeJS.ProcessEnv): string {
  try {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    if (result.status !== 0) {
      throw new Error(result.stderr?.trim() || `git ${args.join(" ")} failed`);
    }
    return result.stdout;
  } catch (err) {
    throw new Error(`git ${args.join(" ")} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Parse `origin` remote into GitHub owner/repo when possible. */
export function parseGithubOriginRepo(
  cwd = process.cwd(),
): { owner: string; repo: string } | null {
  try {
    const url = git(["remote", "get-url", "origin"], cwd).trim();
    if (!url) return null;
    const m = url.match(
      /^(?:https?:\/\/|ssh:\/\/(?:git@)?|git@)?github\.com[:/]([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    );
    if (!m?.[1] || !m[2]) return null;
    return { owner: m[1], repo: m[2] };
  } catch {
    return null;
  }
}

/**
 * Repo-root absolute path for the current working tree.
 * Kept local (not imported from repo-identity) to avoid a git ↔ repo-identity cycle.
 */
export function repoRoot(cwd = process.cwd()): string {
  return realpathSync(git(["rev-parse", "--show-toplevel"], cwd).trim());
}

export function uploadDiffArgs(base: string, head: string, specs: string[] = []): string[] {
  return [
    "-c", "core.quotePath=false",
    "-c", "diff.relative=false",
    "-c", "diff.suppressBlankEmpty=false",
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short",
    "--end-of-options", `${base}...${head}`, "--", ...specs,
  ];
}

/**
 * Repo-root-relative names of files changed between base and head that resolve
 * inside the sandbox root. Bounds both the uploaded file contents and the diff
 * itself to the sandbox so tracked files outside it never reach the API.
 */
export async function changedNamesInSandbox(
  base: string,
  head: string,
  cwd = process.cwd(),
  sandboxRoot?: string,
): Promise<string[]> {
  const root = repoRoot(cwd);
  const bound = sandboxRoot ? await realpath(path.resolve(sandboxRoot)) : root;
  // D/T are included so deletions and type changes stay in the review diff,
  // even though their contents cannot be read from the working tree for upload.
  // -z disables core.quotePath quoting and NUL-terminates names, so paths with
  // spaces or non-ASCII characters survive the split verbatim.
  const names = git(
    ["-c", "diff.relative=false", "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--diff-filter=ACMRDT", "--end-of-options", `${base}...${head}`],
    cwd,
  )
    .split("\0")
    .filter(Boolean);
  const kept: string[] = [];
  for (const name of names) {
    const abs = path.join(root, name);
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      // Deleted from the working tree: resolve the nearest existing ancestor so
      // the path can still be bounded against the sandbox for the diff pathspec.
      let ancestor = path.dirname(abs);
      let realAncestor: string | undefined;
      while (!realAncestor) {
        try {
          realAncestor = await realpath(ancestor);
        } catch {
          const up = path.dirname(ancestor);
          if (up === ancestor) throw new Error(`cannot resolve ${abs}`);
          ancestor = up;
        }
      }
      real = path.join(realAncestor, path.relative(ancestor, abs));
    }
    if (!isInsideFolder(bound, real)) {
      console.warn(
        `Warning: skipping ${name} for review upload: it resolves outside the ${
          sandboxRoot ? "sandbox root" : "repo root"
        }`,
      );
      continue;
    }
    kept.push(name);
  }
  return kept;
}

const MAX_UPLOAD_FILES = 40;
const MAX_UPLOAD_FILE_BYTES = 400_000;

type UploadFile = { path: string; content: string };
type TreeEntry = { mode: string; type: string; sha: string; size: number };

function resolveCommit(rev: string, cwd: string): string {
  return git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], cwd).trim();
}

function warnUnreadable(name: string): void {
  console.warn(
    `Warning: could not read ${name} for review upload (resolved from repo root); skipping file contents`,
  );
}

async function leadsThroughLink(name: string, root: string): Promise<boolean> {
  let current = root;
  for (const part of name.split("/")) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) return true;
  }
  return false;
}

async function readWorkingTreeFiles(names: string[], root: string): Promise<UploadFile[]> {
  const files: UploadFile[] = [];
  for (const name of names) {
    const abs = path.join(root, name);
    try {
      if (await leadsThroughLink(name, root)) continue;
      const st = await lstat(abs);
      if (!st.isFile() || st.size > MAX_UPLOAD_FILE_BYTES) continue;
      const content = await readFile(abs, "utf8");
      files.push({ path: name, content });
    } catch {
      warnUnreadable(name);
    }
  }
  return files;
}

function commitTreeEntries(commit: string, names: string[], root: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  if (names.length === 0) return entries;
  for (const record of git(["ls-tree", "-z", "-l", commit, "--", ...names], root).split("\0")) {
    const match = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t(.*)$/s.exec(record);
    if (!match) continue;
    const [, mode = "", type = "", sha = "", size = "", name = ""] = match;
    entries.set(name, { mode, type, sha, size: size === "-" ? Number.NaN : Number(size) });
  }
  return entries;
}

function isUploadableBlob(entry: TreeEntry): boolean {
  return entry.type === "blob" && entry.mode.startsWith("100") && entry.size <= MAX_UPLOAD_FILE_BYTES;
}

function readCommitFiles(commit: string, names: string[], root: string): UploadFile[] {
  let entries: Map<string, TreeEntry>;
  try {
    entries = commitTreeEntries(commit, names, root);
  } catch {
    names.forEach(warnUnreadable);
    return [];
  }
  const files: UploadFile[] = [];
  for (const name of names) {
    const entry = entries.get(name);
    if (!entry || !isUploadableBlob(entry)) continue;
    try {
      files.push({ path: name, content: git(["cat-file", "blob", entry.sha], root) });
    } catch {
      warnUnreadable(name);
    }
  }
  return files;
}

export async function collectChangedFiles(
  base: string,
  head: string,
  cwd = process.cwd(),
  sandboxRoot?: string,
): Promise<UploadFile[]> {
  const root = repoRoot(cwd);
  const names = (await changedNamesInSandbox(base, head, cwd, sandboxRoot)).slice(0, MAX_UPLOAD_FILES);
  const headCommit = resolveCommit(head, root);
  if (headCommit === resolveCommit("HEAD", root)) return readWorkingTreeFiles(names, root);
  return readCommitFiles(headCommit, names, root);
}
