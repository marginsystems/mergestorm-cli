import { spawn } from "node:child_process";

export type GitRunOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  signal?: AbortSignal;
  ownHooksPath?: boolean;
};

const WITHOUT_HOOKS = ["-c", "core.hooksPath=/dev/null"];

export async function runGit(args: string[], options: GitRunOptions): Promise<Buffer> {
  const child = spawn("git", options.ownHooksPath ? args : [...WITHOUT_HOOKS, ...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
    signal: options.signal,
    detached: true,
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.stdin.on("error", () => {});
  child.stdin.end(options.input ?? "");
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) {
    const detail = Buffer.concat(err).toString("utf8").trim();
    throw new Error(`git ${args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? args[0]} failed: ${detail || `exit ${code}`}`);
  }
  return Buffer.concat(out);
}

export async function gitText(args: string[], options: GitRunOptions): Promise<string> {
  return (await runGit(args, options)).toString("utf8").replace(/\n$/, "");
}

export function splitNul(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter(Boolean);
}
