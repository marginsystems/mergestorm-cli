import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxApiError, type Box, type BoxRequest } from "./box-api.js";
import { acquirePreview } from "./browser-pool.js";

function fleet() {
  const hosts = new Map<string, Box>();
  const users = new Map<string, Set<string>>();
  const requests: string[] = [];
  const api = {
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
