import assert from "node:assert/strict";
import { test } from "node:test";
import { patternFromRoot, patternMatcher } from "./file-pattern.js";

test("a pattern is read from the current folder and stays inside the worktree", () => {
  assert.equal(patternFromRoot("dist/**", ""), "dist/**");
  assert.equal(patternFromRoot("./dist/", "apps/web"), "apps/web/dist/**");
  assert.equal(patternFromRoot("../api/out.txt", "apps/web"), "apps/api/out.txt");
  assert.equal(patternFromRoot(".", ""), "**");
  assert.equal(patternFromRoot(".", "apps/web"), "apps/web/**");
  assert.equal(patternFromRoot("..", "apps/web"), "apps/**");
  assert.equal(patternFromRoot("dist/.", "apps/web"), "apps/web/dist/**");
  for (const pattern of ["", "/etc/passwd", "..", "../x", "a/../../x"]) assert.equal(patternFromRoot(pattern, ""), null, pattern);
});

test("stars stay in one folder, double stars cross folders, the rest is literal", () => {
  const cases: [string, string[], string[]][] = [
    ["*.txt", ["a.txt", ".b.txt"], ["d/a.txt", "a.txt.js"]],
    ["dist/**", ["dist/a", "dist/b/.c"], ["dist", "distant/a", "x/dist/a"]],
    ["**/*.xml", ["a.xml", "x/y/a.xml"], ["a.xmlx"]],
    ["a/**/b?.js", ["a/b1.js", "a/x/y/b2.js"], ["a/b.js", "ab1.js"]],
    ["app/[slug]/a+(1).png", ["app/[slug]/a+(1).png"], ["app/s/a+(1).png"]],
    ["literal/?.{png,jpg}", ["literal/😀.{png,jpg}"], ["literal/a.png", "literal/a.jpg"]],
    ["**/**/x", ["x", "a/b/x"], ["a/xx"]],
  ];
  for (const [pattern, yes, no] of cases) {
    const matches = patternMatcher(pattern);
    for (const file of yes) assert.equal(matches(file), true, `${pattern} should match ${file}`);
    for (const file of no) assert.equal(matches(file), false, `${pattern} should not match ${file}`);
  }
});
