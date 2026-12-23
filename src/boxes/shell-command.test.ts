import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { shellCommand } from "./shell-command.js";

test("one argument is a shell line, several are quoted words", () => {
  assert.equal(shellCommand(["npm test && echo ok"]), "npm test && echo ok");
  assert.equal(shellCommand(["CI=1", "npm", "test", "--", "--grep=a b"]), "CI=1 npm test -- '--grep=a b'");
  const words = ["it's", "", "$HOME", "a\nb", "*", "~", "\\"];
  assert.equal(execFileSync("sh", ["-c", shellCommand(["printf", "%s|", ...words])], { encoding: "utf8" }), words.map((word) => `${word}|`).join(""));
});
