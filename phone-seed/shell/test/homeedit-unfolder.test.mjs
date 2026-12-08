// #146: Remove folder puts the folder's apps in its cell and the cells after it, in the folder's order, running on to the
// next page; the icons that were after the folder come after them. node --test shell/test/homeedit-unfolder.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import * as HM from "../ui/homeedit.js";

const model = (pages, apps) => {
  const s = HM.empty(); s.cap = s.cap0 = 4; s.pages = pages;
  s.folders.set("F", { id: "F", name: "F", apps });
  return s;
};

test("apps past the page's end keep the folder's order", () => {
  const s = model([["a", "b", "folder:F", "c"], ["d", null, null, null]], ["x1", "x2", "x3", "x4"]);
  HM.unfolder(s, "F");
  assert.deepEqual(s.pages, [["a", "b", "x1", "x2"], ["x3", "x4", "c", "d"]]);
});

test("a folder that fits stays on its page", () => {
  const s = model([["a", "folder:F", null, null]], ["x1", "x2"]);
  HM.unfolder(s, "F");
  assert.deepEqual(s.pages, [["a", "x1", "x2", null]]);
});
