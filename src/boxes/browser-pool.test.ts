import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxApiError, type Box, type BoxApi, type BoxRequest } from "./box-api.js";
import { acquirePreview, stagePreview } from "./browser-pool.js";
import type { BrowserQueueStatus, BrowserTurn } from "./browser-queue.js";

function fleet() {
  const hosts = new Map<string, Box>();
  const users = new Map<string, Set<string>>();
  const requests: string[] = [];
  const api = {
    browserTurn: async (): Promise<BrowserTurn> => {
      throw new BoxApiError("unknown route", { status: 405, code: "method_not_allowed" });
    },
    leaveBrowserQueue: async () => {},
    list: async () => [...hosts.values()],
    request: async (host: BoxRequest) => {
      assert.equal(host.machine, "nvidia");
      assert.equal(host.size, 2);
      requests.push(host.workspace_key);
      const current = hosts.get(host.workspace_key);
      if (current) return current;
      const id = host.label.slice(-1);
      const box: Box = { ...host, id, state: "running", end_reason: null, requested_at: "", waiting_for: null };
      hosts.set(host.workspace_key, box);
      users.set(id, new Set());
      return box;
    },
    get: async (id: string) => [...hosts.values()].find(host => host.id === id)!,
    reservePreview: async (id: string, key: string) => {
      const slots = users.get(id)!;
      if (slots.size === 3 && !slots.has(key)) throw new BoxApiError("full", { status: 409, code: "browser_pool_full" });
      slots.add(key);
    },
  };
  const acquire = (key: string, sleep: () => Promise<void> = async () => { throw new Error("unexpected wait"); }) =>
    acquirePreview(api, key, new AbortController().signal, () => {}, () => {}, { now: () => 0, sleep });
  return { api, hosts, users, requests, acquire };
}

function turn(position: number, revision: string): BrowserTurn {
  return {
    queue: {
      position, waiting: 2, connected_hosts: 1, starting_hosts: 1, capacity: 3, available: 0,
      max_capacity: 6, reason: position === 1 ? "machine_wait" : "turn",
    },
    revision,
  };
}

test("a queued client waits for its turn and releases the ticket immediately after reserving", async () => {
  const { api, requests } = fleet();
  const events: string[] = [];
  const updates: Array<BrowserQueueStatus | undefined> = [];
  let joined = "";
  const queue: Pick<BoxApi, "browserTurn" | "leaveBrowserQueue"> = {
    browserTurn: async (ticket, previous) => {
      if (!previous) {
        assert.match(ticket, /^[0-9a-f]{64}$/);
        assert.notEqual(ticket, "a".repeat(64));
        joined = ticket;
        events.push("joined");
        return turn(2, "one");
      }
      assert.equal(ticket, joined);
      assert.equal(previous.revision, "one");
      assert.equal(requests.length, 0);
      events.push("woken");
      return turn(1, "two");
    },
    leaveBrowserQueue: async ticket => {
      assert.equal(ticket, joined);
      events.push("left");
    },
  };
  const client = {
    ...api, ...queue,
    reservePreview: async () => { events.push("reserved"); },
  };
  const progress = (_line: string, status?: BrowserQueueStatus) => { updates.push(status); };
  const id = await acquirePreview(client, "a".repeat(64), new AbortController().signal, progress, () => {});
  assert.equal(id, "1");
  assert.deepEqual(events, ["joined", "woken", "reserved", "left"]);
  assert.deepEqual(updates, [turn(2, "one").queue, turn(1, "two").queue, undefined]);
  assert.equal(requests.length, 1);
});

test("a stopping host never delays a handoff on a healthy running host", async () => {
  const { acquire, hosts, requests } = fleet();
  for (const key of ["a", "b", "c", "d"]) await acquire(key);
  const [first, second] = [...hosts.values()];
  first.end_reason = "idle";
  requests.length = 0;
  assert.equal(await acquire("e"), second.id);
  assert.deepEqual(requests, [second.workspace_key]);
});

test("the queue head claims a newly freed slot while another host is pending without the polling delay", async () => {
  const { api, acquire, users, requests } = fleet();
  await Promise.all(["a", "b", "c"].map(key => acquire(key)));
  const client = {
    ...api,
    browserTurn: async (_ticket: string, previous?: BrowserTurn) => {
      if (previous) {
        assert.equal(requests.length, 5);
        assert.equal(previous.revision, "initial");
        users.get("1")!.delete("a");
      }
      return turn(1, previous ? "free" : "initial");
    },
    request: async (host: BoxRequest) => {
      const box = await api.request(host);
      if (box.id === "2") box.state = "waiting";
      return box;
    },
    get: async (id: string, wait: number) => {
      assert.equal(id, "2");
      assert.equal(wait, 0);
      return api.get(id);
    },
  };
  const clock = { now: () => 0, sleep: async () => { throw new Error("unexpected sleep"); } };
  const result = await acquirePreview(client, "d", new AbortController().signal, () => {}, () => {}, clock);
  assert.equal(result, "1");
  assert.deepEqual([...users.get("1")!], ["b", "c", "d"]);
  assert.equal(users.get("2")!.size, 0);
});

test("cancel during a long poll uses an independent signal to cancel only this ticket", async () => {
  const { api, requests } = fleet();
  const controller = new AbortController();
  let joined = "";
  let left = "";
  const client = {
    ...api,
    browserTurn: async (ticket: string, previous?: BrowserTurn) => {
      if (previous) {
        controller.abort(new Error("cancelled"));
        controller.signal.throwIfAborted();
      }
      joined = ticket;
      return turn(2, "queued");
    },
    leaveBrowserQueue: async (ticket: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      left = ticket;
    },
  };
  await assert.rejects(acquirePreview(client, "a", controller.signal, () => {}, () => {}), /cancelled/);
  assert.ok(joined);
  assert.equal(left, joined);
  assert.equal(requests.length, 0);
});

test("a lost join reuses its ticket, and an expired controller can reassign position before any request", async () => {
  const { api, requests } = fleet();
  const tickets: string[] = [];
  const client = {
    ...api,
    browserTurn: async (ticket: string, previous?: BrowserTurn) => {
      tickets.push(ticket);
      if (tickets.length === 1) throw new BoxApiError("lost", { status: 0 });
      if (!previous) return turn(2, "before");
      if (previous.revision === "before") return turn(2, "after");
      assert.equal(previous.revision, "after");
      assert.equal(requests.length, 0);
      return turn(1, "ready");
    },
  };
  await acquirePreview(client, "a", new AbortController().signal, () => {}, () => {}, { now: () => 0, sleep: async () => {} });
  assert.equal(tickets.length, 4);
  assert.equal(new Set(tickets).size, 1);
  assert.equal(requests.length, 1);
});

test("a missing route after a lost join cannot bypass the queue or strand its ticket", async () => {
  const { api, requests } = fleet();
  let joined = "";
  let left = "";
  const client = {
    ...api,
    browserTurn: async (ticket: string) => {
      if (joined) throw new BoxApiError("missing", { status: 404, code: "not_found" });
      joined = ticket;
      throw new BoxApiError("lost", { status: 0 });
    },
    leaveBrowserQueue: async (ticket: string) => { left = ticket; },
  };
  const clock = { now: () => 0, sleep: async () => {} };
  await assert.rejects(acquirePreview(client, "a", new AbortController().signal, () => {}, () => {}, clock), { code: "not_found" });
  assert.ok(joined);
  assert.equal(left, joined);
  assert.equal(requests.length, 0);
});

test("a queue error after joining cannot bypass another caller or hide an account refusal", async () => {
  for (const [status, code] of [[404, "not_found"], [405, "method_not_allowed"], [410, "browser_ticket_closed"], [403, "gpu_daily_limit"]] as const) {
    const { api, requests } = fleet();
    let left = false;
    const client = {
      ...api,
      browserTurn: async (_ticket: string, previous?: BrowserTurn) => {
        if (!previous) return turn(2, "first");
        throw new BoxApiError(code, { status, code });
      },
      leaveBrowserQueue: async () => { left = true; },
    };
    await assert.rejects(acquirePreview(client, "a", new AbortController().signal, () => {}, () => {}), { code });
    assert.equal(left, true);
    assert.equal(requests.length, 0);
  }
});

test("full queue retries stop at the retry deadline and release the ticket", async () => {
  const { api, requests } = fleet();
  let elapsed = 0;
  let left = false;
  const client = {
    ...api,
    browserTurn: async () => { throw new BoxApiError("full", { status: 429, code: "browser_queue_full" }); },
    leaveBrowserQueue: async () => { left = true; },
  };
  const clock = { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; } };
  await assert.rejects(acquirePreview(client, "a", new AbortController().signal, () => {}, () => {}, clock), { code: "browser_queue_full" });
  assert.ok(elapsed > 0 && elapsed <= 30_000);
  assert.equal(left, true);
  assert.equal(requests.length, 0);
});

test("six clients share two hosts and the seventh takes the next free slot", async () => {
  const { acquire, users, requests, hosts } = fleet();
  const assigned = await Promise.all(["a", "b", "c", "d", "e", "f"].map(key => acquire(key)));
  assert.deepEqual(assigned.sort(), ["1", "1", "1", "2", "2", "2"]);
  assert.equal(requests.length, 9);
  let waits = 0;
  const next = await acquire("g", async () => {
    assert.equal(++waits, 1);
    assert.equal(hosts.size, 2);
    assert.equal(users.get("1")!.size, 3);
    assert.equal(users.get("2")!.size, 3);
    users.get("1")!.delete("b");
  });
  assert.equal(next, "1");
  assert.equal(waits, 1);
  assert.equal(new Set(requests).size, 2);
  assert.deepEqual([...users.get("1")!], ["a", "c", "g"]);
  assert.deepEqual([...users.get("2")!], ["d", "e", "f"]);
});

test("a warm second host is reused after the first one is reclaimed", async () => {
  const { acquire, hosts, users, requests } = fleet();
  for (const key of ["a", "b", "c", "d"]) await acquire(key);
  hosts.delete(requests[0]);
  users.delete("1");
  assert.equal(await acquire("e"), "2");
  assert.equal(hosts.size, 1);
});

test("joining a waiting box renews its poll instead of filling another machine", async () => {
  const { acquire, api, hosts, requests } = fleet();
  const ask = api.request;
  const read = api.get;
  let polls = 0;
  api.request = async input => ({ ...await ask(input), state: "waiting" });
  api.get = async id => ({ ...await read(id), state: ++polls === 2 ? "running" : "waiting" });
  assert.equal(await acquire("a", async () => {}), "1");
  assert.equal(hosts.size, 1);
  assert.equal(polls, 2);
  assert.equal(new Set(requests).size, 1);
});

test("a cancelled reservation retains only the uncertain slot for cleanup", async () => {
  const { api, requests } = fleet();
  const controller = new AbortController();
  const ids: Array<string | undefined> = [];
  api.reservePreview = async () => {
    controller.abort(new Error("cancelled"));
    controller.signal.throwIfAborted();
  };
  await assert.rejects(acquirePreview(api, "a", controller.signal, () => {}, id => ids.push(id)), /cancelled/);
  assert.deepEqual(ids, ["1"]);
  assert.equal(requests.length, 1);
});

test("a full pool waits cancellably with no pending cleanup", async () => {
  const { api, acquire } = fleet();
  for (const key of ["a", "b", "c", "d", "e", "f"]) await acquire(key);
  const controller = new AbortController();
  let pending: string | undefined;
  await assert.rejects(acquirePreview(api, "g", controller.signal, () => controller.abort(), id => { pending = id; }), { name: "AbortError" });
  assert.equal(pending, undefined);
});

for (const [code, status] of [["box_stopping", 503], ["box_ended", 410], ["box_not_found", 404]] as const) {
  test(`a host reporting ${code} does not block the other host`, async () => {
    const { acquire, api, users } = fleet();
    const request = api.request;
    const reserve = api.reservePreview;
    api.request = async host => {
      if (host.label.endsWith("1") && code === "box_stopping") throw new BoxApiError(code, { status, code });
      return request(host);
    };
    api.reservePreview = async (id, key) => {
      if (id === "1") throw new BoxApiError(code, { status, code });
      return reserve(id, key);
    };
    assert.equal(await acquire("a"), "2");
    assert.deepEqual([...users.get("2")!], ["a"]);
  });
}

for (const initial of ["ended", "waiting"] as const) {
  test(`an ended host from a request in state ${initial} leaves the second host available`, async () => {
    const { acquire, api, users } = fleet();
    const request = api.request;
    const get = api.get;
    api.request = async host => {
      const box = await request(host);
      return box.id === "1" ? { ...box, state: initial, end_reason: initial === "ended" ? "lost" : null } : box;
    };
    api.get = async id => ({ ...await get(id), state: "ended", end_reason: "max_age" });
    assert.equal(await acquire("a"), "2");
    assert.equal(users.get("1")!.size, 0);
    assert.deepEqual([...users.get("2")!], ["a"]);
  });
}

test("a daily limit observed during a poll stops acquisition across both hosts", async () => {
  const { acquire, api, requests } = fleet();
  const request = api.request;
  const get = api.get;
  api.request = async host => ({ ...await request(host), state: "waiting" });
  api.get = async id => ({ ...await get(id), state: "ended", end_reason: "gpu_daily_limit" });
  await assert.rejects(acquire("a"), { code: "gpu_daily_limit" });
  assert.equal(requests.length, 1);
});

test("a preview over the transfer limit is refused with its own text, one at the limit is kept", async () => {
  const api: Pick<BoxApi, "preview"> = {
    preview: async function* () {
      yield Buffer.alloc(6);
      yield Buffer.alloc(6);
    },
  };
  const { signal } = new AbortController();
  await assert.rejects(stagePreview(api, "b", "dist", signal, 11), /^Error: Compressed preview exceeds 510 MiB$/);
  const file = await stagePreview(api, "b", "dist", signal, 12);
  assert.equal((await file.stat()).size, 12);
  await file.close();
});
