// node --test shell/test/pip.test.mjs: picture in picture in the page (config/chromium-webapp/pip.js, #35): which
// video floats when the owner leaves an app with the gesture bar, which one a button floats, and that nothing here
// pauses a video (a hardware H.264 pause could wedge the display, KNOWN-ISSUES.md).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { pick, enter, exit, close } = require("../../config/chromium-webapp/pip.js");

const VW = 450, VH = 1005;
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
function video(o = {}) {
  const v = { paused: false, ended: false, muted: false, volume: 1, readyState: 4, videoWidth: 1280,
    disablePictureInPicture: false, attrs: new Set(), asked: 0, pausedBy: 0, ...o };
  v.removeAttribute = (n) => v.attrs.delete(n);
  v.requestPictureInPicture = () => { v.asked++; return Promise.resolve(); };
  v.pause = () => { v.pausedBy++; };
  return v;
}

test("auto (the gesture bar): a big video playing with sound", () => {
  const main = video();
  assert.equal(pick([{ v: main, rect: rect(0, 60, 450, 253) }], VW, VH, false), main);
});

test("auto floats nothing for muted previews, paused, ended, unloaded or small videos", () => {
  const r = rect(0, 60, 450, 253);
  for (const o of [{ muted: true }, { volume: 0 }, { paused: true }, { ended: true }, { readyState: 1 }, { videoWidth: 0 }]) {
    assert.equal(pick([{ v: video(o), rect: r }], VW, VH, false), null, JSON.stringify(o));
  }
  // the site's mini player at the bottom: under 40% of the width
  assert.equal(pick([{ v: video(), rect: rect(8, 900, 150, 84) }], VW, VH, false), null);
});

test("the biggest part on screen wins; one scrolled away loses", () => {
  const off = video(), seen = video();
  assert.equal(pick([{ v: off, rect: rect(0, -400, 450, 253) }, { v: seen, rect: rect(0, 300, 450, 200) }], VW, VH, false), seen);
});

test("manual (a button): the biggest video with a picture, paused or muted", () => {
  const paused = video({ paused: true, muted: true });
  assert.equal(pick([{ v: paused, rect: rect(0, 60, 450, 253) }], VW, VH, true), paused);
  assert.equal(pick([{ v: video({ videoWidth: 0 }), rect: rect(0, 60, 450, 253) }], VW, VH, true), null);
});

function doc(videos, extra = {}) {
  return { pictureInPictureEnabled: true, pictureInPictureElement: null, defaultView: { innerWidth: VW, innerHeight: VH },
    querySelectorAll: () => videos.map(({ v, rect: r }) => Object.assign(v, { getBoundingClientRect: () => r })),
    exited: 0, exitPictureInPicture() { this.exited++; return Promise.resolve(); }, ...extra };
}

test("enter asks the chosen video, lifting a site's disablePictureInPicture, and never pauses it", () => {
  const v = video({ disablePictureInPicture: true });
  v.attrs.add("disablepictureinpicture");
  assert.equal(enter(doc([{ v, rect: rect(0, 60, 450, 253) }]), { manual: false }), "asked");
  assert.equal(v.asked, 1);
  assert.equal(v.disablePictureInPicture, false);
  assert.equal(v.attrs.has("disablepictureinpicture"), false);
  assert.equal(v.pausedBy, 0);
});

test("enter does nothing when one floats already, nothing fits, or PiP is off", () => {
  const v = video();
  assert.equal(enter(doc([{ v, rect: rect(0, 60, 450, 253) }], { pictureInPictureElement: v })), "already");
  assert.equal(enter(doc([])), "none");
  assert.equal(enter(doc([{ v, rect: rect(0, 60, 450, 253) }], { pictureInPictureEnabled: false })), "unsupported");
  assert.equal(v.asked, 0);
});

test("exit puts the floating video back (still playing), and is harmless with none", () => {
  const v = video();
  const d = doc([], { pictureInPictureElement: v });
  assert.equal(exit(d), "exited");
  assert.equal(d.exited, 1);
  assert.equal(v.pausedBy, 0);
  assert.equal(exit(doc([])), "none");
});

test("close (the owner's X, #60) puts the video back into its page first, then pauses it there", async () => {
  const v = video();
  const order = [];
  const d = doc([], { pictureInPictureElement: v,
    exitPictureInPicture() { order.push("exit"); return Promise.resolve(); } });
  v.pause = () => { order.push("pause"); v.paused = true; };
  assert.equal(close(d), "closed");
  assert.deepEqual(order, ["exit"]);          // nothing paused while it still floats
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["exit", "pause"]);
  assert.equal(close(doc([])), "none");
});
