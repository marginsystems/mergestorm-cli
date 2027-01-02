import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { changedNamesInSandbox, collectChangedFiles, parseGithubOriginRepo } from "./git.js";

async function committedRepo(prefix: string): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const repo = path.join(root, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  await writeFile(path.join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repo });
  return { root, repo };
}

test("collectChangedFiles reads contents when cwd is a subdirectory", async () => {
  const f = await committedRepo("mg-git-subdir-");
  try {
    const nested = path.join(f.repo, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(f.repo, "packages", "app", "index.ts"), "export const n = 1;\n");
    await writeFile(path.join(f.repo, "top-level.ts"), "export const t = 2;\n");
    execFileSync("git", ["add", "packages/app/index.ts", "top-level.ts"], { cwd: f.repo });
    execFileSync("git", ["commit", "-qm", "add files"], { cwd: f.repo });

    const files = await collectChangedFiles("main~1", "HEAD", nested);
    const byPath = new Map(files.map((file) => [file.path, file.content]));
    assert.equal(byPath.get("packages/app/index.ts"), "export const n = 1;\n");
    assert.equal(byPath.get("top-level.ts"), "export const t = 2;\n");
    assert.equal(files.length, 2);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("parseGithubOriginRepo parses https and ssh origin URLs", async () => {
  const f = await committedRepo("mg-git-origin-");
  try {
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/Acme-Org/my.repo.git"],
      { cwd: f.repo },
    );
    assert.deepEqual(parseGithubOriginRepo(f.repo), {
      owner: "Acme-Org",
      repo: "my.repo",
    });

    execFileSync("git", ["remote", "set-url", "origin", "git@github.com:acme/cli.git"], {
      cwd: f.repo,
    });
    assert.deepEqual(parseGithubOriginRepo(f.repo), { owner: "acme", repo: "cli" });

    execFileSync("git", ["remote", "set-url", "origin", "https://gitlab.com/acme/cli.git"], {
      cwd: f.repo,
    });
    assert.equal(parseGithubOriginRepo(f.repo), null);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("collectChangedFiles warns when a path is unreadable", async () => {
  const f = await committedRepo("mg-git-warn-");
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    await writeFile(path.join(f.repo, "gone.ts"), "export {};\n");
    execFileSync("git", ["add", "gone.ts"], { cwd: f.repo });
    execFileSync("git", ["commit", "-qm", "add gone"], { cwd: f.repo });
    // Keep the tree entry in the diff range, but delete the working-tree file so read fails.
    await rm(path.join(f.repo, "gone.ts"));

    const files = await collectChangedFiles("main~1", "HEAD", f.repo);
    assert.equal(files.length, 0);
    assert.ok(
      warnings.some((w) => w.includes("could not read gone.ts")),
      `expected unreadable-file warning, got: ${warnings.join(" | ")}`,
    );
  } finally {
    console.warn = original;
    await rm(f.root, { recursive: true, force: true });
  }
});

async function featureBranchRepo(prefix: string): Promise<{ root: string; repo: string }> {
  const f = await committedRepo(prefix);
  execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: f.repo });
  await writeFile(path.join(f.repo, "README.md"), "feature readme\n");
  await mkdir(path.join(f.repo, "src"));
  await writeFile(path.join(f.repo, "src", "new.ts"), "export const added = true;\n");
  await symlink("README.md", path.join(f.repo, "readme-link"));
  execFileSync("git", ["add", "README.md", "src/new.ts", "readme-link"], { cwd: f.repo });
  execFileSync("git", ["commit", "-qm", "feature"], { cwd: f.repo });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: f.repo });
  return f;
}

async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return { result: await run(), warnings };
  } finally {
    console.warn = original;
  }
}

test("collectChangedFiles reads head's contents when head is not the checkout", async () => {
  const f = await featureBranchRepo("mg-git-head-ref-");
  try {
    const { result: files, warnings } = await captureWarnings(() =>
      collectChangedFiles("main", "feature", f.repo),
    );
    const byPath = new Map(files.map((file) => [file.path, file.content]));
    assert.equal(byPath.get("README.md"), "feature readme\n");
    assert.equal(byPath.get("src/new.ts"), "export const added = true;\n");
    assert.equal(byPath.has("readme-link"), false);
    assert.equal(files.length, 2);
    assert.deepEqual(warnings, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("collectChangedFiles reads head's contents from a subdirectory cwd", async () => {
  const f = await featureBranchRepo("mg-git-head-ref-subdir-");
  try {
    const nested = path.join(f.repo, "packages");
    await mkdir(nested);
    const files = await collectChangedFiles("main", "feature", nested);
    const byPath = new Map(files.map((file) => [file.path, file.content]));
    assert.equal(byPath.get("README.md"), "feature readme\n");
    assert.equal(byPath.get("src/new.ts"), "export const added = true;\n");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("collectChangedFiles skips files deleted on head without a warning", async () => {
  const f = await committedRepo("mg-git-head-ref-deleted-");
  try {
    execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: f.repo });
    execFileSync("git", ["rm", "-q", "README.md"], { cwd: f.repo });
    await writeFile(path.join(f.repo, "kept.ts"), "export {};\n");
    execFileSync("git", ["add", "kept.ts"], { cwd: f.repo });
    execFileSync("git", ["commit", "-qm", "delete readme"], { cwd: f.repo });
    execFileSync("git", ["checkout", "-q", "main"], { cwd: f.repo });

    const { result: files, warnings } = await captureWarnings(() =>
      collectChangedFiles("main", "feature", f.repo),
    );
    assert.deepEqual(files, [{ path: "kept.ts", content: "export {};\n" }]);
    assert.deepEqual(warnings, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("collectChangedFiles keeps reading the working tree when head is the checkout", async () => {
  const f = await featureBranchRepo("mg-git-head-checkout-");
  try {
    execFileSync("git", ["checkout", "-q", "feature"], { cwd: f.repo });
    await writeFile(path.join(f.repo, "README.md"), "uncommitted edit\n");

    for (const head of ["HEAD", "feature"]) {
      const files = await collectChangedFiles("main", head, f.repo);
      const byPath = new Map(files.map((file) => [file.path, file.content]));
      assert.equal(byPath.get("README.md"), "uncommitted edit\n", head);
      assert.equal(byPath.get("src/new.ts"), "export const added = true;\n", head);
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("collectChangedFiles reads nothing through a link in the working tree", async () => {
  const f = await featureBranchRepo("mg-git-link-content-");
  try {
    execFileSync("git", ["checkout", "-q", "feature"], { cwd: f.repo });
    await writeFile(path.join(f.repo, ".git", "info", "exclude"), "local.env\nprivate/\n");
    await writeFile(path.join(f.repo, "local.env"), "LOCAL_ONLY=1\n");
    await mkdir(path.join(f.repo, "private"));
    await writeFile(path.join(f.repo, "private", "new.ts"), "local only\n");
    await symlink("local.env", path.join(f.repo, "settings.ts"));
    execFileSync("git", ["add", "settings.ts"], { cwd: f.repo });
    execFileSync("git", ["commit", "-qm", "link"], { cwd: f.repo });
    await rm(path.join(f.repo, "src"), { recursive: true });
    await symlink("private", path.join(f.repo, "src"));

    const { result, warnings } = await captureWarnings(() => collectChangedFiles("main", "HEAD", f.repo));
    assert.deepEqual(result, [{ path: "README.md", content: "feature readme\n" }]);
    assert.deepEqual(warnings, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("the changed names are the same from a subfolder, also when git is set to relative paths", async () => {
  const f = await featureBranchRepo("mg-git-relative-");
  try {
    const nested = path.join(f.repo, "docs");
    await mkdir(nested);
    for (const relative of ["false", "true"]) {
      execFileSync("git", ["config", "diff.relative", relative], { cwd: f.repo });
      assert.deepEqual((await changedNamesInSandbox("main", "feature", nested)).sort(), ["README.md", "readme-link", "src/new.ts"], relative);
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a base or a head that looks like a git option fails and writes no file", async () => {
  const f = await featureBranchRepo("mg-git-option-");
  try {
    const before = await readdir(f.repo);
    for (const [base, head] of [["--output=written", "feature"], ["main", "--output=written"]] as const) {
      await assert.rejects(changedNamesInSandbox(base, head, f.repo), `${base} ${head}`);
      await assert.rejects(collectChangedFiles(base, head, f.repo), `${base} ${head}`);
    }
    assert.deepEqual(await readdir(f.repo), before);
    assert.deepEqual((await changedNamesInSandbox("main", "feature", f.repo)).sort(), ["README.md", "readme-link", "src/new.ts"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
