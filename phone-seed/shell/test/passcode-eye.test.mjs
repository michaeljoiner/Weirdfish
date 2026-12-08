// #66: the eye on the passcode pad (ui/passcode.js with pwfield.js's wireToggle): the lock screen, the SSH card, the
// lock-key change, confirm and sudo prompts and Settings > Security all draw this pad. A tap shows the typed characters
// in place of the dots; they go back to dots as soon as the entry empties (wrong code, right code, clear, destroy).
// node --test shell/test/passcode-eye.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

// ---- a fake DOM, enough for passcode.js ----
function node(tag) {
  const attrs = {}, on = {}, cls = new Set();
  const n = {
    tagName: tag.toUpperCase(), children: [], parentNode: null, _text: "", type: "", disabled: false, style: {}, offsetWidth: 1,
    get className() { return [...cls].join(" "); }, set className(v) { cls.clear(); for (const c of String(v).split(/\s+/)) if (c) cls.add(c); },
    classList: { add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), contains: (c) => cls.has(c),
      toggle: (c, f) => { const on2 = f === undefined ? !cls.has(c) : !!f; if (on2) cls.add(c); else cls.delete(c); return on2; } },
    get textContent() { return n.children.length ? n.children.map((k) => k.textContent).join("") : n._text; },
    set textContent(v) { for (const k of n.children) k.parentNode = null; n.children = []; n._text = String(v); },
    get lastChild() { return n.children[n.children.length - 1] || null; },
    get isConnected() { return true; },
    getClientRects: () => [1],
    setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => (k in attrs ? attrs[k] : null),
    addEventListener(t, f) { (on[t] = on[t] || []).push(f); }, removeEventListener() {},
    dispatch(t, props = {}) {
      const e = { type: t, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
        pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, ...props };
      for (const f of on[t] || []) f(e);
      return e;
    },
    append(...ks) { for (const k of ks) { if (typeof k === "string") { n._text += k; continue; } k.parentNode = n; n.children.push(k); } },
    prepend(...ks) { for (const k of ks.reverse()) { k.parentNode = n; n.children.unshift(k); } },
    remove() { if (n.parentNode) { const p = n.parentNode; p.children.splice(p.children.indexOf(n), 1); n.parentNode = null; } },
    querySelector(sel) { return all(n).find((k) => match(k, sel)) || null; },
    querySelectorAll(sel) { return all(n).filter((k) => match(k, sel)); },
  };
  return n;
}
const all = (n) => n.children.flatMap((k) => [k, ...all(k)]);
const match = (k, sel) => sel.split(",").some((s) => s.trim().split(".").filter(Boolean).every((c) => k.classList.contains(c)));
globalThis.document = { createElement: node, addEventListener() {}, removeEventListener() {} };

const { passcodeEntry } = await import("../ui/passcode.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let t0 = 0;
const press = (k) => { t0 += 1; k.dispatch("pointerdown", { pointerId: 100 + t0 }); k.dispatch("pointerup", { pointerId: 100 + t0 }); };
const tapEye = (eye) => { eye.dispatch("pointerdown", { pointerId: 9 }); eye.dispatch("pointerup", { pointerId: 9 }); };
const key = (pc, label) => pc.el.querySelectorAll("pc-key").find((k) => k.getAttribute("aria-label") === label);
const faces = (pc) => pc.el.querySelector("pc-dots").children.map((d) => d.textContent);

test("digits: the eye shows the typed digits, a wrong code hides them again", async () => {
  let got = null;
  const pc = passcodeEntry({ kind: "digits", len: 4, onSubmit: async (c) => { got = c; return "Wrong passcode"; } });
  const eye = pc.el.querySelector("pc-eye");
  assert.ok(eye, "the pad has an eye");
  assert.equal(eye.getAttribute("aria-label"), "Show passcode");
  assert.equal(pc.el.querySelector("pc-dots").getAttribute("data-phone-secret"), "1");
  tapEye(eye);
  assert.equal(eye.getAttribute("aria-pressed"), "false", "nothing typed: nothing to show");
  press(key(pc, "4")); press(key(pc, "2"));
  assert.deepEqual(faces(pc), ["", "", "", ""], "dots until the eye is tapped");
  await sleep(450);
  const down = eye.dispatch("pointerdown", { pointerId: 9 }); eye.dispatch("pointerup", { pointerId: 9 });
  assert.equal(down.defaultPrevented, true);
  assert.equal(eye.getAttribute("aria-pressed"), "true");
  assert.equal(eye.getAttribute("aria-label"), "Hide passcode");
  assert.deepEqual(faces(pc), ["4", "2", "", ""]);
  press(key(pc, "7"));
  assert.deepEqual(faces(pc), ["4", "2", "7", ""], "a digit typed while shown shows too");
  press(key(pc, "1"));
  await sleep(300);                                   // 90 ms to submit, 120 ms for the shake
  assert.equal(got, "4271");
  assert.deepEqual(faces(pc), ["", "", "", ""], "after a wrong code: dots again");
  assert.equal(eye.getAttribute("aria-pressed"), "false");
  press(key(pc, "5"));
  assert.deepEqual(faces(pc), ["", "", "", ""], "the next code starts hidden");
  pc.destroy();
});

test("a click alone (mouse, keyboard) toggles; a tap and its click toggle once", async () => {
  const pc = passcodeEntry({ kind: "digits", len: 6, onSubmit: async () => true });
  const eye = pc.el.querySelector("pc-eye");
  press(key(pc, "9"));
  tapEye(eye); eye.dispatch("click");
  assert.equal(eye.getAttribute("aria-pressed"), "true");
  await sleep(450);
  eye.dispatch("click");
  assert.equal(eye.getAttribute("aria-pressed"), "false");
  pc.destroy();
});

test("text: the characters show, a space as a visible mark, and destroy takes them out", async () => {
  const pc = passcodeEntry({ kind: "text", onSubmit: async () => true });
  const k = (ch) => pc.el.querySelectorAll("pc-k").find((x) => x.textContent === ch);
  press(k("a")); press(k("space")); press(k("b"));
  const eye = pc.el.querySelector("pc-eye");
  tapEye(eye);
  assert.deepEqual(faces(pc), ["a", "␣", "b"]);
  pc.destroy();
  assert.deepEqual(faces(pc), ["", "", ""], "no character left in the DOM");
});

test("clear() hides; reveal:false leaves the eye out", () => {
  const pc = passcodeEntry({ kind: "digits", len: 4, onSubmit: async () => true });
  press(key(pc, "3"));
  tapEye(pc.el.querySelector("pc-eye"));
  assert.deepEqual(faces(pc), ["3", "", "", ""]);
  pc.clear();
  assert.deepEqual(faces(pc), ["", "", "", ""]);
  assert.equal(pc.el.querySelector("pc-eye").getAttribute("aria-pressed"), "false");
  pc.destroy();
  const quiet = passcodeEntry({ kind: "digits", len: 4, reveal: false, onSubmit: async () => true });
  assert.equal(quiet.el.querySelector("pc-eye"), null);
  quiet.destroy();
});
