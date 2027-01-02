import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mergestormHome } from "../config.js";
import { memoryChatId } from "../memory-api.js";
import type { Box, BoxApi, BoxMachine } from "./box-api.js";
import { gitText } from "./git-run.js";

const LABEL_LIMIT = 200;
const MACHINE_ID = /^[0-9a-f-]{36}$/;

async function savedMachineId(file: string): Promise<string | null> {
  try {
    const id = (await readFile(file, "utf8")).trim();
    return MACHINE_ID.test(id) ? id : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function machineId(home = mergestormHome()): Promise<string> {
  const file = path.join(home, "box-machine-id");
  const saved = await savedMachineId(file);
  if (saved) return saved;
  await mkdir(home, { recursive: true });
  const id = randomUUID();
  const draft = `${file}.${id}`;
  await writeFile(draft, `${id}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await link(draft, file);
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const winner = await savedMachineId(file);
    if (winner) return winner;
    throw new Error(`${file} is damaged. Delete it and run the command again.`);
  } finally {
    await rm(draft, { force: true });
  }
}

export async function workspaceKey(root: string, home?: string, chatId: string | null = memoryChatId()): Promise<string> {
  const chat = chatId === null ? "" : `\nbreeze-chat ${chatId}`;
  return createHash("sha256").update(`${await machineId(home)}\n${root}${chat}`).digest("hex");
}

export async function boxKey(root: string, machine: BoxMachine, home?: string, chatId?: string | null): Promise<string> {
  const key = await workspaceKey(root, home, chatId);
  return machine === "linux" ? key : createHash("sha256").update(`${key}\n${machine}`).digest("hex");
}

export async function boxesOf(api: Pick<BoxApi, "list">, root: string, signal?: AbortSignal): Promise<Box[]> {
  const keys = [await boxKey(root, "linux"), await boxKey(root, "nvidia")];
  return (await api.list(signal)).filter((box) => keys.includes(box.workspace_key));
}

export async function workspaceLabel(root: string): Promise<string> {
  const worktree = path.basename(root);
  const commonDir = path.resolve(root, await gitText(["rev-parse", "--git-common-dir"], { cwd: root }));
  const repo = path.basename(path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir).replace(/\.git$/, "");
  const label = repo && repo !== worktree ? `${worktree} (${repo})` : worktree;
  return [...label].slice(0, LABEL_LIMIT).join("");
}
