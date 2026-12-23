import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { gitText, runGit, splitNul } from "./git-run.js";

test("runGit returns the output, takes input and names the failed command", async () => {
  assert.match(await gitText(["--version"], { cwd: tmpdir() }), /^git version/);
  const id = await gitText(["hash-object", "--stdin"], { cwd: tmpdir(), input: "hello\n" });
  assert.equal(id, "ce013625030ba8dba906f756967f9e9ca394464a");
  await assert.rejects(runGit(["-c", "a.b=c", "cat-file", "-e", "nope"], { cwd: tmpdir() }), /git cat-file failed: /);
});

test("splitNul drops the empty last field", () => {
  assert.deepEqual(splitNul(Buffer.from("a b\0c\n\0")), ["a b", "c\n"]);
});
