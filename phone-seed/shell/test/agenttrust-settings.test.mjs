// Board #89: "While an agent works" (settings-agenttrust.js, #86) is on Settings > Agents and in the Agents app's
// sheet as well as in Settings > Privacy. Same card in both pages; default stays "Don't ask".
// node --test shell/test/agenttrust-settings.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { agentTrustCard, summary } from "../ui/settings-agenttrust.js";

const ui = (f) => fs.readFileSync(new URL("../ui/" + f, import.meta.url), "utf8");

test("the same card is used on the Agents page and in Privacy", () => {
  const settings = ui("settings.js"), priv = ui("settings-privacy.js");
  assert.match(settings, /import \{ agentTrustCard \} from "\.\/settings-agenttrust\.js"/);
  assert.match(settings, /group\("agentsTrust", "While an agent works", p\.body\)/);
  assert.match(settings, /agentTrustCard\(\{ row, toggle, note, el \}, cards\.agentsTrust\)/);
  assert.match(settings, /if \(trustCard\) trustCard\.load\(\)/, "loaded with the Agents page");
  assert.match(priv, /agentTrustCard\(h, cards\.privacyAgents\)/, "still in Privacy");
});

test("the Agents app's sheet links to it, and search finds it", () => {
  assert.match(ui("chat.js"), /\/api\/privacy\/agent-trust/);
  assert.match(ui("settings-index.js"), /\["agents","Don't ask while an agent is working","While an agent works","switch","agentsTrust"\]/);
});

// a minimal DOM: elements with children and text
const mk = (tag) => ({ tag, kids: [], text: "", append(...k) { this.kids.push(...k); }, set textContent(v) { this.text = v; if (v === "") this.kids = []; }, get textContent() { return this.text; } });
const flat = (n) => [n.text, ...n.kids.flatMap((k) => (typeof k === "string" ? [k] : flat(k)))];

test("the card draws the default: Don't ask on, categories shown", async () => {
  const state = { ok: true, mode: "unlocked", cats: { apps: true, messages: true, assistant: false }, graceLeftMs: 0 };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => state });
  const rows = [];
  const h = {
    el: (t, c, txt) => { const e = mk(t); e.text = txt || ""; return e; },
    row: (title, ctl, sub) => { const r = mk("row"); r.title = title; r.sub = sub; r.ctl = ctl; rows.push(r); return r; },
    toggle: (on) => ({ on }),
    note: () => {},
  };
  const card = mk("card");
  await agentTrustCard(h, card).load();
  assert.equal(summary(state), "Don't ask");
  assert.equal(rows[0].title, "Don't ask while an agent is working");
  assert.equal(rows[0].ctl.on, true);
  assert.deepEqual(rows.slice(1).map((r) => r.ctl.on), [true, true, false]);
});
