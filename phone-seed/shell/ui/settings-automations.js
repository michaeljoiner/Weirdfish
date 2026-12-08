// Settings > Automations (passcode lane, board #63, issue #1004; engine shell/automations.mjs, docs/SECURITY.md
// "Automations"). The list with each automation's plain sentence and state, Turn on (Confirm it's you on the server),
// Turn off, Run now, Undo last run, Edit, Delete; suggestions that open the builder filled in; the history. The
// builder writes nothing itself: Save sends the file to POST /api/automations/save, which commits it in ~/phone and
// asks for the confirm. Called once by settings.js with its builders (and push/pop for the builder page).
// No SVG (owner's rule). Values are picked as docs/APP-DESIGN.md "Picking a value" says: up to four short options in a
// segmented control, more in a value row that opens the choice sheet (choice.js); the day circles are a multi-select.

import { choiceRow, choiceSheet } from "./choice.js";
import { time as fmtTime } from "./timefmt.js";   // 12 or 24-hour (#150)

const CSS = `
.au-item { padding: calc(12px * var(--u)) calc(16px * var(--u)); border-top: 1px solid var(--border); }
.au-item:first-child { border-top: 0; }
.au-top { display: flex; align-items: center; gap: calc(10px * var(--u)); }
.au-top b { flex: 1; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.au-pill { flex: none; font-size: calc(12px * var(--t)); font-weight: 600; padding: 2px 9px; border-radius: var(--radius-pill); background: var(--surface-2, var(--border)); color: var(--text-dim); }
.au-pill.on { background: var(--accent); color: var(--accent-text); }
.au-pill.wait { background: color-mix(in srgb, var(--warning, #c98a1b) 24%, transparent); color: var(--text); }
.au-pill.bad { background: color-mix(in srgb, var(--danger) 22%, transparent); color: var(--text); }
.au-say { margin-top: calc(4px * var(--u)); font-size: calc(14px * var(--t)); color: var(--text-dim); line-height: 1.4; }
.au-say.err { color: var(--danger); }
.au-meta { margin-top: calc(4px * var(--u)); font-size: calc(12.5px * var(--t)); color: var(--text-dim); }
.au-btns { display: flex; flex-wrap: wrap; gap: 8px; margin-top: calc(10px * var(--u)); }
.au-chips { display: flex; flex-wrap: wrap; gap: 8px; padding: calc(10px * var(--u)) calc(16px * var(--u)); }
.au-chips button { min-height: 44px; padding: 0 14px; border-radius: var(--radius-pill); background: var(--surface-2, var(--border)); font-weight: 600; font-size: calc(14px * var(--t)); color: var(--text); }
.au-chips button.on { background: var(--accent); color: var(--accent-text); }
.au-chips.days button { min-width: 44px; padding: 0 10px; }
.au-field { display: flex; align-items: center; gap: 10px; padding: calc(8px * var(--u)) calc(16px * var(--u)); }
.au-field > span { flex: none; min-width: calc(70px * var(--u)); color: var(--text-dim); font-size: calc(14px * var(--t)); }
.au-field .st-input { padding: 0 calc(12px * var(--u)); }
.au-step { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; min-height: calc(52px * var(--u)); padding: calc(6px * var(--u)) calc(8px * var(--u)) calc(6px * var(--u)) calc(16px * var(--u)); border-top: 1px solid var(--border); }
.au-step:first-child { border-top: 0; }
.au-step > span:first-child { flex: 1; min-width: calc(110px * var(--u)); }
.au-step input[type=range] { flex: 1.2; min-width: calc(90px * var(--u)); accent-color: var(--accent); }
.au-step .st-input { flex: 1.2; min-width: calc(110px * var(--u)); padding: 0 calc(10px * var(--u)); }
.au-step .au-chips { padding: 4px 0; flex-basis: 100%; }
.au-step .au-x { flex: none; width: 44px; height: 44px; border-radius: 50%; color: var(--text-dim); font-size: calc(20px * var(--t)); }
.au-step .au-v { flex: none; width: 3.2em; text-align: right; font-variant-numeric: tabular-nums; color: var(--text-dim); }
.au-preview { padding: calc(12px * var(--u)) calc(16px * var(--u)); font-size: calc(14.5px * var(--t)); line-height: 1.45; }
.au-preview.err { color: var(--danger); }
.au-save { display: flex; gap: 10px; padding: calc(4px * var(--u)) calc(16px * var(--u)) calc(16px * var(--u)); }
.au-save .st-btn { flex: 1; height: 46px; }
.au-log { display: flex; gap: 10px; padding: calc(8px * var(--u)) calc(16px * var(--u)); border-top: 1px solid var(--border); font-size: calc(14px * var(--t)); }
.au-log:first-child { border-top: 0; }
.au-log time { flex: none; width: 5.6em; color: var(--text-dim); font-variant-numeric: tabular-nums; }
.au-step .au-seg { flex-basis: 100%; margin-bottom: 4px; }
.au-add .grow { text-align: left; }
.au-note { padding: calc(12px * var(--u)) calc(16px * var(--u)); font-size: calc(13.5px * var(--t)); color: var(--text-dim); line-height: 1.45; }
`;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LETTER = ["S", "M", "T", "W", "T", "F", "S"];
const DAY_NAME = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const STATUS = { on: ["On", "on"], "needs approval": ["Needs your OK", "wait"], changed: ["Changed, needs your OK", "wait"], off: ["Off", ""], invalid: ["Not valid", "bad"] };
const KINDS = [["time", "Time"], ["charger", "Charger"], ["wifi", "Wi-Fi"], ["bluetooth", "Bluetooth"], ["battery", "Battery low"], ["unlock", "Unlock"], ["lock", "Lock"], ["alarm", "Alarm stopped"]];
// Actions the builder offers, in this order: [name, label, control, default value].
const ACTS = [
  ["dnd", "Do Not Disturb", "bool", true], ["wifi", "Wi-Fi", "bool", false], ["bluetooth", "Bluetooth", "bool", false],
  ["brightness", "Brightness", "pct", 40], ["volume", "Volume", "pct", 30], ["mute", "Mute", "bool", true],
  ["flashlight", "Flashlight", "bool", false], ["nightlight", "Night Light", "bool", true], ["saver", "Battery Saver", "bool", true],
  ["dark", "Dark mode", "bool", true], ["autoRotate", "Auto-rotate", "bool", false], ["notify", "Notification", "text", ""],
  ["media", "Music", "pick", "pause"], ["open", "Open app", "app", ""], ["wait", "Wait (seconds)", "num", 10],
];
const ACT = Object.fromEntries(ACTS.map((a) => [a[0], a]));
const SUGGEST = [
  { label: "Bedtime", say: "At 22:30: Do Not Disturb on, brightness 20%. Put back at 07:00.", spec: { name: "Bedtime", when: { time: "22:30" }, do: [{ dnd: true }, { brightness: 20 }], until: { time: "07:00" } } },
  { label: "Quiet while charging at night", say: "On the charger between 21:00 and 07:00: Do Not Disturb on until unplugged.", spec: { name: "Quiet while charging", when: { charger: "plugged" }, if: { between: ["21:00", "07:00"] }, do: [{ dnd: true }], until: { charger: "unplugged" } } },
  { label: "Battery Saver at 20%", say: "When the battery drops below 20%: Battery Saver on.", spec: { name: "Battery Saver at 20%", when: { battery: 20 }, do: [{ saver: true }] } },
  { label: "Music in the car", say: "When your car's Bluetooth connects: play music at 60% volume.", spec: { name: "Music in the car", when: { bluetooth: "", state: "connected" }, do: [{ media: "play" }, { volume: 60 }] } },
];

export function automationsPage(h) {
  const { makePage, group, cards, row, btn, toggle, el, api, toast, haptic, sums, push, pop } = h;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);

  // ---------- the list ----------
  const p = makePage("automations", "Automations", load);
  group("auList", "", p.body);
  group("auSuggest", "Suggestions", p.body);
  group("auLog", "History", p.body);
  group("auAbout", "", p.body);
  let data = { items: [], log: [] };

  const call = async (path, body) => { try { return await api(path, body); } catch (e) { return { ok: false, error: String(e.message || e) }; } };
  const clock = (ms) => {
    const d = new Date(ms), today = new Date().toDateString() === d.toDateString();
    return (today ? "" : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " ") + fmtTime(d);
  };
  const nameOf = (id) => { const it = data.items.find((x) => x.id === id); return it ? it.name : id; };
  const refused = (r, what) => {
    if (r.code === "unavailable") toast("Confirm it's you is not set up on this phone yet");
    else if (r.code === "cancelled" || r.code === "not-confirmed") toast("Not turned on");
    else if (r.code === "no-passcode") toast("Set a passcode first (Settings, Security)");
    else toast("Could not " + what + (r.error ? ": " + String(r.error).slice(0, 60) : ""));
  };

  function render() {
    const on = data.items.filter((x) => x.status === "on").length;
    if (sums.automations) sums.automations.textContent = data.items.length ? on + " on" : "";
    const list = cards.auList;
    list.textContent = "";
    if (!data.items.length) list.append(row("No automations yet", null, "Pick a suggestion below or make your own. An agent can also write one for you; it stays off until you turn it on here."));
    for (const it of data.items) {
      const box = el("div", "au-item");
      box.dataset.id = it.id;
      const top = el("div", "au-top");
      const [word, cls] = STATUS[it.status] || [it.status, ""];
      top.append(el("b", "", it.name), el("span", "au-pill " + cls, word));
      box.append(top);
      if (it.description) box.append(el("div", "au-say", it.description));
      if (it.errors) box.append(el("div", "au-say err", it.errors.slice(0, 3).join(". ")));
      if (it.lastRun) box.append(el("div", "au-meta", "Last ran " + clock(it.lastRun)));
      const b = el("div", "au-btns");
      if (["needs approval", "changed", "off"].includes(it.status)) b.append(btn("Turn on", "primary", () => approve(it)));
      if (it.status === "on") b.append(btn("Run now", "", () => runNow(it)), btn("Turn off", "", () => turnOff(it)));
      if (it.canUndo) b.append(btn("Undo last run", "", () => undo(it)));
      if (it.spec) b.append(btn("Edit", "", () => edit(it.id, it.spec)));
      b.append(btn("Delete", "", () => del(it)));
      box.append(b);
      list.append(box);
    }
    const sg = cards.auSuggest;
    sg.textContent = "";
    for (const sug of SUGGEST) sg.append(row(sug.label, btn("Add", "", () => edit(null, JSON.parse(JSON.stringify(sug.spec)))), sug.say));
    sg.append(row("New automation", btn("Make", "primary", () => edit(null, null)), "Pick when, what and whether to put it back"));

    const lg = cards.auLog;
    lg.textContent = "";
    const entries = (data.log || []).slice(0, 12);
    if (!entries.length) lg.append(row("Nothing has run yet"));
    for (const e of entries) {
      const line = el("div", "au-log");
      let what = nameOf(e.id) + ": ";
      if (e.kind === "run") what += (e.manual ? "ran by hand" : "ran") + (e.failed ? ", " + e.failed + " of " + e.steps + " steps failed" : "");
      else if (e.kind === "undo") what += "put back " + e.restored + (e.restored === 1 ? " setting" : " settings");
      else if (e.kind === "missed") what += "missed while the phone slept";
      else if (e.kind === "approved") what += "turned on";
      else if (e.kind === "off") what += "turned off";
      else if (e.kind === "saved") what += "saved";
      else if (e.kind === "deleted") what += "deleted";
      else what += e.kind;
      line.append(el("time", "", clock(e.at)), el("span", "", what));
      lg.append(line);
    }
    const ab = cards.auAbout;
    ab.textContent = "";
    ab.append(el("div", "au-note", "An automation runs only after you turn it on here with your fingerprint or passcode, and any change to it turns it off until you look again. It can change settings, show a notification, open an app once the phone is unlocked and control music; nothing else. It never wakes the phone: a time missed while asleep still runs on wake if it is under 10 minutes late. Each one is a file in ~/phone/automations."));
  }

  async function load() {
    const r = await call("/api/automations");
    if (!r || r.ok === false) { cards.auList.textContent = ""; cards.auList.append(row("Automations are not available", null, r && r.error ? String(r.error).slice(0, 80) : "")); return; }
    data = r;
    render();
  }
  async function approve(it) {
    const r = await call("/api/automations/approve", { id: it.id, hash: it.hash });      // what the owner read is what gets approved
    if (r.ok) { haptic("success"); toast("\"" + it.name + "\" is on"); } else refused(r, "turn it on");
    load();
  }
  async function turnOff(it) { const r = await call("/api/automations/off", { id: it.id }); toast(r.ok ? "\"" + it.name + "\" is off" : "Could not turn it off"); load(); }
  async function runNow(it) {
    const r = await call("/api/automations/run", { id: it.id });
    if (r.ok) { const f = (r.results || []).filter((x) => !x.ok).length; toast(f ? "Ran, " + f + " step" + (f === 1 ? "" : "s") + " failed" : "Ran \"" + it.name + "\""); }
    else toast("Could not run it");
    load();
  }
  async function undo(it) { const r = await call("/api/automations/undo", { id: it.id }); toast(r.ok ? "Put back " + r.restored + (r.restored === 1 ? " setting" : " settings") : "Nothing to put back"); load(); }
  async function del(it) { const r = await call("/api/automations/delete", { id: it.id }); toast(r.ok ? "Deleted \"" + it.name + "\"" : "Could not delete it"); load(); }

  // ---------- the builder ----------
  const ed = makePage("automation-edit", "New automation", () => renderEditor());
  group("auEdName", "", ed.body);
  group("auEdWhen", "When", ed.body);
  group("auEdIf", "Only if", ed.body);
  group("auEdDo", "Do", ed.body);
  group("auEdUntil", "Put it back", ed.body);
  group("auEdPreview", "", ed.body);
  let draft = null, draftId = null, apps = null, previewT = 0;
  const blank = () => ({ name: "", when: { time: "08:00" }, do: [{ dnd: true }] });

  function edit(id, spec) {
    draftId = id;
    draft = spec ? JSON.parse(JSON.stringify(spec)) : blank();
    const title = id ? "Edit automation" : "New automation";
    for (const sel of [".st-title", ".st-ntitle"]) { const t = ed.el.querySelector(sel); if (t) t.textContent = title; }
    push("automation-edit");
  }
  const kindOf = (w) => (w ? KINDS.map((k) => k[0]).find((k) => k in w) : null);
  function seg(options, current, onPick) {
    const box = el("div", "seg");
    for (const [v, label] of options) {
      const b = el("button", String(v) === String(current) ? "on" : "", label);
      b.type = "button";
      b.setAttribute("aria-pressed", String(String(v) === String(current)));
      b.onclick = () => { haptic("tick"); onPick(v); };
      box.append(b);
    }
    return box;
  }
  function pad(label, control) { const p2 = el("div", "st-pad"); p2.append(el("span", "", label), control); return p2; }
  function input(type, value, onInput, attrs = {}) {
    const i = el("input", "st-input");
    i.type = type;
    i.value = value == null ? "" : String(value);
    for (const [k, v] of Object.entries(attrs)) i.setAttribute(k, v);
    i.oninput = () => { onInput(i.value); preview(); };
    return i;
  }
  function field(label, control) { const f = el("div", "au-field"); f.append(el("span", "", label), control); return f; }
  function setIf(key, v) {
    draft.if = { ...(draft.if || {}) };
    if (v === undefined) delete draft.if[key]; else draft.if[key] = v;
    if (!Object.keys(draft.if).length) delete draft.if;
  }
  function dayChips(days, onChange) {
    const set = new Set(days || []);
    const box = el("div", "au-chips days");
    DAYS.forEach((d, i) => {
      const c = el("button", set.has(d) ? "on" : "", DAY_LETTER[i]);
      c.type = "button";
      c.setAttribute("aria-label", DAY_NAME[i]);
      c.setAttribute("aria-pressed", String(set.has(d)));
      c.onclick = () => { haptic("tick"); if (set.has(d)) set.delete(d); else set.add(d); onChange(DAYS.filter((x) => set.has(x))); };
      box.append(c);
    });
    return box;
  }
  const defaultTrigger = (k) => ({ time: { time: "08:00" }, charger: { charger: "plugged" }, wifi: { wifi: "", state: "connected" }, bluetooth: { bluetooth: "", state: "connected" },
    battery: { battery: 20 }, unlock: { unlock: true }, lock: { lock: true }, alarm: { alarm: "stopped" } }[k]);
  function endOf(w) {
    const k = kindOf(w);
    if (k === "charger") return { charger: w.charger === "plugged" ? "unplugged" : "plugged" };
    if (k === "wifi") return { wifi: w.wifi, state: w.state === "disconnected" ? "connected" : "disconnected" };
    if (k === "bluetooth") return { bluetooth: w.bluetooth, state: w.state === "disconnected" ? "connected" : "disconnected" };
    return { time: "07:00" };
  }

  function renderEditor() {
    if (!draft) draft = blank();
    const nm = cards.auEdName; nm.textContent = "";
    nm.append(field("Name", input("text", draft.name, (v) => { draft.name = v; }, { maxlength: "60", placeholder: "Bedtime" })));

    const wh = cards.auEdWhen; wh.textContent = "";
    const k = kindOf(draft.when);
    wh.append(choiceRow({ label: "Trigger", items: KINDS, cur: k, title: "When", haptic,
      onPick: (v) => { draft.when = defaultTrigger(v); if (draft.until && kindOf(draft.until) !== "time") delete draft.until; renderEditor(); } }));
    wh.append(...triggerFields(draft.when));

    const cf = cards.auEdIf; cf.textContent = "";
    const c = draft.if || {};
    cf.append(row("Between two times", toggle(!!c.between, (on) => { setIf("between", on ? ["22:00", "07:00"] : undefined); renderEditor(); })));
    if (c.between) cf.append(field("From", input("time", c.between[0], (v) => { draft.if.between[0] = v; })), field("To", input("time", c.between[1], (v) => { draft.if.between[1] = v; })));
    cf.append(row("Only while charging", toggle(c.charging === true, (on) => { setIf("charging", on ? true : undefined); preview(); })));
    if (k !== "time") {
      cf.append(row("Only on some days", toggle(!!c.days, (on) => { setIf("days", on ? ["mon", "tue", "wed", "thu", "fri"] : undefined); renderEditor(); })));
      if (c.days) cf.append(dayChips(c.days, (d) => { setIf("days", d.length ? d : undefined); renderEditor(); }));
    }

    const dd = cards.auEdDo; dd.textContent = "";
    draft.do.forEach((step, i) => dd.append(stepRow(step, i)));
    const used = new Set(draft.do.map((s) => Object.keys(s)[0]));
    const add = ACTS.filter((a) => !used.has(a[0]) || a[0] === "wait" || a[0] === "notify").map((a) => [a[0], "+ " + a[1]]);
    if (draft.do.length < 10) {
      const addRow = el("button", "st-row au-add");
      addRow.type = "button";
      addRow.append(el("span", "grow", "Add an action"), el("span", "mono-v", "+"));
      addRow.onclick = () => choiceSheet({ title: "Add an action", items: add.map(([v, l]) => [v, l.replace(/^\+ /, "")]), cur: null, haptic,
        onPick: (v) => { const a = ACT[v]; draft.do.push({ [v]: a[2] === "text" ? { title: "" } : a[3] }); renderEditor(); } });
      dd.append(addRow);
    }

    const un = cards.auEdUntil; un.textContent = "";
    const opts = [["never", "Never"], ["time", "At a time"]];
    if (["charger", "wifi", "bluetooth"].includes(k)) opts.push(["end", "When that ends"]);
    const cur = !draft.until ? "never" : kindOf(draft.until) === "time" ? "time" : "end";
    un.append(pad("Put it back", seg(opts, cur, (v) => { if (v === "never") delete draft.until; else if (v === "time") draft.until = { time: "07:00" }; else draft.until = endOf(draft.when); renderEditor(); })));
    if (cur === "time") un.append(field("At", input("time", draft.until.time, (v) => { draft.until.time = v; })));

    const pv = cards.auEdPreview; pv.textContent = "";
    const say = el("div", "au-preview");
    say.id = "au-preview";
    const sv = el("div", "au-save");
    sv.append(btn("Cancel", "", () => { draft = null; pop(); }), btn(draftId ? "Save and turn on" : "Turn on", "primary", save));
    pv.append(say, sv);
    preview();
  }
  function triggerFields(w) {
    const k = kindOf(w);
    const out = [];
    if (k === "time") {
      out.push(field("At", input("time", w.time, (v) => { w.time = v; })));
      out.push(row("Every day", toggle(!w.days, (on) => { if (on) delete w.days; else w.days = ["mon", "tue", "wed", "thu", "fri"]; renderEditor(); })));
      if (w.days) out.push(dayChips(w.days, (d) => { if (d.length) w.days = d; else delete w.days; renderEditor(); }));
    } else if (k === "charger") {
      out.push(pad("Charger", seg([["plugged", "Plugged in"], ["unplugged", "Unplugged"]], w.charger, (v) => { w.charger = v; if (draft.until && kindOf(draft.until) === "charger") draft.until = endOf(w); renderEditor(); })));
    } else if (k === "wifi" || k === "bluetooth") {
      out.push(field(k === "wifi" ? "Network" : "Device", input("text", w[k], (v) => { w[k] = v; if (draft.until && kindOf(draft.until) === k) draft.until[k] = v; },
        { maxlength: k === "wifi" ? "32" : "64", placeholder: k === "wifi" ? "Home" : "Car Audio" })));
      out.push(pad(k === "wifi" ? "When the phone" : "When it", seg([["connected", k === "wifi" ? "Joins" : "Connects"], ["disconnected", k === "wifi" ? "Leaves" : "Disconnects"]], w.state || "connected",
        (v) => { w.state = v; if (draft.until && kindOf(draft.until) === k) draft.until = endOf(w); renderEditor(); })));
    } else if (k === "battery") {
      out.push(field("Below %", input("number", w.battery, (v) => { w.battery = Math.round(Number(v)); }, { min: "1", max: "99", inputmode: "numeric" })));
    }
    return out;
  }
  function stepRow(step, i) {
    const name = Object.keys(step)[0];
    const a = ACT[name] || [name, name, "bool"];
    const r = el("div", "au-step");
    r.append(el("span", "", a[1]));
    const setV = (v) => { draft.do[i] = { [name]: v }; preview(); };
    if (a[2] === "bool") r.append(toggle(!!step[name], (on) => setV(on)));
    else if (a[2] === "pct") {
      const v = el("span", "au-v", step[name] + "%");
      const s = el("input");
      s.type = "range"; s.min = name === "brightness" ? 1 : 0; s.max = 100; s.value = step[name];
      s.setAttribute("aria-label", a[1]);
      s.oninput = () => { v.textContent = s.value + "%"; setV(Number(s.value)); };
      r.append(s, v);
    } else if (a[2] === "num") r.append(input("number", step[name], (v) => { draft.do[i] = { [name]: Math.round(Number(v)) }; }, { min: "1", max: "300", inputmode: "numeric" }));
    else if (a[2] === "text") r.append(input("text", step[name].title, (v) => { draft.do[i] = { notify: { title: v } }; }, { maxlength: "80", placeholder: "Title" }));
    const x = el("button", "au-x", "×");
    x.type = "button";
    x.setAttribute("aria-label", "Remove " + a[1]);
    x.onclick = () => { haptic("tick"); draft.do.splice(i, 1); renderEditor(); };
    r.append(x);
    if (a[2] === "pick") { const sg2 = seg([["play", "Play"], ["pause", "Pause"], ["next", "Next"]], step[name], (v) => { setV(v); renderEditor(); }); sg2.classList.add("au-seg"); r.append(sg2); }
    else if (a[2] === "app") r.append(appPicker(step[name], (v) => { setV(v); renderEditor(); }));
    return r;
  }
  function appPicker(cur, onPick) {
    if (!apps) {
      apps = [];
      api("/api/apps").then((list) => { apps = (Array.isArray(list) ? list : []).filter((x) => x.id && !String(x.id).startsWith("desktop:")).slice(0, 40); renderEditor(); }).catch(() => {});
    }
    const r = choiceRow({ label: "App", items: apps.map((x) => [x.id, x.name || x.id]), cur, title: "Open which app", haptic, none: apps.length ? "Pick one" : "Loading", onPick });
    r.classList.add("au-seg");
    return r;
  }
  function preview() {
    clearTimeout(previewT);
    previewT = setTimeout(async () => {
      const box = document.getElementById("au-preview");
      if (!box) return;
      const r = await call("/api/automations/check", { spec: draft });
      box.classList.toggle("err", !r.ok);
      box.textContent = r.ok ? r.description : "Not ready: " + (r.errors || [r.error || "?"]).slice(0, 3).join("; ");
    }, 150);
  }
  async function save() {
    const r = await call("/api/automations/save", { spec: draft, id: draftId || undefined });
    if (!r.ok) { toast(r.code === "invalid" ? "Not ready: " + String(r.error || "").split(";")[0] : "Could not save"); return; }
    if (r.approved) { haptic("success"); toast("\"" + draft.name + "\" is on"); } else refused(r, "turn it on");
    draft = null;
    pop();
    load();
  }

  return { load };
}
