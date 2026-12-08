// #66: the eye on every password or PIN field (ui/pwfield.js). The 8.2 onboarding eye listened for click only, and
// WebKitGTK sends no click after the cancelled pointerdown, so it did nothing on the phone; the confirm box had none.
// node --test shell/test/pwfield.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { secretBox, wireEye, setShown } from "../ui/pwfield.js";

// ---- a small fake DOM: enough for pwfield.js ----
function fakeDoc() {
  const doc = { activeElement: null };
  doc.createElement = (tag) => {
    const attrs = {}, on = {};
    const node = {
      tagName: tag.toUpperCase(), ownerDocument: doc, children: [], parentNode: null, dataset: {}, className: "", disabled: false,
      _type: "text", value: "", selectionStart: 0, selectionEnd: 0, focusCount: 0,
      get type() { return this._type; },
      set type(v) { this._type = v; this.selectionStart = this.selectionEnd = 0; if (doc.activeElement === this && this.blurOnType) doc.activeElement = null; },
      classList: { add(c) { node.className = (node.className + " " + c).trim(); }, contains: (c) => node.className.split(" ").includes(c) },
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => (k in attrs ? attrs[k] : null), removeAttribute(k) { delete attrs[k]; },
      addEventListener(t, f) { (on[t] = on[t] || []).push(f); },
      dispatch(t, props = {}) {
        const e = { type: t, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, pointerId: 1, clientX: 10, clientY: 10, ...props };
        for (const f of on[t] || []) f(e);
        return e;
      },
      append(...kids) { for (const k of kids) { k.parentNode = node; node.children.push(k); } },
      replaceChild(n, o) { const i = node.children.indexOf(o); node.children[i] = n; n.parentNode = node; o.parentNode = null; },
      focus() { doc.activeElement = node; node.focusCount++; },
      setSelectionRange(s, e) { node.selectionStart = s; node.selectionEnd = e; },
    };
    return node;
  };
  return doc;
}
function field(doc, value = "hunter22") {
  const i = doc.createElement("input");
  i.type = "password"; i.value = value;
  return i;
}
const tap = (eye, at = {}) => { const d = eye.dispatch("pointerdown", at); eye.dispatch("pointerup", at); return d; };

test("a touch (pointerdown + pointerup, no click) shows and hides the field", () => {
  let t = 0;
  const doc = fakeDoc(), input = field(doc);
  const { eye } = secretBox(input, { now: () => t });
  const down = tap(eye);
  assert.equal(down.defaultPrevented, true, "pointerdown is cancelled so the field keeps focus");
  assert.equal(input.type, "text");
  assert.equal(eye.getAttribute("aria-pressed"), "true");
  assert.equal(eye.getAttribute("aria-label"), "Hide password");
  t += 450;                                    // a second tap, past the 400 ms dedupe
  tap(eye);
  assert.equal(input.type, "password");
  assert.equal(eye.getAttribute("aria-label"), "Show password");
});

test("one tap that also sends click toggles once", () => {
  let t = 1000;
  const doc = fakeDoc(), input = field(doc), eye = doc.createElement("button");
  wireEye(eye, input, { now: () => t });
  tap(eye); t += 5; eye.dispatch("click");
  assert.equal(input.type, "text", "pointerup and its click are one toggle");
  t += 500; eye.dispatch("click");
  assert.equal(input.type, "password", "a mouse or keyboard click alone works");
});

test("a drag off the eye is not a tap", () => {
  const doc = fakeDoc(), input = field(doc), eye = doc.createElement("button");
  wireEye(eye, input, { now: () => 0 });
  eye.dispatch("pointerdown", { clientX: 10, clientY: 10 });
  eye.dispatch("pointerup", { clientX: 60, clientY: 10 });
  assert.equal(input.type, "password");
  eye.dispatch("pointerdown"); eye.dispatch("pointercancel"); eye.dispatch("pointerup");
  assert.equal(input.type, "password");
});

test("focus, caret and selection stay through the toggle", () => {
  const doc = fakeDoc(), input = field(doc, "correct horse");
  input.blurOnType = true;                     // the worst case: the type change drops focus and resets the caret
  const { eye } = secretBox(input);
  input.focus(); input.setSelectionRange(4, 7);
  tap(eye);
  assert.equal(doc.activeElement, input);
  assert.deepEqual([input.selectionStart, input.selectionEnd], [4, 7]);
  assert.equal(eye.dispatch("mousedown").defaultPrevented, true, "mousedown is cancelled too");
});

test("an unfocused field is not focused by the eye", () => {
  const doc = fakeDoc(), input = field(doc);
  const { eye } = secretBox(input);
  tap(eye);
  assert.equal(input.focusCount, 0);
});

test("the box: the field moves into it, marked secret, with a labelled eye", () => {
  const doc = fakeDoc(), parent = doc.createElement("div"), input = field(doc);
  parent.append(input);
  const { box, eye } = secretBox(input, { className: "wl-field", what: "PIN" });
  assert.equal(parent.children[0], box, "the box takes the field's place");
  assert.deepEqual(box.children, [input, eye]);
  assert.match(box.className, /\bpw-field\b/); assert.match(box.className, /\bwl-field\b/);
  assert.equal(eye.className, "pw-eye"); assert.equal(eye.type, "button");
  assert.equal(eye.children[0].tagName, "I", "the glyph");
  assert.equal(eye.getAttribute("aria-label"), "Show PIN");
  assert.equal(input.getAttribute("data-phone-secret"), "1");
  assert.equal(input.getAttribute("autocomplete"), "off");
  assert.equal(input.getAttribute("autocorrect"), "off");
  assert.equal(input.getAttribute("spellcheck"), "false");
});

test("shown, autocomplete is off (phone-osk then never learns it); hidden again, it comes back", () => {
  const doc = fakeDoc(), input = field(doc);
  input.setAttribute("autocomplete", "new-password");
  setShown(input, true);
  assert.equal(input.getAttribute("autocomplete"), "off");
  setShown(input, false);
  assert.equal(input.getAttribute("autocomplete"), "new-password");
});

test("a disabled field (Wi-Fi joining) does not toggle", () => {
  const doc = fakeDoc(), input = field(doc), eye = doc.createElement("button");
  wireEye(eye, input, { now: () => 0 });
  input.disabled = true;
  tap(eye);
  assert.equal(input.type, "password");
});

// ---- every secret field in the shell's own UI uses the component ----
const ui = (f) => fs.readFileSync(new URL("../ui/" + f, import.meta.url), "utf8");

test("onboarding: both password boxes have their own working eye", () => {
  const w = ui("welcome.js");
  assert.match(w, /import \{ secretBox \} from "\.\/pwfield\.js"/);
  const sf = w.slice(w.indexOf("function secretField("), w.indexOf("\n}\n", w.indexOf("function secretField(")));
  assert.match(sf, /secretBox\(input/);
  assert.doesNotMatch(sf, /addEventListener\("click"/, "no click-only eye");
  const pw = w.slice(w.indexOf("  password(P) {"), w.indexOf("  hello(P) {"));
  assert.equal((pw.match(/secretField\(/g) || []).length, 2);
  assert.doesNotMatch(pw, /\.wl-eye"\)\.remove\(\)/, "the confirm box keeps its eye");
  assert.doesNotMatch(w, /\.wl-eye\b/, "the old eye is gone");
});

test("each settings password or PIN field goes through secretBox", () => {
  const s = ui("settings.js");
  assert.match(s, /line\.append\(p\.secret \? secretBox\(input\)\.box : input/, "agent sign-in prompt");
  assert.match(s, /line\.append\(secretBox\(input\)\.box, btn\("Connect"/, "Wi-Fi password");
  assert.match(ui("settings-wifi.js"), /secretBox\(pw\)\.box/, "hidden network");
  const a = ui("settings-accounts.js");
  assert.match(a, /f\.append\(url, user, secretBox\(pass\)\.box, name\)/, "add account");
  assert.match(a, /r2\.append\(secretBox\(pass\)\.box, set\)/, "new password");
  assert.match(ui("settings-mobile.js"), /control\.type === "password" \? secretBox\(control/, "SIM PIN, PUK, APN password");
  for (const f of ["settings.js", "settings-wifi.js", "settings-accounts.js", "settings-mobile.js"])
    assert.match(ui(f), /import \{ secretBox \} from "\.\/pwfield\.js"/, f);
});

test("no password input in ui/ is left without the component", () => {
  const files = fs.readdirSync(new URL("../ui/", import.meta.url)).filter((f) => f.endsWith(".js") && f !== "pwfield.js");
  const users = new Set(["welcome.js", "settings.js", "settings-wifi.js", "settings-accounts.js", "settings-mobile.js"]);
  for (const f of files) {
    const src = ui(f);
    if (/type(: |\s*=\s*)"password"|type: "password"/.test(src) || /\? "password" : "text"/.test(src)) assert.ok(users.has(f) && /secretBox/.test(src), f + " has a password field without the eye");
  }
});

test("the eye's look ships: CSS in passcode.css (every shell page links it) and both glyphs", () => {
  const css = ui("passcode.css");
  assert.match(css, /\.pw-eye \{[^}]*width: 44px; height: 44px;/, "a 44 px target");
  assert.match(css, /\.pw-eye i \{[^}]*mask: url\(keys\/eye\.png\)/);
  assert.match(css, /\.pw-eye\[aria-pressed="true"\] i \{[^}]*mask-image: url\(keys\/eye-off\.png\)/);
  for (const page of ["index.html", "lock.html", "confirm.html"]) assert.match(ui(page), /href="passcode\.css"/, page);
  for (const f of ["eye.png", "eye-off.png"]) {
    const png = fs.readFileSync(new URL("../ui/keys/" + f, import.meta.url));
    assert.ok(png.length > 200 && png.subarray(1, 4).toString() === "PNG", "ui/keys/" + f + " is a real PNG (8.2 shipped none, #31/#32)");
  }
});

test("a shown password is never offered to Copy or Cut", () => {
  const t = fs.readFileSync(new URL("../../theme/textsel.js", import.meta.url), "utf8");
  assert.match(t, /pw = el\.type === "password" \|\| el\.getAttribute\("data-phone-secret"\) === "1"/);
});
