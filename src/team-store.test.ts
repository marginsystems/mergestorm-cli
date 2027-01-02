import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { forgetTeam, moveTeam, readSavedTeam, savedTeamsPath, saveTeam } from "./team-store.js";

function home(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(tmpdir(), "mg-teams-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const ACME = { id: "t1", name: "Acme" };

test("each login keeps its own team in a file only the user can read", async (t) => {
  const root = home(t);
  assert.equal(await readSavedTeam(root, "mark"), null);
  await saveTeam(root, "mark", ACME);
  await saveTeam(root, "work", { id: "t2", name: "Globex" });
  assert.deepEqual(await readSavedTeam(root, "mark"), ACME);
  assert.deepEqual(await readSavedTeam(root, "work"), { id: "t2", name: "Globex" });
  assert.equal(await readSavedTeam(root, "toString"), null);
  assert.equal(statSync(savedTeamsPath(root)).mode & 0o777, 0o600);
});

test("a renamed login keeps its team and a forgotten one has none", async (t) => {
  const root = home(t);
  await saveTeam(root, "msk_live_mark", ACME);
  await moveTeam(root, "msk_live_mark", "mark");
  assert.equal(await readSavedTeam(root, "msk_live_mark"), null);
  assert.deepEqual(await readSavedTeam(root, "mark"), ACME);
  await forgetTeam(root, "mark");
  assert.equal(await readSavedTeam(root, "mark"), null);
  await forgetTeam(root, "nobody");
  await moveTeam(root, "nobody", "mark");
  assert.equal(await readSavedTeam(root, "mark"), null);
});

test("a damaged file means no team is saved", async (t) => {
  const root = home(t);
  for (const text of ["", "{", "null", "[]", '{"teams":4}', '{"teams":{"mark":{"id":4,"name":"Acme"}}}']) {
    writeFileSync(savedTeamsPath(root), text);
    assert.equal(await readSavedTeam(root, "mark"), null, text);
  }
});
