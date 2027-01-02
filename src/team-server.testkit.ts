import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { saveAccount } from "./config.js";

export const ACME = { id: "11111111-1111-4111-8111-111111111111", name: "Acme", role: "member" };
export const GLOBEX = { id: "22222222-2222-4222-8222-222222222222", name: "Globex Labs", role: "admin" };
export const API = "https://api.example.test";

export type Call = { method: string; route: string; team: string | null; saved: string | null; json: unknown };
export type Reply = { status?: number; body: unknown; workspace?: string | null };
type TestContext = { after: (fn: () => void) => void };
type Server = {
  teams?: { id: string; name: string; role: string }[] | null;
  ownerOf?: (call: Call) => string | null;
  answer: (call: Call) => Reply;
};

const ENVIRONMENT = ["MERGESTORM_HOME", "MERGESTORM_API_KEY", "MERGESTORM_API_URL", "MERGESTORM_ACCOUNT", "MERGESTORM_TEAM", "MERGESTORM_CHAT_ID"];

export async function signedIn(t: TestContext): Promise<string> {
  const home = mkdtempSync(path.join(tmpdir(), "mg-team-"));
  const before = ENVIRONMENT.map((name) => [name, process.env[name]] as const);
  for (const name of ENVIRONMENT) delete process.env[name];
  process.env.MERGESTORM_HOME = home;
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  await saveAccount("mark", { apiKey: "msk_live_mark1234rest", apiBase: API });
  return home;
}

export function teamServer(t: TestContext, server: Server): Call[] {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      route: String(url).slice(API.length),
      team: headers.get("x-mergestorm-team-id"),
      saved: headers.get("x-mergestorm-default-team-id"),
      json: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null,
    };
    calls.push(call);
    if (call.route === "/api/v1/teams") {
      const teams = server.teams === undefined ? [ACME, GLOBEX] : server.teams;
      return new Response(JSON.stringify(teams ? { teams } : { error: "not_found" }), { status: teams ? 200 : 404 });
    }
    const reply = server.answer(call);
    const workspace = reply.workspace === undefined ? (call.team ?? server.ownerOf?.(call) ?? call.saved ?? "personal") : reply.workspace;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: workspace ? { "x-mergestorm-workspace": workspace } : {} });
  };
  return calls;
}

const COLOR = /\u001b\[[0-9;]*m/g;

export async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  try {
    await run();
  } finally {
    console.log = log;
  }
  return lines.join("\n").replace(COLOR, "");
}
