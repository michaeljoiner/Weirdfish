// Clock: alarms, timers, stopwatch. Alarms and timers live on the server (shell/alarms.mjs)
// and ring from phone-alarmd, so they work with this app closed and the screen off.
// The stopwatch is local (localStorage "clock.sw"). Nothing ticks unless something is
// counting and the page is visible.
"use strict";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
// PK.api has the 15 s timeout; a failed call shows a toast and returns null (apply() ignores null).
const api = (path, body) => PK.api(path, body ? { body } : {}).catch((e) => { PK.toast(e.message || "Could not reach the phone"); return null; });
const haptic = PK.haptic;
const DAYS = ["S", "M", "T", "W", "T", "F", "S"];
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad2 = (n) => String(n).padStart(2, "0");

let S = { alarms: [], timers: [], settings: {}, ringing: null, daemon: true, wakes: true };
let tab = "alarms";

// ---------- formatting ----------
function hm12(time) {
  const [h, m] = time.split(":").map(Number);
  if (PK.is24()) return { hm: pad2(h) + ":" + pad2(m), ap: "" };     // Settings > Date & time > 24-hour time (#150)
  return { hm: ((h + 11) % 12 + 1) + ":" + pad2(m), ap: h < 12 ? "AM" : "PM" };
}
function daysText(days) {
  if (!days || !days.length) return "Once";
  const s = [...days].sort().join("");
  if (s === "0123456") return "Every day";
  if (s === "12345") return "Weekdays";
  if (s === "06") return "Weekends";
  return days.map((d) => DAY_NAMES[d]).join(" ");
}
function dur(ms, tenths) {
  const t = Math.max(0, ms);
  const h = Math.floor(t / 3600000), m = Math.floor(t / 60000) % 60, s = Math.floor(t / 1000) % 60;
  if (tenths) return (h ? h + ":" + pad2(m) : m) + ":" + pad2(s) + "." + pad2(Math.floor(t / 10) % 100);
  return h ? h + ":" + pad2(m) + ":" + pad2(s) : m + ":" + pad2(s);
}
function untilText(at) {
  const mins = Math.round((at - Date.now()) / 60000);
  if (mins < 1) return "in less than a minute";
  const h = Math.floor(mins / 60), m = mins % 60;
  return "in " + (h ? h + " h " : "") + (m ? m + " min" : "").trim();
}

// ---------- tabs ----------
const TITLES = { alarms: "Alarms", world: "World clock", timer: "Timer", stopwatch: "Stopwatch" };
// One header over four scrollers: the large title collapses by the visible tab's scroll position.
function syncHeader() {
  const sc = $("tab-" + tab);
  const on = sc.scrollTop > 30;
  $("hdr").classList.toggle("pk-collapsed", on);
}
for (const s of document.querySelectorAll(".tab")) s.addEventListener("scroll", () => { if (s.id === "tab-" + tab) syncHeader(); }, { passive: true });
function showTab(t) {
  tab = t;
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== "tab-" + t;
  $("title").textContent = $("navtitle").textContent = TITLES[t];
  $("add").style.visibility = t === "alarms" || t === "world" ? "" : "hidden";
  $("gear").style.visibility = t === "alarms" ? "" : "hidden";
  syncHeader();
  if (t === "world") renderWorld();
  if (t === "timer") initTimerWheels();
  tick();
}


// ---------- wheels ----------
// A scroll-snap column of values. get() reads the centered one, set(v) scrolls to it.
// unit names the wheel for screen readers and the phone-use agent: each value is a button ("2 minutes") and a tap on one
// scrolls the wheel to it, so a wheel can be set without dragging (board #102: the agent could not set a timer here).
function wheel(values, fmt, unit = "") {
  const w = el("div", "wheel");
  if (unit) { w.setAttribute("role", "group"); w.setAttribute("aria-label", unit.charAt(0).toUpperCase() + unit.slice(1)); }
  w.append(el("div", "pad"), el("div", "pad"));
  for (const v of values) {
    const txt = fmt ? fmt(v) : String(v);
    const r = el("div", "", txt);
    if (unit) { r.setAttribute("role", "button"); r.setAttribute("aria-label", `${txt} ${unit}`); }
    r.addEventListener("click", () => { set(v); haptic("tick"); });
    w.append(r);
  }
  w.append(el("div", "pad"), el("div", "pad"));
  let last = -1;
  w.addEventListener("scroll", () => {
    const i = Math.round(w.scrollTop / 44);
    if (i !== last) { last = i; haptic("tick"); }
  }, { passive: true });
  function set(v) { const i = Math.max(0, values.indexOf(v)); last = i; w.scrollTop = i * 44; }
  return {
    el: w,
    get: () => values[Math.max(0, Math.min(values.length - 1, Math.round(w.scrollTop / 44)))],
    set,
  };
}
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// alarm editor wheels: hour 1-12, minute, AM/PM
const wH = wheel(range(1, 12), null, "o'clock"), wM = wheel(range(0, 59), pad2, "minutes past"), wAP = wheel(["AM", "PM"], null, "");
// 24-hour time (#150): one 00-23 hour wheel in place of hour and AM/PM; openSheet shows the pair the setting asks for
const wH24 = wheel(range(0, 23), pad2, "o'clock");
$("awheels").append(wH.el, wH24.el, wM.el, wAP.el);
// timer wheels: hours, minutes, seconds
const tH = wheel(range(0, 23), null, "hours"), tM = wheel(range(0, 59), null, "minutes"), tS = wheel(range(0, 59), null, "seconds");
$("twheels").append(tH.el, el("span", "wheel-unit", "h"), tM.el, el("span", "wheel-unit", "min"), tS.el, el("span", "wheel-unit", "s"));

// ---------- sounds, settings ----------
let SOUNDS = [];
const soundName = (f) => (SOUNDS.find((x) => x.file === f) || { name: f }).name;
function fillSounds() {
  const mk = (sel, first) => {
    const v = sel.value;
    sel.textContent = "";
    if (first) { const o = el("option", "", first); o.value = ""; sel.append(o); }
    for (const x of SOUNDS) { const o = el("option", "", x.name); o.value = x.file; sel.append(o); }
    sel.value = v;
  };
  mk($("asound"), "Default");
  mk($("s-sound"));
  $("s-sound").value = S.settings.sound || "";
  if (!$("s-sound").value && SOUNDS.length) $("s-sound").value = SOUNDS[0].file;
}
let previewing = false;
function stopPreview() { if (previewing) { previewing = false; api("/api/alarms/preview", { stop: true }).catch(() => {}); } }
function playPreview(file) { previewing = true; api("/api/alarms/preview", { sound: file || S.settings.sound }).catch(() => {}); }
$("aplay").onclick = () => { haptic("tap"); playPreview($("asound").value); };
$("s-play").onclick = () => { haptic("tap"); playPreview($("s-sound").value); };
$("asound").onchange = () => playPreview($("asound").value);
$("s-sound").onchange = async () => { playPreview($("s-sound").value); apply(await api("/api/alarms/settings", { sound: $("s-sound").value })); };
// Sheets: the bodies live in index.html; PK.sheet shows one (swipe down, backdrop or Back closes it).
let openS = null;
function sheetOpen(id, title, opts = {}) {
  if (openS) openS.close();
  const s = PK.sheet({ title, body: $(id), ...opts, onClose: () => { if (openS === s) openS = null; if (opts.onClose) opts.onClose(); } });
  openS = s;
  return s;
}
const tb = (text, cls, fn) => PK.el("button", { class: "pk-tb " + (cls || ""), text, onclick: fn });
const setSet = async (patch) => apply(await api("/api/alarms/settings", patch));
const num = (v, d) => (Number.isFinite(+v) ? +v : d);
function renderSettings() {
  const st = S.settings || {};
  $("sn-v").textContent = num(st.snooze, 9) + " min";
  $("rg-v").textContent = num(st.ring, 10) + " min";
  $("s-vol").value = num(st.volume, 60);
  $("s-vib").checked = st.vibrate !== false;
}
$("sn-").onclick = () => { haptic("tick"); setSet({ snooze: num(S.settings.snooze, 9) - 1 }); };
$("sn+").onclick = () => { haptic("tick"); setSet({ snooze: num(S.settings.snooze, 9) + 1 }); };
$("rg-").onclick = () => { haptic("tick"); setSet({ ring: num(S.settings.ring, 10) - 1 }); };
$("rg+").onclick = () => { haptic("tick"); setSet({ ring: num(S.settings.ring, 10) + 1 }); };
$("s-vol").onchange = () => setSet({ volume: +$("s-vol").value });
$("s-vib").onchange = () => { haptic("click"); setSet({ vibrate: $("s-vib").checked }); };
function openSettings() {
  renderSettings();
  const s = sheetOpen("ssheet", "Alarm settings", { right: tb("Done", "pk-on", () => s.close()), onClose: stopPreview });
}
$("gear").onclick = () => { haptic("tap"); openSettings(); };

// ---------- world clock ----------
const ZONES = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch (e) { return []; } })();
const HOME_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return ""; } })();
const cityOf = (z) => z.split("/").pop().replace(/_/g, " ");
const regionOf = (z) => z.includes("/") ? z.split("/")[0].replace(/_/g, " ") : "";
const fmtCache = new Map();
function zoneParts(z, at) {
  let f = fmtCache.get(z);
  if (!f) { f = new Intl.DateTimeFormat("en-US", { timeZone: z, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }); fmtCache.set(z, f); }
  const o = {};
  for (const p of f.formatToParts(at)) o[p.type] = +p.value;
  return o;
}
// minutes the zone is ahead of the phone's own zone
function zoneOffsetMin(z, at) {
  const a = zoneParts(z, at), b = zoneParts(HOME_TZ || "UTC", at);
  return Math.round((Date.UTC(a.year, a.month - 1, a.day, a.hour, a.minute) - Date.UTC(b.year, b.month - 1, b.day, b.hour, b.minute)) / 60000);
}
function renderWorld() {
  const box = $("world");
  box.textContent = "";
  const zones = [HOME_TZ, ...(S.world || []).filter((z) => z !== HOME_TZ)].filter(Boolean);
  const at = Date.now();
  for (const z of zones) {
    const p = zoneParts(z, at), off = zoneOffsetMin(z, at);
    const r = el("div", "pk-row wc" + (z === HOME_TZ ? " home" : ""));
    const nm = el("div", "pk-main");
    const dayWord = off === 0 ? "" : (p.day !== zoneParts(HOME_TZ, at).day ? (off > 0 ? "Tomorrow" : "Yesterday") : "Today");
    const diff = off === 0 ? "Same time" : dayWord + ", " + (off > 0 ? "+" : "-") + Math.floor(Math.abs(off) / 60) + (Math.abs(off) % 60 ? ":" + pad2(Math.abs(off) % 60) : "") + " h";
    nm.append(el("div", "pk-label", cityOf(z) + (z === HOME_TZ ? " (here)" : "")), el("div", "pk-detail", z === HOME_TZ ? "Today" : diff));
    const night = p.hour < 6 || p.hour >= 19;
    const dn = el("span", "dn");
    dn.innerHTML = '<svg class="pk-i" viewBox="0 0 24 24">' + (night ? '<path d="M20 14.5A8 8 0 019.5 4a8 8 0 1010.5 10.5z"/>' : '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>') + '</svg>';
    const { hm, ap } = hm12(pad2(p.hour) + ":" + pad2(p.minute));
    const t = el("div", "tm2", hm); t.append(el("small", "", ap));
    r.append(dn, nm, t);
    if (z !== HOME_TZ) {
      const rm = el("button", "pk-ib rm"); rm.innerHTML = '<svg class="pk-i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>'; rm.setAttribute("aria-label", "Remove " + cityOf(z));
      rm.onclick = async () => { haptic("click"); apply(await api("/api/alarms/world", { zones: (S.world || []).filter((x) => x !== z) })); };
      r.append(rm);
    }
    box.append(r);
  }
}
function openWorldSheet() {
  $("wq").value = ""; showZones("");
  const s = sheetOpen("wsheet", "Add city", { right: tb("Done", "", () => s.close()) });
  s.el.style.height = "88%";
}
function showZones(q) {
  const box = $("wres");
  box.textContent = "";
  const n = q.trim().toLowerCase().replace(/\s+/g, "_");
  const list = (ZONES.length ? ZONES : ["UTC"]).filter((z) => !n || z.toLowerCase().includes(n)).slice(0, 40);
  for (const z of list) {
    const b = el("button", "pk-row");
    const lab = el("span", "pk-label", cityOf(z)); lab.append(el("small", "", regionOf(z)));
    b.append(lab);
    b.onclick = async () => {
      haptic("click");
      if (openS) openS.close();
      if (!(S.world || []).includes(z) && z !== HOME_TZ) apply(await api("/api/alarms/world", { zones: [...(S.world || []), z] }));
    };
    box.append(b);
  }
  if (!list.length) box.append(el("div", "none", "No matching city"));
}
$("wq").oninput = () => showZones($("wq").value);


// ---------- alarms ----------
function renderAlarms() {
  const box = $("alarms");
  box.textContent = "";
  $("noalarms").hidden = S.alarms.length > 0 || !loaded;
  box.hidden = !S.alarms.length;
  const w = $("warn");
  if (loadErr) { w.hidden = false; w.textContent = "Couldn't load alarms."; const b = el("button", "pk-link", "Try again"); b.onclick = refresh; w.append(b); return; }
  w.hidden = S.daemon && S.wakes;
  w.textContent = !S.daemon ? "The alarm service (phone-alarmd) is not running, so alarms will not ring."
    : "Alarms ring only while the phone is awake (no wake alarm permission).";
  for (const a of S.alarms) {
    const r = el("div", "pk-row al" + (a.on ? "" : " off"));
    const t = el("button", "t");
    const { hm, ap } = hm12(a.time);
    const big = el("div", "hm", hm);
    big.append(el("small", "", ap));
    let sub = daysText(a.days);
    if (a.label) sub = a.label + ", " + sub;
    if (a.skipping) sub += ", next ring skipped";
    else if (S.next && S.next.kind === "alarm" && S.next.id === a.id && a.on) sub += ", " + untilText(S.next.at);
    t.append(big, el("div", "sub", sub));
    t.onclick = () => { haptic("tap"); openSheet(a); };
    const sw = el("input", "pk-switch");
    sw.type = "checkbox"; sw.checked = !!a.on;
    sw.setAttribute("aria-label", "On");
    sw.onchange = async () => {
      haptic("click");
      r.classList.toggle("off", !sw.checked);
      apply(await api("/api/alarms/toggle", { id: a.id, on: sw.checked }));
    };
    r.append(t, sw);
    box.append(r);
  }
}

// ---------- Bedtime (board #78) ----------
// The card above the alarms: sleep and wake times, the nights, on or off. Its sheet edits them; the server keeps the
// wake alarm and the Sleep Focus in step (shell/alarms.mjs /api/alarms/bedtime).
const hmText = (t) => { const { hm, ap } = hm12(t); return ap ? hm + " " + ap : hm; };
// the setting changed while the app is open: redraw what shows times
document.addEventListener("pk-clock24", () => { renderAlarms(); renderBedtime(); if (tab === "world") renderWorld(); });
function sleepLen(b) { const [sh, sm] = b.sleep.split(":").map(Number), [wh, wm] = b.wake.split(":").map(Number); let m = (wh * 60 + wm) - (sh * 60 + sm); if (m <= 0) m += 1440; return Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : ""); }
function bedDays(d) { if (d.length === 7) return "Every night"; if (d.join() === "0,1,2,3,4") return "Sun to Thu nights"; if (d.join() === "5,6") return "Fri and Sat nights"; return d.map((x) => DAY_NAMES[x]).join(", "); }
function renderBedtime() {
  const box = $("bed"), b = S.bedtime;
  box.textContent = "";
  if (!b) { box.hidden = $("bed-h").hidden = true; return; }
  box.hidden = $("bed-h").hidden = false;
  const r = el("div", "pk-row" + (b.on ? "" : " off"));
  const t = el("button", "bt");
  t.append(el("span", "hm", hmText(b.sleep) + "  to  " + hmText(b.wake)), el("span", "sub", b.on ? bedDays(b.days) + ", " + sleepLen(b) + " of sleep" : "Off. Tap to set a sleep schedule"));
  t.setAttribute("aria-label", "Bedtime " + hmText(b.sleep) + ", wake up " + hmText(b.wake));
  t.onclick = () => { haptic("tap"); openBedSheet(); };
  const sw = el("input", "pk-switch");
  sw.type = "checkbox"; sw.checked = !!b.on; sw.setAttribute("aria-label", "Bedtime on");
  sw.onchange = async () => { haptic("click"); apply(await api("/api/alarms/bedtime", { on: sw.checked })); };
  r.append(t, sw);
  box.append(r);
  $("al-h").hidden = !S.alarms.length;
}
let bedDaysSet = new Set();
const bedDayBtns = DAYS.map((d, i) => {
  const btn = el("button", "", d);
  btn.setAttribute("aria-label", DAY_NAMES[i] + " night");
  btn.onclick = () => { haptic("tick"); bedDaysSet.has(i) ? bedDaysSet.delete(i) : bedDaysSet.add(i); btn.classList.toggle("on", bedDaysSet.has(i)); };
  $("bdays").append(btn);
  return btn;
});
const REMIND = [[0, "Off"], [15, "15 min"], [30, "30 min"], [60, "1 h"]];
let bedRemind = 30;
function paintRemind() {
  const seg = $("b-remind");
  seg.textContent = "";
  for (const [v, name] of REMIND) seg.append(PK.el("button", { class: v === bedRemind ? "pk-on" : "", text: name, onclick: () => { haptic("tick"); bedRemind = v; paintRemind(); } }));
}
function bedLenNote() { const s0 = $("b-sleep").value, w0 = $("b-wake").value; $("b-len").textContent = s0 && w0 ? sleepLen({ sleep: s0, wake: w0 }) + " of sleep" : ""; }
$("b-sleep").oninput = $("b-wake").oninput = bedLenNote;
function openBedSheet() {
  const b = S.bedtime || { sleep: "23:00", wake: "07:00", days: [0, 1, 2, 3, 4, 5, 6], remind: 30, on: false };
  $("b-sleep").value = b.sleep; $("b-wake").value = b.wake;
  bedDaysSet = new Set(b.days);
  bedDayBtns.forEach((btn, i) => btn.classList.toggle("on", bedDaysSet.has(i)));
  bedRemind = [0, 15, 30, 60].includes(b.remind) ? b.remind : 30;
  paintRemind(); bedLenNote();
  sheetOpen("bsheet", "Bedtime", {
    left: tb("Cancel", "", () => { haptic("tick"); closeSheet(); }),
    right: tb(b.on ? "Done" : "Turn on", "pk-on", async () => {
      if (!bedDaysSet.size) { PK.toast("Pick at least one night"); return; }
      haptic("click");
      const r = await api("/api/alarms/bedtime", { on: true, sleep: $("b-sleep").value, wake: $("b-wake").value, days: [...bedDaysSet].sort(), remind: bedRemind });
      if (r && r.ok !== false) { closeSheet(); apply(r); }
    }) });
}

let editing = null, days = new Set();
const dayBtns = DAYS.map((d, i) => {
  const b = el("button", "", d);
  b.onclick = () => { haptic("tick"); days.has(i) ? days.delete(i) : days.add(i); b.classList.toggle("on", days.has(i)); };
  $("days").append(b);
  return b;
});
function openSheet(a) {
  editing = a || null;
  $("del").hidden = !a;
  const now = new Date();
  const [h, m] = a ? a.time.split(":").map(Number) : [now.getHours(), now.getMinutes()];
  days = new Set(a ? a.days : []);
  dayBtns.forEach((b, i) => b.classList.toggle("on", days.has(i)));
  $("label").value = a ? a.label || "" : "";
  $("asound").value = a && a.sound ? a.sound : "";
  $("skip").hidden = !(a && a.on && a.days && a.days.length);
  $("skip").textContent = a && a.skipping ? "Stop skipping next ring" : "Skip next ring";
  sheetOpen("sheet", a ? "Edit alarm" : "Add alarm", {
    left: tb("Cancel", "", () => { haptic("tick"); closeSheet(); }),
    right: tb("Save", "pk-on", save),
    onClose: () => { $("label").blur(); stopPreview(); } });
  const h24 = PK.is24();
  wH.el.style.display = wAP.el.style.display = h24 ? "none" : "";
  wH24.el.style.display = h24 ? "" : "none";
  requestAnimationFrame(() => { if (h24) wH24.set(h); else { wH.set((h + 11) % 12 + 1); wAP.set(h < 12 ? "AM" : "PM"); } wM.set(m); });
}
function closeSheet() { if (openS) openS.close(); }
$("add").onclick = () => { haptic("tap"); if (tab === "world") openWorldSheet(); else openSheet(null); };
$("noalarms-add").onclick = () => { haptic("tap"); openSheet(null); };
async function save() {
  const h12 = wH.get(), m = wM.get(), pm = wAP.get() === "PM";
  const h = PK.is24() ? wH24.get() : (h12 % 12) + (pm ? 12 : 0);
  const body = { time: pad2(h) + ":" + pad2(m), days: [...days], label: $("label").value.trim(), on: true, sound: $("asound").value };
  if (editing) body.id = editing.id;
  haptic("click");
  closeSheet();
  apply(await api("/api/alarms", body));
}
$("del").onclick = async () => {
  if (!editing) return;
  const id = editing.id;
  closeSheet();
  if (!await PK.confirm("Delete this alarm?", { ok: "Delete alarm", danger: true })) return;
  haptic("click");
  apply(await api("/api/alarms/delete", { id }));
};
$("skip").onclick = async () => {
  if (!editing) return;
  haptic("click");
  const id = editing.id, skip = !editing.skipping;
  closeSheet();
  apply(await api("/api/alarms/skip", { id, skip }));
};
$("label").addEventListener("focus", () => setTimeout(() => $("label").scrollIntoView({ block: "center" }), 300));

// ---------- timers ----------
// Presets (board #78): the owner's own, kept in the alarm settings (presets, seconds). A tap starts one; a touch and
// hold offers Remove; "+ Save" keeps the time on the wheels as a new one (8 at most).
const presetName = (secs) => { const h = Math.floor(secs / 3600), m = Math.floor(secs % 3600 / 60), sec = secs % 60;
  return [h && h + " h", m && m + " min", sec && sec + " s"].filter(Boolean).join(" ") || "0 s"; };
function renderPresets() {
  const box = $("presets"), list = (S.settings && S.settings.presets) || [60, 180, 300, 600, 900, 1800, 3600];
  box.textContent = "";
  for (const secs of list) {
    const b = el("button", "", presetName(secs));
    PK.longPress(b, () => {
      PK.actions(presetName(secs) + " timer", [{ label: "Remove", danger: true, run: async () => apply(await api("/api/alarms/settings", { presets: list.filter((x) => x !== secs) })) }]);
    }, { haptic: "press" });
    b.onclick = () => { haptic("tap"); startTimer(secs); };
    box.append(b);
  }
  if (list.length < 8) {
    const add = el("button", "add", "+ Save");
    add.setAttribute("aria-label", "Save the time on the wheels as a preset");
    add.onclick = async () => {
      const secs = tH.get() * 3600 + tM.get() * 60 + tS.get();
      if (!secs) { PK.toast("Set a time on the wheels first"); return; }
      if (list.includes(secs)) { PK.toast(presetName(secs) + " is there already"); return; }
      haptic("click");
      apply(await api("/api/alarms/settings", { presets: [...list, secs].sort((a, b2) => a - b2) }));
    };
    box.append(add);
  }
}
// A wheel inside a hidden tab cannot scroll, so the default (5 min) is set when the tab shows.
let timerWheelsSet = false;
function initTimerWheels() {
  if (timerWheelsSet) return;
  timerWheelsSet = true;
  requestAnimationFrame(() => { tH.set(0); tM.set(5); tS.set(0); });
}
$("tstart").onclick = () => {
  const secs = tH.get() * 3600 + tM.get() * 60 + tS.get();
  if (!secs) return;
  haptic("click");
  startTimer(secs);
};
async function startTimer(secs) {
  const label = $("tlabel").value.trim();
  $("tlabel").value = "";
  $("tlabel").blur();
  apply(await api("/api/alarms/timer", { seconds: secs, label }));
}

function timerLeft(t) { return t.end ? t.end - Date.now() : t.remaining || 0; }
const timerEls = new Map();   // id -> {left, bar}
function renderTimers() {
  const box = $("timers");
  box.textContent = "";
  timerEls.clear();
  for (const t of S.timers) {
    const c = el("div", "tm");
    const left = el("div", "left", dur(timerLeft(t)));
    const bar = el("div", "bar"); const fill = el("b"); bar.append(fill);
    const acts = el("div", "acts");
    const pause = el("button", "pk-btn", t.end ? "Pause" : "Resume");
    pause.onclick = async () => { haptic("click"); apply(await api(t.end ? "/api/alarms/timer/pause" : "/api/alarms/timer/resume", { id: t.id })); };
    const cancel = el("button", "pk-btn", "Cancel");
    cancel.onclick = async () => { haptic("click"); apply(await api("/api/alarms/timer/cancel", { id: t.id })); };
    acts.append(pause, cancel);
    c.append(left, el("div", "lab", (t.label ? t.label + ", " : "") + dur(t.duration) + " timer"), bar, acts);
    box.append(c);
    timerEls.set(t.id, { t, left, fill });
  }
}

// ---------- stopwatch ----------
let SW = { start: 0, acc: 0, laps: [] };   // running when start > 0
try { SW = { ...SW, ...JSON.parse(localStorage.getItem("clock.sw") || "{}") }; } catch (e) { /* fresh */ }
const swSave = () => { try { localStorage.setItem("clock.sw", JSON.stringify(SW)); } catch (e) { /* no storage */ } };
const swNow = () => SW.acc + (SW.start ? Date.now() - SW.start : 0);
function renderSw() {
  $("sw").textContent = dur(swNow(), true);
  $("sws").textContent = SW.start ? "Stop" : "Start";
  $("sws").className = "round " + (SW.start ? "stop" : "go");
  $("swl").textContent = SW.start || !swNow() ? "Lap" : "Reset";
  const box = $("laps");
  box.textContent = "";
  const best = SW.laps.length > 1 ? Math.min(...SW.laps) : -1, worst = SW.laps.length > 1 ? Math.max(...SW.laps) : -1;
  SW.laps.slice().reverse().forEach((ms, i) => {
    const r = el("div", ms === best ? "best" : ms === worst ? "worst" : "");
    r.append(el("span", "", "Lap " + (SW.laps.length - i)), el("span", "", dur(ms, true)));
    box.append(r);
  });
}
$("sws").onclick = () => {
  haptic("click");
  if (SW.start) { SW.acc += Date.now() - SW.start; SW.start = 0; } else SW.start = Date.now();
  swSave(); renderSw(); tick();
};
$("swl").onclick = () => {
  haptic("tap");
  if (SW.start) { const total = swNow(); SW.laps.push(total - SW.laps.reduce((a, b) => a + b, 0)); }
  else SW = { start: 0, acc: 0, laps: [] };
  swSave(); renderSw();
};

// ---------- ringing ----------
function renderRing() {
  const r = S.ringing;
  $("ring").classList.toggle("on", !!r);
  $("ring").setAttribute("aria-hidden", r ? "false" : "true");
  if (!r) return;
  const items = r.items || [];
  const alarm = items.find((i) => i.kind === "alarm");
  const now = new Date();
  $("ring-time").textContent = alarm ? hm12(alarm.time || pad2(now.getHours()) + ":" + pad2(now.getMinutes())).hm : "0:00";
  $("ring-date").textContent = now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  $("ring-label").textContent = items.map((i) => i.label || (i.kind === "timer" ? "Timer" : "Alarm")).join(", ");
  $("ring-snooze").hidden = !alarm;
}
$("ring-stop").onclick = async () => { haptic("click"); apply(await api("/api/alarms/stop", {})); };
$("ring-snooze").onclick = async () => { haptic("click"); apply(await api("/api/alarms/snooze", {})); };

// ---------- ticking: one rAF loop, only while something counts and the page is visible ----------
let raf = 0, tmo = 0, lastSec = -1;
function tick() {
  cancelAnimationFrame(raf);
  clearTimeout(tmo);
  if (document.hidden) return;
  const counting = (tab === "timer" && S.timers.some((t) => t.end)) || (tab === "stopwatch" && SW.start);
  if (tab === "stopwatch") $("sw").textContent = dur(swNow(), true);
  if (tab === "timer") {
    const sec = Math.floor(Date.now() / 1000);
    if (sec !== lastSec) {
      lastSec = sec;
      for (const { t, left, fill } of timerEls.values()) {
        const ms = timerLeft(t);
        left.textContent = dur(ms + 999);
        fill.style.transform = "scaleX(" + Math.max(0, Math.min(1, ms / t.duration)) + ")";
      }
    }
  }
  // The stopwatch shows hundredths, so it follows the display; a timer changes once a second,
  // so it wakes once a second instead of 120 times.
  if (counting) {
    if (tab === "stopwatch") raf = requestAnimationFrame(tick);
    else tmo = setTimeout(tick, 1005 - (Date.now() % 1000));
  }
}
document.addEventListener("visibilitychange", tick);

// ---------- data ----------
function apply(r) {
  if (!r || r.ok === false) return;
  S = r;
  renderSettings();
  if (tab === "world") renderWorld();
  renderBedtime();
  renderPresets();
  renderAlarms();
  renderTimers();
  renderRing();
  tick();
}
let loaded = false, loadErr = false;
async function refresh() {
  try { const r = await PK.api("/api/alarms"); loaded = true; loadErr = false; apply(r); }
  catch (e) { if (!loaded) { loadErr = true; renderAlarms(); } /* else: server restarting, keep what is shown */ }
}

function watch() {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (e) { return; }
    if (ev.type === "alarm") refresh();
  };
  es.onopen = () => { if (loaded) refresh(); };   // after a server restart
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(watch, 3000); };
}

{ let first = null; try { first = localStorage.getItem("clock.tab"); } catch (e) { /* no storage */ }
  PK.tabs($("tabs"), (t) => { showTab(t); try { localStorage.setItem("clock.tab", t); } catch (e) { /* no storage */ } }, { key: false, initial: first }); }
PK.api("/api/alarms/sounds").then((r) => { SOUNDS = r.sounds || []; fillSounds(); }).catch(() => {});
renderSw();
refresh();
watch();
// The "in 7 h 20 min" line goes stale: redraw on the minute, only while visible.
let minT = 0;
function minuteTick() {
  clearTimeout(minT);
  if (document.hidden) return;
  if (tab === "alarms" && S.next) renderAlarms();
  if (tab === "world") renderWorld();
  minT = setTimeout(minuteTick, 60000 - (Date.now() % 60000) + 50);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); minuteTick(); });
minuteTick();
