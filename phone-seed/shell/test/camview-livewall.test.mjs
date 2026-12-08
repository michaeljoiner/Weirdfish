// #82 (2026-12-06): with a live wallpaper on, the Camera preview showed the wallpaper instead of the feed.
// phone-shell draws the camera under the home WebView, and the home page must paint nothing under the open Camera app
// (html.cam-view, app.js camView*). style.css hid #wall but not the live wallpaper's canvas, a sibling of #wall that
// keeps its last frame under an open app, so the canvas filled the Camera's transparent hole.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../ui/style.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const lw = readFileSync(new URL("../ui/livewall.js", import.meta.url), "utf8");
const app = readFileSync(new URL("../ui/app.js", import.meta.url), "utf8");

// every selector that an html.cam-view rule with visibility: hidden reaches
function camViewHidden() {
  const hidden = new Set();
  for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/visibility\s*:\s*hidden/.test(body)) continue;
    for (const s of sel.split(",").map((x) => x.trim())) {
      const m = s.match(/^html\.cam-view\s+#([\w-]+)$/);
      if (m) hidden.add(m[1]);
    }
  }
  return hidden;
}

test("the live wallpaper's canvas id is what livewall.js creates", () => {
  assert.match(lw, /cv\.id = "livewall"/);
});

test("the live wallpaper canvas is a sibling of #wall, so hiding #wall alone does not hide it", () => {
  assert.match(lw, /wall\.after\(cv\)/);
});

test("under the Camera viewfinder the home screen hides the live wallpaper as well as the still one", () => {
  const id = lw.match(/cv\.id = "([\w-]+)"/)[1];
  const hidden = camViewHidden();
  for (const want of ["wall", id, "pager", "bottom"]) {
    assert.ok(hidden.has(want), `html.cam-view #${want} { visibility: hidden } is missing (hidden: ${[...hidden].join(", ")})`);
  }
});

test("no inline visibility on the canvas can beat that rule", () => {
  const inline = lw.match(/cv\.style\.cssText = "([^"]*)"/)[1];
  assert.ok(!/visibility/.test(inline), inline);
});

test("the class the rule keys on is the one app.js sets for the Camera viewfinder", () => {
  assert.match(app, /classList\.add\("cam-view"\)/);
  assert.match(app, /classList\.remove\("cam-view"\)/);
});
