import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchPattern, isHidden, patternFromRoot, patternMatcher } from "./file-pattern.js";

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

test("a pattern that starts with a wildcard leaves hidden names out below its folder, unless it names one", () => {
  const broad: [string, string, string, number][] = [
    ["**", "", "**", 0],
    [".", "", "**", 0],
    ["./", "", "**", 0],
    ["dist/..", "", "**", 0],
    ["*.md", "", "*.md", 0],
    ["?rc", "", "?rc", 0],
    ["*/dist/**", "", "*/dist/**", 0],
    ["*/", "", "*/**", 0],
    ["*/.", "", "*/**", 0],
    ["a/../**", "", "**", 0],
    ["**", "apps/web", "apps/web/**", 2],
    ["./*", "apps/web", "apps/web/*", 2],
    ["../**", "apps/web", "apps/**", 1],
    ["..", "apps/web", "apps/**", 1],
    ["../../*/x", "apps/web", "*/x", 0],
    ["**", ".storybook", ".storybook/**", 1],
  ];
  for (const [typed, prefix, fromRoot, hiddenFrom] of broad) assert.deepEqual(fetchPattern(typed, prefix), { fromRoot, hiddenFrom }, `${typed} in ${prefix}`);
  for (const typed of ["dist/**", "dist*/**", "packages/*/dist/**", ".github/**", ".mcp.json", ".*", "**/.vite/*", "*/.next/**", "test-results/.last-run.json"]) {
    assert.deepEqual(fetchPattern(typed, ""), { fromRoot: typed, hiddenFrom: null }, typed);
  }
  for (const typed of ["../api/**", "../api/*.txt"]) assert.equal(fetchPattern(typed, "apps/web")?.hiddenFrom, null, typed);
  assert.equal(fetchPattern("../**", ""), null);
});

test("a path is hidden when a name below the given folder starts with a dot", () => {
  const cases: [string, number, boolean][] = [
    [".mcp.json", 0, true],
    ["a/.b/c", 0, true],
    ["a/b.c", 0, false],
    [".storybook/main.ts", 1, false],
    [".storybook/.cache/a", 1, true],
  ];
  for (const [filePath, from, hidden] of cases) assert.equal(isHidden(filePath, from), hidden, filePath);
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
