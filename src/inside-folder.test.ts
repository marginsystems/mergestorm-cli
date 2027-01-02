import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { isInsideFolder } from "./inside-folder.js";

test("on Windows another drive and a network share are outside the folder", () => {
  for (const target of ["D:\\client", "D:\\work\\client", "\\\\server\\share\\client", "C:\\", "C:\\other", "C:\\work-old"]) {
    assert.equal(isInsideFolder("C:\\work", target, path.win32), false, target);
  }
  for (const target of ["C:\\work", "c:\\Work\\client", "C:\\work\\..client"]) {
    assert.equal(isInsideFolder("C:\\work", target, path.win32), true, target);
  }
});

test("the folder itself and everything below it are inside, its siblings and parents are not", () => {
  for (const target of ["/work", "/work/client/src", "/work/..client"]) assert.equal(isInsideFolder("/work", target, path.posix), true, target);
  for (const target of ["/", "/other", "/work-old"]) assert.equal(isInsideFolder("/work", target, path.posix), false, target);
});
