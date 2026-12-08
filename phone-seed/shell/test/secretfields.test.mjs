// node shell/test/secretfields.test.mjs: a secret field's value never reaches the agent's screen read (board #139).
// theme/ui-walk.js (home screen and web apps) names it instead; agentuse.mjs tidy() drops any value a reader left on a
// password element. The Chromium walker (config/chromium-webapp/bg.js pageSnapshot) is checked in a real page by
// port/tools/harness/secret-fields.mjs.
import assert from "node:assert/strict";
import { isSecretField, controlText } from "../../theme/ui-walk.js";
import { tidy } from "../agentuse.mjs";

const el = (attrs = {}, props = {}) => ({ getAttribute: (k) => (k in attrs ? attrs[k] : null), ...props });

assert.equal(isSecretField(el({ type: "password" })), true);
assert.equal(isSecretField(el({}, { type: "password" })), true);
assert.equal(isSecretField(el({ type: "text", autocomplete: "one-time-code" })), true);
assert.equal(isSecretField(el({ autocomplete: "username current-password" })), true);
assert.equal(isSecretField(el({ autocomplete: "section-pay cc-number" })), true);
assert.equal(isSecretField(el({ autocomplete: "cc-csc" })), true);
assert.equal(isSecretField(el({ type: "text", autocomplete: "username" })), false);
assert.equal(isSecretField(el({ type: "search" })), false);

// the value of a secret field is never the text; its label, placeholder or "Password" is
assert.equal(controlText(el({ type: "password" }, { value: "hunter2", placeholder: "" })), "Password");
assert.equal(controlText(el({ type: "password", "aria-label": "Wi-Fi password" }, { value: "hunter2" })), "Wi-Fi password");
assert.equal(controlText(el({ type: "password" }, { value: "hunter2", placeholder: "Enter PIN" })), "Enter PIN");
assert.equal(controlText(el({ autocomplete: "one-time-code" }, { value: "482913", placeholder: "" })), "Password");
// an ordinary field still reads its value (search boxes, the URL a page shows)
assert.equal(controlText(el({ type: "text" }, { value: "coffee near me", placeholder: "Search" })), "coffee near me");
assert.equal(controlText(el({}, { value: "", placeholder: "" }), ["Sound", "Ring"]), "Sound Ring");

// a "show password" eye: the field seen once as type=password keeps its mark after it becomes type=text
const attrs = { type: "password", name: "pw1" };
const flip = { tagName: "INPUT", value: "hunter2", getAttribute: (k) => (k in attrs ? attrs[k] : null), setAttribute: (k, v) => { attrs[k] = v; } };
assert.equal(isSecretField(flip), true);
attrs.type = "text";
assert.equal(isSecretField(flip), true, "still secret after the eye");
assert.equal(controlText(flip), "Password");
// a text field named like a secret is one from the start (an eye already open, or a site that never used type=password)
const named = (a, v = "x") => ({ tagName: "INPUT", value: v, getAttribute: (k) => (k in a ? a[k] : null), setAttribute() {} });
for (const a of [{ type: "text", name: "password" }, { type: "text", id: "loginPassword" }, { type: "tel", name: "pin" }, { type: "text", "aria-label": "Card number" },
  { type: "text", placeholder: "Security code" }, { type: "text", name: "otp_code" }, { type: "text", id: "cvv" }, { type: "text", placeholder: "Verification code" }])
  assert.equal(isSecretField(named(a)), true, JSON.stringify(a));
for (const a of [{ type: "text", name: "username" }, { type: "email", id: "email" }, { type: "search", name: "pin" }, { type: "text", placeholder: "Search" },
  { type: "text", name: "spinner" }, { type: "text", name: "shipping_address" }])
  assert.equal(isSecretField(named(a)), false, JSON.stringify(a));
// a button is never a field: "Show password" stays its own label
assert.equal(isSecretField({ tagName: "BUTTON", getAttribute: (k) => (k === "aria-label" ? "Show password" : null) }), false);

// the backstop: whichever reader made it, a password element leaves tidy() without a value
const out = tidy([
  { role: "textbox", text: "Password", value: "hunter2", password: true, x: 10, y: 10, w: 300, h: 80, interactive: true, editable: true },
  { role: "password text", text: "", value: "hunter2", x: 10, y: 200, w: 300, h: 80, interactive: true, editable: true },
  { role: "textbox", text: "Search", value: "cats", x: 10, y: 400, w: 300, h: 80, interactive: true, editable: true },
]);
assert.equal(out.length, 3);
assert.ok(!("value" in out[0]) && out[0].password);
assert.ok(!("value" in out[1]) && out[1].password);
assert.equal(out[2].value, "cats");
assert.ok(!JSON.stringify(out).includes("hunter2"));
console.log("secretfields: ok");
