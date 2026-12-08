// Settings > About > AI features and the data ledger (passcode lane, boards #42 and #43; shell/ai.mjs). The promise on
// About, one switch per cloud AI feature, what runs on the phone only, and the ledger of what went to a cloud model,
// when and why (GET /api/ai, /api/ai/ledger; the `ai` and `ai-ledger` events while a page is open). Called once by
// settings.js with its builders; the Assistant page links to the ledger too.

const CSS = `
.ai-row { display: flex; flex-direction: column; gap: calc(2px * var(--u)); padding: calc(10px * var(--u)) calc(16px * var(--u)); }
.ai-row + .ai-row { border-top: 1px solid var(--border); }
.ai-row .ai-what { font-size: calc(15px * var(--t)); overflow-wrap: anywhere; }
.ai-row .ai-sub { font-size: calc(13px * var(--t)); color: var(--text-dim); overflow-wrap: anywhere; }
.ai-text { font-size: calc(14px * var(--t)); color: var(--text-dim); line-height: 1.45; padding: calc(12px * var(--u)) calc(16px * var(--u)); }
.ai-text + .ai-text { padding-top: 0; }
.ai-sw .grow span.dim { -webkit-line-clamp: unset; }   /* the whole explanation: it is what the switch decides */
`;

import { phoneName } from "/theme/name.js";
import { time as fmtTime } from "./timefmt.js";   // 12 or 24-hour (#150)
// Agents is the app (#259); voice takes the assistant's name (#122: "Agent" unless the owner renamed it; theme/name.js)
const features = () => [
  ["agents", "Agents", "Chat and voice tasks. Your message goes to the agent you picked, and it can read files in ~/phone."],
  ["assistant", phoneName() + " by voice", "Questions the phone can't answer itself go to OpenCode Go. Timers, alarms and apps work without it."],
  ["phoneUse", "Phone use by AI", "Agents can read your screen, take screenshots, tap and type, only while you have a task running."],
  ["context", "Context with voice questions", "Your town, battery, network and open apps go with each question. When off, only the time does."],
];
const LOCAL = [
  ["Wake word", "Listens for the phrase and keeps nothing"],
  ["Speech to text and dictation", "Your voice is turned into text on the phone; only the text of a question goes on"],
  ["Spoken replies", "The spoken replies are made on the phone"],
  ["Keyboard suggestions", "Learned and kept on the phone"],
  ["Live Text in Photos", "Reads text in your pictures on the phone"],
  ["Translate", "Downloads language packs once, then translates on the phone"],
];

export function aiPage(h) {
  const { makePage, group, cards, row, btn, toggle, navRow, el, api, toast, haptic } = h;
  if (!document.getElementById("ai-css")) { const s = el("style"); s.id = "ai-css"; s.textContent = CSS; document.head.append(s); }
  const time = (t) => fmtTime(new Date(t));
  const day = (t) => {
    const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    return diff <= 0 ? "Today" : diff === 1 ? "Yesterday" : d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  };
  // settings.js's own nav row (its chevron), with a second line
  const navButton = (label, sub, id, value) => {
    const r = navRow(label, value, id);
    const g = r.querySelector(".grow");
    if (sub && g) g.append(el("span", "dim", sub));
    return r;
  };
  const sinceText = (t) => { const d = day(t); return "Since " + (d === "Today" || d === "Yesterday" ? d.toLowerCase() : d); };
  let labels = {};
  for (const [k, n] of features()) labels[k] = n;

  // ---------- About: the promise ----------
  const promise = cards.aboutAi;
  if (promise) {
    promise.append(
      el("div", "ai-text", "This phone shows no ads and doesn't track you. Its own software sends no usage data, analytics or crash reports anywhere."),
      el("div", "ai-text", "AI features send something only when you use them, and only to the service you picked. Each send is listed in the data ledger, kept on this phone."),
      el("div", "ai-text", "Weather and Wi-Fi location ask public services (Open-Meteo and BeaconDB) without an account. Agent apps you sign in to also follow their makers' privacy policies; the phone turns off Claude Code's usage and error reporting."),
      navButton("AI features", "Choose what may use a cloud model", "ai"),
      navButton("Data ledger", "What went to a cloud model, when and why", "ailedger"),
    );
  }

  // ---------- AI features ----------
  async function loadFeatures() {
    let a;
    try { a = await api("/api/ai"); } catch (e) { cards.aiCloud.textContent = ""; cards.aiCloud.append(row("AI settings unavailable")); return; }
    labels = a.labels || labels;
    renderFeatures(a);
  }
  function renderFeatures(a) {
    const card = cards.aiCloud;
    card.textContent = "";
    for (const [k, name, sub] of features()) {
      const r = row(name, toggle(a.features[k] !== false, async (v) => {
        try {
          const res = await api("/api/ai", { [k]: v });
          if (!res || res.ok === false) throw new Error(res && res.error);
          toast(name + (v ? " on" : " off"));
        } catch (e) { toast("Could not change " + name.toLowerCase()); loadFeatures(); }
      }), sub);
      r.classList.add("ai-sw");
      card.append(r);
    }
    card.append(el("div", "ai-text", "Where it goes: Claude Code to Anthropic, Codex to OpenAI, OpenCode Go and " + phoneName() + " by voice to opencode.ai, Antigravity to Google."));
    const n = a.ledger ? a.ledger.count : 0;
    cards.aiLedgerLink.textContent = "";
    cards.aiLedgerLink.append(navButton("Data ledger", n ? sinceText(a.ledger.since) : "Nothing sent yet", "ailedger", n ? String(n) : null));
  }
  const fp = makePage("ai", "AI features", loadFeatures);
  group("aiCloud", "In the cloud", fp.body);
  group("aiLedgerLink", "", fp.body);
  group("aiLocal", "On this phone only", fp.body);
  for (const [name, sub] of LOCAL) cards.aiLocal.append(row(name, "On phone", sub));

  // ---------- Data ledger ----------
  function renderLedger(items) {
    ledgerHost.textContent = "";
    const list = items || [];
    const box = (label) => { const g = el("div", "st-group"); g.append(el("div", "st-label", label)); const c = el("div", "st-card"); g.append(c); ledgerHost.append(g); return c; };
    if (!list.length) { box("Sent to cloud models").append(row("Nothing has been sent to a cloud model yet")); return; }
    let lastDay = "", card = null;
    for (const e of list.slice(0, 200)) {
      const d = day(e.t);
      if (d !== lastDay) { lastDay = d; card = box(d); }
      const r = el("div", "ai-row");
      r.append(el("span", "ai-what", e.what), el("span", "ai-sub", time(e.t) + ", " + (labels[e.feature] || e.feature) + (e.service ? ", to " + e.service : "") + (e.why ? ". " + e.why : "")));
      card.append(r);
    }
  }
  async function loadLedger() {
    let l;
    try { l = await api("/api/ai/ledger"); } catch (e) { ledgerHost.textContent = ""; ledgerHost.append(row("The ledger is unavailable")); return; }
    renderLedger(l.items);
  }
  const lp = makePage("ailedger", "Data ledger", loadLedger);
  group("aiLedgerAbout", "", lp.body);
  cards.aiLedgerAbout.append(el("div", "ai-text", "Everything this phone handed to a cloud model: your messages to agents, questions you asked by voice, and phone data an agent's tools read (notifications, notes, location, the screen). The services receive more than this list can show, such as files an agent opens in ~/phone."));
  const ledgerHost = el("div");
  lp.body.append(ledgerHost);
  group("aiLedgerKeep", "", lp.body);
  const clear = btn("Clear", "link", async () => {
    try { await api("/api/ai/ledger/clear", {}); haptic("click"); loadLedger(); } catch (e) { toast("Could not clear the ledger"); }
  });
  cards.aiLedgerKeep.append(row("Ledger", clear, "Kept on this phone only, the last 500 sends"));

  // Live while a page is open: {type:"ai"} after a switch changes, {type:"ai-ledger"} for each send.
  const isOpen = (pg) => pg.el && pg.el.classList.contains("open");
  window.addEventListener("phone-event", (e) => {
    const ev = e.detail;
    if (!ev) return;
    if (ev.type === "ai" && isOpen(fp)) loadFeatures();
    if (ev.type === "ai-ledger") { if (isOpen(lp)) loadLedger(); if (isOpen(fp)) loadFeatures(); }
  });
  return { loadFeatures, loadLedger };
}
